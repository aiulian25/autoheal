import { SHARED_VIA, type TopologySnapshot } from "../../src/shared/topology.js";

type Edge = TopologySnapshot["edges"][number];
export type LinkKind = Edge["kind"];

/** A dot on the map: a container, or, grouped, the folder or volume several keep their data in. */
export interface MapNode {
  id: string;
  kind: "container" | "folder" | "volume";
  // The container's name, the volume's, or the folder's fingerprint.
  name: string;
  project: string | null;
  links: number;
}

export interface MapLink {
  from: string;
  to: string;
  kind: LinkKind;
}

export interface MapGraph {
  nodes: MapNode[];
  links: MapLink[];
}

export interface Point {
  x: number;
  y: number;
}

export const MAP_LAYOUT = {
  width: 960,
  height: 520,
  margin: 48,
  iterations: 320,
  // A shared folder or volume is drawn as a wide label, not a dot: it keeps this much more room around it.
  resourceRoom: 3,
  // How strongly a Compose project's containers keep together, and everything drifts to the middle.
  cohesion: 0.06,
  gravity: 0.015,
  // How many times one dot may be held against another, over all the rounds, before only near ones are: enough for
  // every pair on a map of some 150 dots.
  pairWork: 4_000_000,
  // On a larger map, how far a dot's push is counted, in the room each dot has.
  reach: 2,
} as const;

const RESOURCE_PREFIX = "shared:";
const weightOf = (node: MapNode) => (node.kind === "container" ? 1 : MAP_LAYOUT.resourceRoom);
const resourceKind = (via: string): MapNode["kind"] => (via.startsWith(SHARED_VIA.volume) ? "volume" : "folder");
const resourceName = (via: string) => via.slice(via.indexOf(":") + 1);

/**
 * The map's dots and lines from the host's report. Grouped, data shared through one folder or volume is drawn once,
 * as that folder or volume with a line to each container keeping data in it, instead of a line for every pair; a
 * link from a runner before it, which does not say what is shared, stays a line between the two.
 */
export function mapGraph(snapshot: TopologySnapshot, grouped: boolean): MapGraph {
  const nodes = new Map<string, MapNode>(
    snapshot.nodes.map((node) => [
      node.name,
      { id: node.name, kind: "container", name: node.name, project: node.composeProject, links: 0 },
    ]),
  );
  const links = new Map<string, MapLink>();
  const join = (from: string, to: string, kind: LinkKind) => {
    const key = JSON.stringify([from, to, kind]);
    if (links.has(key) || !nodes.has(from) || !nodes.has(to)) return;
    links.set(key, { from, to, kind });
    nodes.get(from)!.links += 1;
    nodes.get(to)!.links += 1;
  };
  for (const edge of snapshot.edges) {
    const through = grouped && edge.kind === "shared_writable_data" && edge.via !== undefined;
    if (!through) {
      join(edge.from, edge.to, edge.kind);
      continue;
    }
    const id = `${RESOURCE_PREFIX}${edge.via}`;
    if (!nodes.has(id) && nodes.has(edge.from) && nodes.has(edge.to)) {
      nodes.set(id, { id, kind: resourceKind(edge.via!), name: resourceName(edge.via!), project: null, links: 0 });
    }
    join(edge.from, id, edge.kind);
    join(edge.to, id, edge.kind);
  }
  return { nodes: [...nodes.values()], links: [...links.values()] };
}

/** Each pair of dots among `count`, once: `visit(left, right)` with left before right. */
type Pairs = (count: number, xs: Float64Array, ys: Float64Array, visit: (left: number, right: number) => void) => void;

const everyPair: Pairs = (count, _xs, _ys, visit) => {
  for (let left = 0; left < count; left += 1) {
    for (let right = left + 1; right < count; right += 1) visit(left, right);
  }
};

/**
 * Only the pairs near each other: the map is cut into squares of `reach` a side, and a dot is paired with those in
 * its own square and the eight around it. A push between dots falls off with their distance, so the far ones, which
 * are nearly all of them on a large map, add little; leaving them out is what keeps the work in step with the number
 * of dots, not with its square. The order is fixed, so the same report still gives the same map.
 */
const nearbyPairs =
  (reach: number): Pairs =>
  (count, xs, ys, visit) => {
    const columns = Math.ceil(MAP_LAYOUT.width / reach) + 1;
    const rows = Math.ceil(MAP_LAYOUT.height / reach) + 1;
    // Every dot's square, then the dots square by square, each square's in the order the dots came in.
    const squareOf = new Int32Array(count);
    const starts = new Int32Array(columns * rows + 1);
    for (let index = 0; index < count; index += 1) {
      squareOf[index] = Math.floor(xs[index]! / reach) + Math.floor(ys[index]! / reach) * columns;
      starts[squareOf[index]! + 1]! += 1;
    }
    for (let square = 0; square < columns * rows; square += 1) starts[square + 1]! += starts[square]!;
    const filled = starts.slice(0, columns * rows);
    const bySquare = new Int32Array(count);
    for (let index = 0; index < count; index += 1) {
      bySquare[filled[squareOf[index]!]!] = index;
      filled[squareOf[index]!]! += 1;
    }
    for (let left = 0; left < count; left += 1) {
      const column = squareOf[left]! % columns;
      const row = (squareOf[left]! - column) / columns;
      for (const down of NEIGHBOURS) {
        for (const across of NEIGHBOURS) {
          const nearColumn = column + across;
          const nearRow = row + down;
          if (nearColumn < 0 || nearColumn >= columns || nearRow < 0 || nearRow >= rows) continue;
          const square = nearColumn + nearRow * columns;
          for (let at = starts[square]!; at < starts[square + 1]!; at += 1) {
            if (bySquare[at]! > left) visit(left, bySquare[at]!);
          }
        }
      }
    }
  };
