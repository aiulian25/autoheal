import {
  CHECKPOINT,
  CHECKPOINT_COVERAGE,
  CHECKPOINT_EXCEPTION,
  COMPOSE_PROJECT_LABEL,
  MOUNT_TYPE_BIND,
  MOUNT_TYPE_VOLUME,
  type CheckpointExceptionKind,
} from "../shared/constants.js";
import type { CheckpointException, MountCoverage } from "../shared/protocol.js";
import type { DockerClient } from "./docker-client.js";
import type { ContainerDetails } from "./incident-report.js";
import type { DataMount } from "./volume-checkpoints.js";

const SKIPPED_TARGETS: ReadonlySet<string> = new Set(CHECKPOINT.skippedTargets);

/** A container's writable volumes and bind mounts: the data an update may change. */
export function dataMountsOf(details: ContainerDetails): DataMount[] {
  return (details.Mounts ?? []).flatMap((mount) => {
    const type = mount.Type === MOUNT_TYPE_VOLUME || mount.Type === MOUNT_TYPE_BIND ? mount.Type : null;
    const source = type === MOUNT_TYPE_VOLUME ? mount.Name : mount.Source;
    const writable = mount.RW !== false && !SKIPPED_TARGETS.has(mount.Destination);
    return type !== null && writable ? [{ type, source: source ?? "", target: mount.Destination }] : [];
  });
}

/** Another container on the host, as far as telling whose data lies where needs it. */
export interface NeighbourData {
  name: string;
  project: string | null;
  mounts: readonly DataMount[];
  // Where Docker keeps its writable named volumes on the host (/var/lib/docker/volumes/<name>/_data): a bind of that
  // folder, or of any folder above it, holds that app's data as much as a bind beside its own does.
  volumeFolders?: readonly string[];
}

/** Where Docker keeps a container's writable named volumes on the host, as its mounts say. */
export function volumeFoldersOf(details: ContainerDetails): string[] {
  const targets = new Set(dataMountsOf(details).map(({ target }) => target));
  return (details.Mounts ?? []).flatMap((mount) => {
    const kept = mount.Type === MOUNT_TYPE_VOLUME && targets.has(mount.Destination) && mount.Source?.startsWith("/");
    return kept ? [mount.Source!.replace(/\/+$/, "") || PATH_SEPARATOR] : [];
  });
}

export const projectOf = (container: ContainerDetails) => container.Config.Labels?.[COMPOSE_PROJECT_LABEL] ?? null;

const PATH_SEPARATOR = "/";
// Strictly inside: a folder is not inside itself, and /srv/app-two is not inside /srv/app.
const liesInside = (inner: string, outer: string) => inner.startsWith(`${outer.replace(/\/+$/, "")}${PATH_SEPARATOR}`);
// A volume's own folder bound whole is its data, not a folder beside it.
const isOrLiesInside = (inner: string, outer: string) =>
  inner === (outer.replace(/\/+$/, "") || PATH_SEPARATOR) || liesInside(inner, outer);
const isFolderOnHost = (mount: DataMount) => mount.type === MOUNT_TYPE_BIND;

/**
 * What a copy of a container's data would cover, mount by mount. A folder of the host that another app's data lies
 * inside, its binds or the folders Docker keeps its named volumes in, is a shared directory, such as the folder of every project that a management container mounts whole: put
 * back, a copy of it would overwrite those apps' files. It is left out only where a person reviewed that very mount,
 * by where it is mounted and from where, and only while it still is such a directory: anything else stays covered.
 * An app's own data inside it is a mount of its own, and stays covered either way.
 */
export function coverageOf(
  mounts: readonly DataMount[],
  project: string | null,
  neighbours: readonly NeighbourData[],
  exceptions: readonly CheckpointException[],
): MountCoverage[] {
  // Its own app's other containers share its data by design: only another app's makes a directory shared.
  const others = neighbours.filter((neighbour) => project === null || neighbour.project !== project);
  return mounts.map((mount) => {
    const holdsDataOf = (neighbour: NeighbourData) =>
      neighbour.mounts.some((theirs) => isFolderOnHost(theirs) && liesInside(theirs.source, mount.source)) ||
      (neighbour.volumeFolders ?? []).some((folder) => isOrLiesInside(folder, mount.source));
    const sharedWith = isFolderOnHost(mount) ? others.filter(holdsDataOf).map(({ name }) => name) : [];
    const reviewedAs = (wanted: CheckpointExceptionKind) =>
      exceptions.some(
        ({ target, source, kind }) => kind === wanted && target === mount.target && source === mount.source,
      );
    const leftOut = reviewedAs(CHECKPOINT_EXCEPTION.sharedDirectory) && sharedWith.length > 0;
    return {
      target: mount.target,
      source: mount.source,
      sharedWith: sharedWith.slice(0, CHECKPOINT_COVERAGE.namedContainers),
      sharedWithCount: sharedWith.length,
      holdsOwn: mounts
        .filter(
          (own) =>
            own !== mount && isFolderOnHost(own) && isFolderOnHost(mount) && liesInside(own.source, mount.source),
        )
        .map(({ target }) => target),
      leftOut,
      // Only of a mount that is copied: one left out whole has nothing copied to leave them out of.
      leavesRuntimeObjects: !leftOut && reviewedAs(CHECKPOINT_EXCEPTION.runtimeObjects),
    };
  });
}

/** A directory that holds other apps' data and that no person has reviewed: a copy of it must not be put back. */
export const isUnreviewedShared = (mount: MountCoverage) => mount.sharedWithCount > 0 && !mount.leftOut;

const nameOf = (container: ContainerDetails, id: string) => (container.Name ?? id).replace(/^\//, "");

/** The same, read from the host as it is now: every other container's writable mounts say whose data lies where. */
export async function coverageOnHost(
  docker: Pick<DockerClient, "containerSummaries" | "inspect">,
  details: ContainerDetails,
  exceptions: readonly CheckpointException[],
): Promise<MountCoverage[]> {
  const neighbours: NeighbourData[] = [];
  for (const summary of await docker.containerSummaries()) {
    if (summary.Id === details.Id) continue;
    const other = await docker.inspect(summary.Id);
    if (other === null) continue;
    neighbours.push({
      name: nameOf(other, summary.Id),
      project: projectOf(other),
      mounts: dataMountsOf(other),
      volumeFolders: volumeFoldersOf(other),
    });
  }
  return coverageOf(dataMountsOf(details), projectOf(details), neighbours, exceptions);
}
