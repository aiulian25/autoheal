import { randomUUID } from "node:crypto";
import type { CheckpointException, MountCoverage } from "../shared/protocol.js";
import { coverageOnHost, dataMountsOf, isUnreviewedShared } from "./data-coverage.js";

export { dataMountsOf };
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";
import type { VolumeCopyReport } from "../commands/volume-copy.js";
import {
  CHECKPOINT,
  COMMAND_VOLUME_COPY,
  HOST_HELPER,
  JOB_OUTCOMES,
  MOUNT_TYPE_BIND,
  MOUNT_TYPE_VOLUME,
  VOLUME_COPY_LEAVE_RUNTIME_OBJECTS,
  VOLUME_COPY_MESSAGES,
  VOLUME_COPY_OUTCOME,
  VOLUME_COPY_OUTCOMES,
  VOLUME_COPY_VERB,
  sizeText,
} from "../shared/constants.js";
import { describeError } from "../shared/errors.js";
import type { HelperImage } from "./application-backups.js";
import type { DockerClient, DockerVolume } from "./docker-client.js";
import type { ContainerDetails } from "./incident-report.js";

export interface VolumeCheckpointsDependencies {
  // The mounts of a container that a person reviewed and said to leave out of copies; none where nobody has.
  exceptions?: (name: string) => readonly CheckpointException[];
  docker: Pick<
    DockerClient,
    | "inspect"
    | "create"
    | "start"
    | "remove"
    | "removeStopped"
    | "containerSummaries"
    | "logs"
    | "createVolume"
    | "removeVolume"
    | "volumes"
  >;
  // Autoheal's image, which the helper runs: the runner's own container's, or the one pulled onto an SSH host.
  helperImage: HelperImage;
  // How much one checkpoint may hold; 0 turns them off.
  limitBytes: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<unknown>;
}

export const RESTORE_OWNER_LABEL = "autoheal.checkpoint.restore-owner";

const volumeCopyReportSchema = z.object({
  outcome: z.enum(VOLUME_COPY_OUTCOMES),
  fidelity: z.literal(CHECKPOINT.fidelity).optional(),
  bytes: z.number().int().min(0),
  availableBytes: z.number().min(0),
  reason: z.string().nullable(),
  mount: z.number().int().min(0).optional(),
  runtimeObjects: z.number().int().min(0).optional(),
});

/** What a roll back did with the data kept before the update: when it was kept, and what went wrong. */
export interface RestoredData {
  at: number | null;
  problem: string | null;
}

/** A mount the helper reaches: a named volume, or a path on the host. */
interface HelperMount {
  type: typeof MOUNT_TYPE_VOLUME | typeof MOUNT_TYPE_BIND;
  source: string;
}

export interface DataMount extends HelperMount {
  // Where the container sees it.
  target: string;
}

/** Copy coverage is a safety decision, separate from its display text. */
export interface TakenCheckpoint {
  containerId: string | null;
  mounts: DataMount[];
  complete: boolean;
  outcome: string;
  // Not kept only because there was too much of it: over the host's limit, or more than half its free space.
  oversized?: true;
}

const manifestSchema = z.object({
  version: z.literal(2),
  fidelity: z.literal(CHECKPOINT.fidelity),
  limitations: z.tuple([z.literal(CHECKPOINT.fidelityLimitations[0]), z.literal(CHECKPOINT.fidelityLimitations[1])]),
  mounts: z
    .array(
      z.object({
        type: z.enum([MOUNT_TYPE_VOLUME, MOUNT_TYPE_BIND]),
        source: z.string().min(1),
        target: z.string().min(1),
        volume: z.string().min(1),
        // Copied but for its sockets and named pipes, as a person reviewed: passed over when it goes back, too.
        leavesRuntimeObjects: z.boolean().optional(),
      }),
    )
    .min(1),
  // What this copy does not hold, so nobody takes it for the whole: the mounts a person said to leave out, and how
  // many sockets and named pipes were left out of the rest. Absent from copies made before either could be.
  leftOut: z.array(z.object({ target: z.string().min(1), source: z.string().min(1) })).optional(),
  runtimeObjectsLeftOut: z.number().int().min(0).optional(),
});