const NEIGHBOURS = [-1, 0, 1] as const;
const plainLength = (x: number, y: number) => Math.sqrt(x * x + y * y);

/**
 * Where each dot goes: a force layout, the same every time for the same report. Every dot pushes the others away,
 * a line pulls its two ends together, a Compose project's containers keep together, and all of it stays in the
 * middle of the map. On a map too large for every dot to be held against every other within the work it is allowed,
 * a dot is pushed only by those near it.
 */
export function layoutMap(graph: MapGraph): Map<string, Point> {
  const { width, height, margin, iterations, cohesion, gravity } = MAP_LAYOUT;
  const total = graph.nodes.length;
  const count = Math.max(total, 1);
  const spacing = Math.sqrt(((width - 2 * margin) * (height - 2 * margin)) / count);
  const xs = new Float64Array(total);
  const ys = new Float64Array(total);
  const movesX = new Float64Array(total);
  const movesY = new Float64Array(total);
  const weights = graph.nodes.map(weightOf);
  const indexOf = new Map(graph.nodes.map((node, index) => [node.id, index]));
  graph.nodes.forEach((_node, index) => {
    const angle = (index / count) * Math.PI * 2;
    xs[index] = width / 2 + (width / 3) * Math.cos(angle);
    ys[index] = height / 2 + (height / 3) * Math.sin(angle);
  });
  const links = graph.links.map((link) => [indexOf.get(link.from)!, indexOf.get(link.to)!] as const);
  // Each project's dots, where it has more than one: they are drawn towards the middle of them.
  const projects = new Map<string, number[]>();
  graph.nodes.forEach((node, index) => {
    if (node.project === null) return;
    const members = projects.get(node.project);
    if (members === undefined) projects.set(node.project, [index]);
    else members.push(index);
  });
  const together = [...projects.values()].filter((members) => members.length > 1);
  const push = (index: number, x: number, y: number) => {
    movesX[index]! += x;
    movesY[index]! += y;
  };
  const allPairs = (total * (total - 1)) / 2;
  const small = allPairs * iterations <= MAP_LAYOUT.pairWork;
  const pairs = small ? everyPair : nearbyPairs(spacing * MAP_LAYOUT.reach);
  // A small map is laid out to the last digit as it always was. A large one, which is laid out anew anyway, takes
  // the plain square root, several times quicker here than the careful one.
  const lengthOf = small ? Math.hypot : plainLength;
  const apart = (left: number, right: number) => {
    const dx = xs[left]! - xs[right]! || 0.01;
    const dy = ys[left]! - ys[right]! || 0.01;
    const distance = lengthOf(dx, dy);
    const force = ((spacing * spacing) / distance) * ((weights[left]! + weights[right]!) / 2);
    push(left, (dx / distance) * force, (dy / distance) * force);
    push(right, (-dx / distance) * force, (-dy / distance) * force);
  };
  let temperature = width / 8;
  for (let step = 0; step < iterations; step += 1) {
    movesX.fill(0);
    movesY.fill(0);
    pairs(total, xs, ys, apart);
    for (const [from, to] of links) {
      const dx = xs[from]! - xs[to]!;
      const dy = ys[from]! - ys[to]!;
      const distance = Math.max(lengthOf(dx, dy), 0.01);
      const force = (distance * distance) / spacing;
      push(from, (-dx / distance) * force, (-dy / distance) * force);
      push(to, (dx / distance) * force, (dy / distance) * force);
    }
    for (const members of together) {
      let centreX = 0;
      let centreY = 0;
      for (const index of members) {
        centreX += xs[index]!;
        centreY += ys[index]!;
      }
      for (const index of members) {
        push(
          index,
          (centreX / members.length - xs[index]!) * cohesion * spacing,
          (centreY / members.length - ys[index]!) * cohesion * spacing,
        );
      }
    }
    for (let index = 0; index < total; index += 1) {
      push(index, (width / 2 - xs[index]!) * gravity * spacing, (height / 2 - ys[index]!) * gravity * spacing);
    }
    for (let index = 0; index < total; index += 1) {
      const length = Math.max(lengthOf(movesX[index]!, movesY[index]!), 0.01);
      const stride = Math.min(length, temperature);
      xs[index] = Math.min(width - margin, Math.max(margin, xs[index]! + (movesX[index]! / length) * stride));
      ys[index] = Math.min(height - margin, Math.max(margin, ys[index]! + (movesY[index]! / length) * stride));
    }
    temperature *= 0.985;
  }
  return new Map(graph.nodes.map((node, index) => [node.id, { x: xs[index]!, y: ys[index]! }]));
}
