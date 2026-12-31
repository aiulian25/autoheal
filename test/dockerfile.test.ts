import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Version = readonly [number, number, number];
const versionOf = (text: string): Version => {
  const [major = 0, minor = 0, patch = 0] = text
    .replace(/^v/, "")
    .split(".")
    .map((part) => (/^\d+$/.test(part) ? Number(part) : 0));
  return [major, minor, patch];
};
const compare = (one: Version, other: Version) => one[0] - other[0] || one[1] - other[1] || one[2] - other[2];
// A bare version, whole or in part, as `18` or `6.*`: those of its parts that are numbers must match.
const PARTIAL = /^v?\d+(\.(\d+|x|\*)){0,2}$/;
const matchesPartial = (version: Version, text: string) =>
  text
    .replace(/^v/, "")
    .split(".")
    .every((part, index) => !/^\d+$/.test(part) || version[index] === Number(part));

/**
 * Whether a Node version meets an `engines` range, in the forms the locked packages write. One it does not know
 * fails the test, saying which: a check that passed over it would say nothing true.
 */
function satisfies(version: Version, range: string): boolean {
  return range.split("||").some((set) =>
    set
      .trim()
      .replace(/(>=|<=|>|<|\^)\s+/g, "$1")
      .split(/\s+/)
      .every((comparator) => {
        const [, operator = "", bound = ""] = /^(>=|<=|>|<|\^)?(.*)$/.exec(comparator)!;
        const order = compare(version, versionOf(bound));
        if (operator === ">=") return order >= 0;
        if (operator === ">") return order > 0;
        if (operator === "<=") return order <= 0;
        if (operator === "<") return order < 0;
        if (operator === "^") return order >= 0 && version[0] === versionOf(bound)[0];
        if (PARTIAL.test(bound)) return matchesPartial(version, bound);
        throw new Error(`an engines range this test cannot read: ${range}`);
      }),
  );
}

// Each stage of the Dockerfile, by its name; the last one, which has none, is the image itself.
const stages = new Map(
  readFileSync("Dockerfile", "utf8")
    .split(/^(?=FROM )/m)
    .filter((stage) => stage.startsWith("FROM "))
    .map((stage) => [/ AS (\S+)/.exec(stage.split("\n")[0]!)?.[1] ?? "image", stage]),
);
const TOOL_STAGES = ["checkpoint-tool", "host-terminal-tool"];

describe("the Node versions it says it runs on", () => {
  const ranges = (path: string) => {
    const lock = JSON.parse(readFileSync(path, "utf8")) as {
      packages: Record<string, { engines?: { node?: string } | string[] }>;
    };
    return Object.entries(lock.packages).flatMap(([name, { engines }]) => {
      const node = Array.isArray(engines) ? undefined : engines?.node;
      return node === undefined ? [] : [{ name: name || "autoheal", node }];
    });
  };
  const engines = (JSON.parse(readFileSync("package.json", "utf8")) as { engines: { node: string } }).engines.node;
  // The oldest version of each major `engines` takes: where each of its ranges begins.
  const oldest = engines.split("||").map((set) => versionOf(set.trim().replace(/^(>=|\^)\s*/, "")));

  it("are each taken by every locked package, the test tools included", () => {
    expect(oldest.length).toBeGreaterThan(0);
    for (const version of oldest) {
      const refusing = ranges("package-lock.json").filter(({ node }) => !satisfies(version, node));
      expect(refusing, version.join(".")).toEqual([]);
    }
  });

  it("are what the lockfile records for the package itself", () => {
    expect(ranges("package-lock.json").find(({ name }) => name === "autoheal")?.node).toBe(engines);
  });

  it("include the major the image is built on", () => {
    // Its builder and its image are named once, as a build argument: `node:24-…`.
    const major = /=node:(\d+)-/.exec(readFileSync("Dockerfile", "utf8"))![1]!;
    // Its tag names the major alone: the newest release of that major is what it brings.
    expect(satisfies([Number(major), Number.MAX_SAFE_INTEGER, 0], engines)).toBe(true);
  });

  it("are read as their writers mean them, the forms the locked packages use included", () => {
    expect(satisfies([22, 22, 2], "^22.22.2 || ^24.15.0 || >=26.0.0")).toBe(true);
    expect(satisfies([22, 12, 0], "^22.22.2 || ^24.15.0 || >=26.0.0")).toBe(false);
    expect(satisfies([23, 0, 0], "^22.22.2 || ^24.15.0 || >=26.0.0")).toBe(false);
    expect(satisfies([24, 0, 0], "^22.14.0 || >=24.0.0")).toBe(true);
    expect(satisfies([22, 0, 0], "16 || 14 >=14.17")).toBe(false);
    expect(satisfies([14, 18, 0], "16 || 14 >=14.17")).toBe(true);
    expect(satisfies([22, 0, 0], "6.* || 8.* || >= 10.*")).toBe(true);
    expect(satisfies([22, 0, 0], ">=v12.22.7")).toBe(true);
    expect(() => satisfies([22, 0, 0], "~22.1")).toThrow("cannot read");
  });
});

describe("the tools the image copies in from the builder", () => {
  it("are upgraded where they are built: they ship as Debian has them now, not as the pinned builder had them", () => {
    for (const name of TOOL_STAGES) {
      expect(stages.get(name), name).toContain("apt-get -y --no-install-recommends upgrade");
    }
  });

  it("bring their Debian records into the image, where its scan reads the base image's own", () => {
    const image = stages.get("image")!;
    for (const name of TOOL_STAGES) {
      expect(stages.get(name), name).toContain("dpkg-query --status");
      expect(image, name).toContain(`COPY --from=${name} /tool-records/ /var/lib/dpkg/status.d/`);
    }
  });

  it("go into a runner's build id by those records, beside its code and the base images", () => {
    const build = stages.get("build")!;
    for (const name of TOOL_STAGES) {
      expect(build, name).toContain(`COPY --from=${name} /tool-records/ /build/tool-records/`);
    }
    expect(build).toMatch(/runner-identity\.js[^]*"tools@sha256:\$\(cat \/build\/tool-records\/\* \| sha256sum/);
  });
});