type CopyPair = { from: HelperMount; to: HelperMount };

/** What stands in the way of copying a container's data aside, found without stopping it. */
export interface CopyBlocker {
  // Why, in the copy's own fixed words, with the mount it is in where one mount is at fault.
  reason: string;
  // What else is true of that mount: it lies inside another of the container's own, by their paths on the host.
  notes: string[];
}

// What a copy takes: all but the mounts a person reviewed that still hold other apps' data; and of those it takes,
// which go without their sockets and named pipes.
function planOf(every: readonly DataMount[], coverage: readonly MountCoverage[]): CopyPlan {
  const standingOf = (mount: DataMount) => coverage.find(({ target }) => target === mount.target);
  const mounts = every.filter((mount) => standingOf(mount)?.leftOut !== true);
  return {
    mounts,
    leftOut: every.filter((mount) => standingOf(mount)?.leftOut === true),
    runtimePlaces: mounts.flatMap((mount, place) => (standingOf(mount)?.leavesRuntimeObjects === true ? [place] : [])),
  };
}

const BIND_PATH_SEPARATOR = "/";
// A bind mount whose folder on the host lies inside another the same container mounts: its files are in both.
const outerMountOf = (mount: DataMount, mounts: readonly DataMount[]) =>
  mounts.find(
    (other) =>
      other !== mount &&
      mount.type === MOUNT_TYPE_BIND &&
      other.type === MOUNT_TYPE_BIND &&
      mount.source.startsWith(`${other.source.replace(/\/+$/, "")}${BIND_PATH_SEPARATOR}`),
  );
interface RestorePlan extends RestoredData {
  pairs: CopyPair[];
  // The pairs, by their place, whose sockets and named pipes were left out when the copy was made.
  runtimePlaces: number[];
}

// What of a container's writable mounts a copy takes, what it leaves out whole, and which it takes but for their
// sockets and named pipes.
interface CopyPlan {
  mounts: DataMount[];
  leftOut: DataMount[];
  runtimePlaces: number[];
}

const runtimeArgument = (places: readonly number[]) =>
  places.length === 0 ? [] : [`${VOLUME_COPY_LEAVE_RUNTIME_OBJECTS}${places.join(",")}`];

/** No service is safe only for a container without writable persistent mounts; `reason` says why there is none. */
export function unavailableCheckpoint(
  details: ContainerDetails,
  reason: string = JOB_OUTCOMES.checkpointUnavailable,
): TakenCheckpoint {
  const mounts = dataMountsOf(details);
  return {
    containerId: details.Id ?? null,
    mounts,
    complete: mounts.length === 0,
    outcome: mounts.length === 0 ? "" : JOB_OUTCOMES.checkpointSkipped(reason),
  };
}

// The helper's last line says how it went; anything else is what it printed instead.
function reportIn(printed: string): VolumeCopyReport {
  const lastLine = printed.trim().split("\n").at(-1) ?? "";
  try {
    const parsed = volumeCopyReportSchema.safeParse(JSON.parse(lastLine));
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Not JSON: reported below.
  }
  return { outcome: VOLUME_COPY_OUTCOME.failed, bytes: 0, availableBytes: 0, reason: VOLUME_COPY_MESSAGES.noReport };
}

/**
 * The data a container keeps in writable volumes and bind mounts, copied aside before an update replaces it
 * and put back when the update is rolled back: a new version may migrate its data, and the old one cannot read
 * that. Each checkpoint lives only while a roll back can use it.
 */
export class VolumeCheckpoints {
  private readonly now: () => number;
  private readonly sleep: (milliseconds: number) => Promise<unknown>;

  constructor(private readonly dependencies: VolumeCheckpointsDependencies) {
    this.now = dependencies.now ?? Date.now;
    this.sleep = dependencies.sleep ?? wait;
  }

  /** The helper's image, fetched where the host lacks it: an update asks before it stops anything, as a pull takes time. */
  async fetchHelperImage(): Promise<void> {
    await this.dependencies.helperImage();
  }

  /**
   * Looks at a container's data as it runs, changing nothing, for what would stop a copy of it: the checks a copy
   * makes once the container is stopped, made first, so a change that cannot be protected stops nothing. Data over
   * the size limit is none of them: a change goes ahead without a copy then. Null when nothing stands in the way.
   */
  async survey(name: string, details: ContainerDetails): Promise<CopyBlocker | null> {
    const { limitBytes } = this.dependencies;
    const every = dataMountsOf(details);
    const blocked = (reason: string, notes: string[] = []): CopyBlocker => ({ reason, notes });
    if (every.length === 0) return null;
    if (limitBytes === 0) return blocked(JOB_OUTCOMES.checkpointOff);
    if (details.Id === undefined || every.some((mount) => mount.source === ""))
      return blocked(VOLUME_COPY_MESSAGES.incomplete);
    // A directory that holds other apps' data waits for a person: copied and put back it would overwrite theirs.
    const coverage = await this.coverage(name, details);
    const shared = coverage.find(isUnreviewedShared);
    if (shared !== undefined)
      return blocked(VOLUME_COPY_MESSAGES.sharedUnreviewed(shared.target, shared.sharedWithCount, shared.sharedWith));
    const { mounts, runtimePlaces } = planOf(every, coverage);
    if (mounts.length === 0) return null;
    const report = await this.copy(
      VOLUME_COPY_VERB.survey,
      runtimeArgument(runtimePlaces),
      mounts.map((from) => ({ from })),
    ).catch((error: unknown) => ({
      outcome: VOLUME_COPY_OUTCOME.failed,
      reason: describeError(error),
      mount: undefined,
    }));
    if (report.outcome === VOLUME_COPY_OUTCOME.clear) return null;
    const reason = report.reason ?? VOLUME_COPY_MESSAGES.noReport;
    const mount = report.mount === undefined ? undefined : mounts[report.mount];
    if (mount === undefined) return blocked(reason);
    const outer = outerMountOf(mount, every);
    const inside = every.filter((other) => outerMountOf(other, every) === mount);
    // A socket or pipe among its own files is something a person may allow: where to is said with it.
    const reviewable = reason === VOLUME_COPY_MESSAGES.runtimeObjects ? [VOLUME_COPY_MESSAGES.reviewOnMounts] : [];
    return blocked(VOLUME_COPY_MESSAGES.inMount(reason, mount.target), [
      ...reviewable,
      ...(outer === undefined ? [] : [VOLUME_COPY_MESSAGES.insideAnother(mount.target, outer.target)]),
      ...inside.map((inner) => VOLUME_COPY_MESSAGES.insideAnother(inner.target, mount.target)),
    ]);
  }

  /**
   * Copies a stopped container's data aside. A completion manifest is published only after every copy succeeds.
   * The caller decides whether incomplete coverage may proceed (never for automatic undo).
   */
  async take(name: string, details: ContainerDetails): Promise<TakenCheckpoint> {
    const { docker, limitBytes } = this.dependencies;
    // A shared directory a person reviewed is neither copied nor, later, put back: its own data still is.
    const { mounts, leftOut, runtimePlaces } = await this.copyPlan(name, details);
    const said = leftOut.length === 0 ? "" : JOB_OUTCOMES.checkpointLeftOut(leftOut.map(({ target }) => target));
    const result = (complete: boolean, outcome: string): TakenCheckpoint => ({
      containerId: details.Id ?? null,
      mounts,
      complete,
      outcome: `${outcome}${said}`,
    });
    if (mounts.length === 0) {
      return result(true, "");
    }
    if (limitBytes === 0) {
      return result(false, JOB_OUTCOMES.checkpointSkipped(JOB_OUTCOMES.checkpointOff));
    }
    if (details.Id === undefined || mounts.some((mount) => mount.source === "")) {
      return result(false, JOB_OUTCOMES.checkpointSkipped(VOLUME_COPY_MESSAGES.incomplete));
    }
    // Kept for containers no roll back can return to now.
    await this.discard(name);
    const takenAt = this.now();
    const generation = `${CHECKPOINT.volumePrefix}${name}-${takenAt}-${randomUUID()}`;
    const volumes = mounts.map((_mount, index) => `${generation}-${index}`);
    const manifest = `${generation}-manifest`;
    try {
      for (const [index, mount] of mounts.entries()) {
        await docker.createVolume(volumes[index]!, {
          [CHECKPOINT.ofLabel]: name,
          [CHECKPOINT.containerLabel]: details.Id ?? "",
          [CHECKPOINT.targetLabel]: mount.target,
          [CHECKPOINT.takenAtLabel]: String(takenAt),
        });
      }
      const pairs = mounts.map((mount, index) => ({
        from: mount,
        to: { type: MOUNT_TYPE_VOLUME, source: volumes[index]! } as const,
      }));
      const report = await this.copy(
        VOLUME_COPY_VERB.keep,
        [String(limitBytes), ...runtimeArgument(runtimePlaces)],
        pairs,
      );
      const objects = report.runtimeObjects ?? 0;
      if (report.outcome === VOLUME_COPY_OUTCOME.kept && report.fidelity === CHECKPOINT.fidelity) {
        await docker.createVolume(manifest, {
          [CHECKPOINT.ofLabel]: name,
          [CHECKPOINT.containerLabel]: details.Id,
          [CHECKPOINT.takenAtLabel]: String(takenAt),
          [CHECKPOINT.manifestLabel]: JSON.stringify({
            version: 2,
            fidelity: CHECKPOINT.fidelity,
            limitations: CHECKPOINT.fidelityLimitations,
            mounts: mounts.map((mount, index) => ({
              ...mount,
              volume: volumes[index]!,
              ...(runtimePlaces.includes(index) ? { leavesRuntimeObjects: true } : {}),
            })),
            // What this copy does not hold is written into it: nothing is left out without a record.
            leftOut: leftOut.map(({ target, source }) => ({ target, source })),
            runtimeObjectsLeftOut: objects,
          }),
        });
        const taken = JOB_OUTCOMES.checkpointTaken(mounts.length, sizeText(report.bytes));
        return result(true, objects === 0 ? taken : `${taken}${JOB_OUTCOMES.checkpointRuntimeLeftOut(objects)}`);
      }
      await this.removeEach(volumes);
      const oversized = report.outcome === VOLUME_COPY_OUTCOME.tooBig || report.outcome === VOLUME_COPY_OUTCOME.noRoom;
      const skipped = result(false, JOB_OUTCOMES.checkpointSkipped(this.whyNotKept(report)));
      return oversized ? { ...skipped, oversized: true } : skipped;
    } catch (error) {
      await this.removeEach([...volumes, manifest]);
      return result(false, JOB_OUTCOMES.checkpointSkipped(describeError(error)));
    }
  }

  /**
   * Puts back data only after the completion manifest and every mount's identity and presence have checked out.
   */
  async restore(name: string, parked: ContainerDetails): Promise<RestoredData> {
    const plan = await this.restorePlan(name, parked);
    if (plan.problem !== null || plan.pairs.length === 0) {
      return { at: plan.at, problem: plan.problem };
    }
    try {
      // An interrupted runner may leave its helper copying. Never start a second copy or the application beside it.
      for (const helper of await this.dependencies.docker.containerSummaries()) {
        if (helper.Labels?.[RESTORE_OWNER_LABEL] !== parked.Id) continue;
        await this.untilExited(helper.Id);
        if ((await this.dependencies.docker.inspect(helper.Id)) !== null)
          await this.dependencies.docker.removeStopped(helper.Id);
      }
      const report = await this.copy(
        VOLUME_COPY_VERB.restore,
        runtimeArgument(plan.runtimePlaces),
        plan.pairs,
        async () => {
          const attached = await this.verify(name, parked);
          if (attached.problem !== null) throw new Error(attached.problem);
        },
        parked.Id,
      );
      const restored = report.outcome === VOLUME_COPY_OUTCOME.restored && report.fidelity === CHECKPOINT.fidelity;
      return { at: plan.at, problem: restored ? null : (report.reason ?? VOLUME_COPY_MESSAGES.noReport) };
    } catch (error) {
      return { at: null, problem: describeError(error) };
    }
  }

  /** Read-only preflight before the updater removes or renames any container. Restore checks again before copying. */
  async verify(name: string, parked: ContainerDetails): Promise<RestoredData> {
    const { at, problem } = await this.restorePlan(name, parked);
    return { at, problem };
  }

  /** What a copy of this container's data would cover, mount by mount, and what a person said to leave out. */
  coverage(name: string, details: ContainerDetails): Promise<MountCoverage[]> {
    return coverageOnHost(this.dependencies.docker, details, this.dependencies.exceptions?.(name) ?? []);
  }

  // What a copy of it takes and leaves. With nothing reviewed for it there is nothing to leave out, and no other
  // container to look at.
  private async copyPlan(name: string, details: ContainerDetails): Promise<CopyPlan> {
    const every = dataMountsOf(details);
    if ((this.dependencies.exceptions?.(name) ?? []).length === 0)
      return { mounts: every, leftOut: [], runtimePlaces: [] };
    return planOf(every, await this.coverage(name, details));
  }

  private async restorePlan(name: string, parked: ContainerDetails): Promise<RestorePlan> {
    const { mounts } = await this.copyPlan(name, parked);
    if (mounts.length === 0) {
      return { at: null, problem: null, pairs: [], runtimePlaces: [] };
    }
    const invalid = { at: null, problem: VOLUME_COPY_MESSAGES.incomplete, pairs: [], runtimePlaces: [] };
    try {
      if (parked.Id === undefined) {
        return invalid;
      }
      const kept = (await this.checkpointsOf(name)).filter(
        (volume) => volume.Labels?.[CHECKPOINT.containerLabel] === parked.Id,
      );
      const manifests = kept.filter((volume) => volume.Labels?.[CHECKPOINT.manifestLabel] !== undefined);
      if (manifests.length !== 1) {
        return invalid;
      }
      const labels = manifests[0]!.Labels!;
      const at = Number(labels[CHECKPOINT.takenAtLabel]);
      const manifest = manifestSchema.safeParse(JSON.parse(labels[CHECKPOINT.manifestLabel]!));
      if (!Number.isSafeInteger(at) || at <= 0 || !manifest.success || manifest.data.mounts.length !== mounts.length) {
        return invalid;
      }
      const coverage = manifest.data.mounts;
      if (
        new Set(coverage.map((mount) => mount.target)).size !== mounts.length ||
        new Set(coverage.map((mount) => mount.volume)).size !== mounts.length
      ) {
        return invalid;
      }
      const pairs: CopyPair[] = [];
      // As the copy was made, not as things are reviewed now: what it left out is what is passed over going back.
      const runtimePlaces: number[] = [];
      for (const mount of mounts) {
        const entry = coverage.find(
          (candidate) =>
            candidate.target === mount.target && candidate.type === mount.type && candidate.source === mount.source,
        );
        const volume = kept.find((candidate) => candidate.Name === entry?.volume);
        if (
          entry === undefined ||
          volume === undefined ||
          volume === manifests[0] ||
          volume.Labels?.[CHECKPOINT.takenAtLabel] !== labels[CHECKPOINT.takenAtLabel] ||
          volume.Labels?.[CHECKPOINT.targetLabel] !== mount.target
        ) {
          return invalid;
        }
        if (entry.leavesRuntimeObjects === true) runtimePlaces.push(pairs.length);
        pairs.push({ from: { type: MOUNT_TYPE_VOLUME, source: volume.Name }, to: mount });
      }
      return { at, problem: null, pairs, runtimePlaces };
    } catch (error) {
      return { at: null, problem: describeError(error), pairs: [], runtimePlaces: [] };
    }
  }

  /** Removes a container's checkpoints: once no roll back can use them, they are only copies of its data. */
  async discard(name: string) {
    const volumes = await this.checkpointsOf(name).catch((): DockerVolume[] => []);
    await this.removeEach(volumes.map((volume) => volume.Name));
  }

  private checkpointsOf(name: string) {
    return this.dependencies.docker.volumes(`${CHECKPOINT.ofLabel}=${name}`);
  }

  private async removeEach(volumes: readonly string[]) {
    for (const volume of volumes) {
      await this.dependencies.docker.removeVolume(volume).catch(() => undefined);
    }
  }

  private whyNotKept(report: VolumeCopyReport): string {
    if (report.outcome === VOLUME_COPY_OUTCOME.tooBig) {
      return JOB_OUTCOMES.checkpointTooBig(sizeText(this.dependencies.limitBytes));
    }
    if (report.outcome === VOLUME_COPY_OUTCOME.noRoom) {
      return JOB_OUTCOMES.checkpointNoRoom(sizeText(report.bytes));
    }
    return report.reason ?? VOLUME_COPY_MESSAGES.noReport;
  }

  /**
   * The helper: Autoheal's image as root, with only the capabilities copying files needs, no network,
   * and each pair of mounts under /from and /to; read-only where it copies from.
   */
  private async copy(
    verb: (typeof VOLUME_COPY_VERB)[keyof typeof VOLUME_COPY_VERB],
    commandArguments: readonly string[],
    // A survey gives only what to read: nothing is mounted to write to.
    pairs: readonly { from: HelperMount; to?: HelperMount }[],
    beforeStart?: () => Promise<unknown>,
    restoreOwner?: string,
  ): Promise<VolumeCopyReport> {
    const { docker, helperImage } = this.dependencies;
    const image = await helperImage();
    const mountOf = (mount: HelperMount, target: string, readOnly: boolean) => ({
      Type: mount.type,
      Source: mount.source,
      Target: target,
      ReadOnly: readOnly,
      // An empty volume is not filled from the helper's image.
      ...(mount.type === MOUNT_TYPE_VOLUME ? { VolumeOptions: { NoCopy: true } } : {}),
    });
    const helper = `${HOST_HELPER.containerPrefix}${CHECKPOINT.helperPrefix}${randomUUID()}`;
    await docker.create(helper, {
      Image: image,
      Cmd: [COMMAND_VOLUME_COPY, verb, ...commandArguments],
      User: HOST_HELPER.user,
      Labels: {
        [HOST_HELPER.label]: HOST_HELPER.labelValue,
        ...(restoreOwner === undefined ? {} : { [RESTORE_OWNER_LABEL]: restoreOwner }),
      },
      NetworkDisabled: true,
      Healthcheck: { Test: [HOST_HELPER.noHealthcheck] },
      HostConfig: {
        Mounts: pairs.flatMap(({ from, to }, index) => [
          mountOf(from, `${CHECKPOINT.fromTarget}/${index}`, true),
          ...(to === undefined ? [] : [mountOf(to, `${CHECKPOINT.toTarget}/${index}`, false)]),
        ]),
        ReadonlyRootfs: true,
        CapDrop: [HOST_HELPER.allCapabilities],
        CapAdd: [...CHECKPOINT.capabilities],
        SecurityOpt: [HOST_HELPER.noNewPrivileges, HOST_HELPER.noSelinuxLabel],
        NetworkMode: HOST_HELPER.network,
        Memory: CHECKPOINT.memoryBytes,
        PidsLimit: HOST_HELPER.pidsLimit,
      },
    });
    try {
      await beforeStart?.();
      await docker.start(helper);
      await this.untilExited(helper);
      // Killed for its memory, it said nothing: which bound it reached is said for it.
      if ((await docker.inspect(helper))?.State.OOMKilled === true) {
        return {
          outcome: VOLUME_COPY_OUTCOME.failed,
          bytes: 0,
          availableBytes: 0,
          reason: VOLUME_COPY_MESSAGES.outOfMemory,
        };
      }
      return reportIn(await docker.logs(helper, false));
    } finally {
      await docker.remove(helper).catch(() => undefined);
    }
  }

  private async untilExited(helper: string) {
    const deadline = this.now() + CHECKPOINT.exitDeadlineMilliseconds;
    while (this.now() < deadline) {
      const details = await this.dependencies.docker.inspect(helper);
      if (details === null || !details.State.Running) {
        return;
      }
      await this.sleep(HOST_HELPER.exitPollMilliseconds);
    }
    throw new Error(VOLUME_COPY_MESSAGES.didNotFinish);
  }
}
