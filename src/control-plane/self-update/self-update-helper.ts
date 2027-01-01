import { setTimeout as wait } from "node:timers/promises";
import type { SelfUpdateOutcome } from "../../shared/api.js";
import {
  HEALTH_HEALTHY,
  SELF_UPDATE,
  SELF_UPDATE_PHASE,
  SELF_UPDATE_STATUS,
  SELF_UPDATE_TEXT,
  type SelfUpdatePhase,
} from "../../shared/constants.js";
import { describeError } from "../../shared/errors.js";
import { recreateSpecification } from "../../runner/container-updater.js";
import type { DockerClient } from "../../runner/docker-client.js";
import { containerNameOf, type ContainerDetails } from "../../runner/incident-report.js";

import type { DatabaseSnapshot, SelfUpdateDatabase } from "./self-update-database.js";
import { unfinishedRecovery, type JournalledOutcome } from "./self-update-outcome.js";

type HelperDocker = Pick<
  DockerClient,
  "inspect" | "inspectImage" | "stop" | "rename" | "create" | "connect" | "start" | "remove"
>;

export interface SelfUpdateRequest {
  // The control plane's container, by id, and the image to run it on: its id, and the name it was asked for by.
  container: string;
  image: string;
  reference: string;
}

export interface SelfUpdateTiming {
  healthyWithinMilliseconds: number;
  watchMilliseconds: number;
  pollMilliseconds: number;
}

export const SELF_UPDATE_TIMING: SelfUpdateTiming = SELF_UPDATE;

// What holds the control plane's name, as a watch finds it: this update's container, well or not, or another's.
const HOLDER = { healthy: "healthy", unhealthy: "unhealthy", another: "another" } as const;
type Holder = (typeof HOLDER)[keyof typeof HOLDER];

// Healthy by its own check where it has one; running, where it has none.
const isHealthy = (details: ContainerDetails | null) =>
  details !== null &&
  details.State.Running === true &&
  (details.State.Health === undefined || details.State.Health.Status === HEALTH_HEALTHY);

/**
 * The earlier update this one has to take up first, or null where there is none. One to another image is over when its
 * original is gone, back under its name, or parked stopped beside a healthy container of that name: the parked copy
 * goes, as that update's watch would have removed it. Anything else of it is still in hand, and nothing new starts.
 */
async function stillInHand(
  docker: HelperDocker,
  earlier: JournalledOutcome | null,
  image: string,
): Promise<JournalledOutcome | null> {
  const recovery = unfinishedRecovery(earlier);
  if (earlier === null || recovery === null || earlier.to === image) return earlier;
  const original = await docker.inspect(recovery.original);
  if (original === null) return null;
  const originalName = containerNameOf(original);
  if (originalName === recovery.name) return null;
  const parked = originalName === `${recovery.name}${SELF_UPDATE.previousSuffix}` && original.State.Running !== true;
  if (!parked || !isHealthy(await docker.inspect(recovery.name))) {
    throw new Error(SELF_UPDATE_TEXT.earlierUnfinished(earlier.to));
  }
  await docker.remove(originalName, false);
  return null;
}

/**
 * Autoheal's own container on a new image, as its update helper does it, outside the container it replaces: the old
 * one stopped, its database copied and checked with no writer left, the old one kept aside under another name, the
 * new one made with everything the old one was given, then watched. One that holds sees the old one and the copy
 * removed. One that does not is stopped, and only when it has stopped is the database put back if the old version
 * could not open it, and the old one started. Each phase is recorded before it begins, outside the database, so a later
 * helper can take it up from what Docker shows. Where nothing can safely start, it says so and leaves everything kept.
 */
export async function selfUpdate(
  docker: HelperDocker,
  request: SelfUpdateRequest,
  record: (outcome: JournalledOutcome) => void,
  database: SelfUpdateDatabase,
  earlier: JournalledOutcome | null = null,
  timing: SelfUpdateTiming = SELF_UPDATE_TIMING,
  now: () => number = Date.now,
): Promise<SelfUpdateOutcome> {
  const carried = await stillInHand(docker, earlier, request.image);
  const resumed = unfinishedRecovery(carried);
  const original = resumed?.original ?? request.container;
  const old = await docker.inspect(original);
  if (old === null && resumed === null) {
    throw new Error(`no container ${request.container}`);
  }
  const name = resumed?.name ?? containerNameOf(old!);
  const previous = `${name}${SELF_UPDATE.previousSuffix}`;
  const startedAt = carried !== null && resumed !== null ? carried.startedAt : now();
  const from = (resumed !== null ? carried?.from : old?.Image) ?? "";
  let phase: SelfUpdatePhase = resumed?.phase ?? SELF_UPDATE_PHASE.preparing;
  let snapshot: DatabaseSnapshot | null = resumed?.snapshot ?? null;
  let replacement: string | null = resumed?.replacement ?? null;
  // Sticky: an earlier helper of this same update may already have promised to put the database back. A new update
  // starts without it, or the version it brings would settle work as if its own database had gone back.
  let dataRestored = resumed !== null && carried?.dataRestored === true;
  // The attempt the control plane named as it asked for this update, kept on every step: the one a database that went
  // back is settled for, and only once. A record from before attempts were kept has none, and none is made up here.
  const sameUpdate = resumed !== null || carried?.to === request.image;
  const attempt = sameUpdate ? (carried?.attempt ?? null) : null;
  // Whether this helper asked the container it made to start: from then on that one may have written to the database,
  // whatever Docker answered.
  let startAsked = false;
  const outcomeOf = (status: SelfUpdateOutcome["status"], message: string, final: boolean) => ({
    status,
    from,
    to: request.image,
    reference: request.reference,
    startedAt,
    finishedAt: final ? now() : null,
    message,
  });
  const step = (status: SelfUpdateOutcome["status"], message: string, final: boolean) => {
    const outcome = outcomeOf(status, message, final);
    const recovery = final
      ? null
      : { version: SELF_UPDATE.recoveryVersion, phase, original, name, snapshot, replacement };
    record({ ...outcome, recovery, dataRestored, attempt });
    return outcome;
  };
  // How it ended, written down where it can be: an ending that cannot be is still told to whoever started this, with
  // why it is not on record, instead of being lost with the helper.
  const ending = (status: SelfUpdateOutcome["status"], message: string, final: boolean) => {
    try {
      return step(status, message, final);
    } catch (unsaved) {
      return outcomeOf(status, `${message} ${SELF_UPDATE_TEXT.progressNotSaved(describeError(unsaved))}`, final);
    }
  };
  // This update's own: the container it made, where its record says which that is, and on the image it asked for.
  // A record from before the container was kept is told by the image alone.
  const isThisUpdates = (holder: ContainerDetails) =>
    holder.Image === request.image && (replacement === null || holder.Id === replacement);
  const isTheOriginal = (details: ContainerDetails | null) => details !== null && old !== null && details.Id === old.Id;
  const holderNow = async (): Promise<Holder> => {
    const holder = await docker.inspect(name);
    if (holder !== null && !isThisUpdates(holder)) return HOLDER.another;
    return isHealthy(holder) ? HOLDER.healthy : HOLDER.unhealthy;
  };
  const healthyBefore = async (deadline: number): Promise<Holder> => {
    while (now() < deadline) {
      const holder = await holderNow();
      if (holder !== HOLDER.unhealthy) return holder;
      await wait(timing.pollMilliseconds);
    }
    return HOLDER.unhealthy;
  };
  const staysHealthy = async (deadline: number): Promise<Holder> => {
    while (now() < deadline) {
      const holder = await holderNow();
      if (holder !== HOLDER.healthy) return holder;
      await wait(timing.pollMilliseconds);
    }
    return HOLDER.healthy;
  };
  const anotherHolds = () => blocked(new Error(SELF_UPDATE_TEXT.notThisUpdates(name)));
  // Asked to stop, and seen to have: nothing is done to its data on the word of the stop alone.
  const stopped = async (container: string) => {
    await docker.stop(container, SELF_UPDATE.stopTimeoutSeconds);
    if ((await docker.inspect(container))?.State.Running === true) {
      throw new Error(`${container} did not stop`);
    }
  };
  // Asked to start, and seen to be running: a container is never reported as put back on the asking alone.
  const started = async (container: string) => {
    await docker.start(container);
    if ((await docker.inspect(container))?.State.Running !== true) {
      throw new Error(`${container} did not start`);
    }
  };
  const blocked = (error: unknown) =>
    ending(SELF_UPDATE_STATUS.blocked, SELF_UPDATE_TEXT.blocked(describeError(error)), false);
  const finish = (status: SelfUpdateOutcome["status"], message: string) => {
    phase = SELF_UPDATE_PHASE.finished;
    return ending(status, message, true);
  };
  /**
   * Going back when that it is going back could not be written down. Putting the database back needs that record, so
   * none is put back here. What needs no record is done: where this helper knows nothing it made was ever asked to
   * start, and the database is as the copy has it, the original is its own again, under its name and running. It is
   * the original by identity, and only what this update made is removed. Anything else is left exactly as it is.
   */
  const backWithoutRecord = async (message: string, unsaved: unknown) => {
    const why = SELF_UPDATE_TEXT.progressNotSaved(describeError(unsaved));
    const leftAsItIs = (reason: string) =>
      outcomeOf(SELF_UPDATE_STATUS.blocked, SELF_UPDATE_TEXT.blocked(`${message} ${why} ${reason}`), false);
    try {
      const untouched = resumed === null && !startAsked && (snapshot === null || !database.needsRestore(snapshot));
      if (!untouched) return leftAsItIs(SELF_UPDATE_TEXT.mayHaveWritten);
      const holder = await docker.inspect(name);
      const isOriginal = isTheOriginal(holder);
      if (holder !== null && !isOriginal && !isThisUpdates(holder)) {
        return leftAsItIs(SELF_UPDATE_TEXT.notThisUpdates(name));
      }
      const parked = isOriginal ? null : await docker.inspect(previous);
      if (!isOriginal && !isTheOriginal(parked)) return leftAsItIs(SELF_UPDATE_TEXT.notTheOriginal(previous));
      if (holder !== null && !isOriginal) await docker.remove(holder.Id ?? name, false);
      if (!isOriginal) await docker.rename(parked?.Id ?? previous, name);
      await started(old?.Id ?? name);
      return finish(SELF_UPDATE_STATUS.failed, `${message} ${why}`);
    } catch (error) {
      return leftAsItIs(describeError(error));
    }
  };
  const rollBack = async (status: SelfUpdateOutcome["status"], message: string) => {
    phase = SELF_UPDATE_PHASE.rollingBack;
    try {
      step(SELF_UPDATE_STATUS.updating, message, false);
    } catch (unsaved) {
      return backWithoutRecord(message, unsaved);
    }
    try {
      // What holds its name may be the new one, or the old one if an earlier helper got that far.
      const holder = await docker.inspect(name);
      const isOriginal = isTheOriginal(holder);
      // Neither this update's nor the one it set aside: someone else's container is not stopped or removed for it.
      if (holder !== null && !isOriginal && !isThisUpdates(holder)) return anotherHolds();
      const parked = isOriginal ? null : await docker.inspect(previous);
      // Going back needs the old container. With it gone, what runs is left running and its database as it is: taking
      // them down would leave nothing that could start.
      if (!isOriginal && parked === null) {
        return finish(SELF_UPDATE_STATUS.failed, SELF_UPDATE_TEXT.nothingToGoBackTo);
      }
      if (!isOriginal && !isTheOriginal(parked)) return blocked(new Error(SELF_UPDATE_TEXT.notTheOriginal(previous)));
      // By identity from here on: what was checked is what is stopped, removed, renamed and started.
      if (holder !== null && (!isOriginal || holder.State.Running === true)) await stopped(holder.Id ?? name);
      if (holder !== null && !isOriginal) await docker.remove(holder.Id ?? name, false);
      if (snapshot === null) throw new Error("no copy of the database was kept");
      // Promised before the file moves, so a helper that dies mid-restore still leaves the fence behind: the control
      // plane that comes up on the older data settles what the replaced one dispatched instead of handing it out again.
      if (!dataRestored && database.needsRestore(snapshot)) {
        dataRestored = true;
        step(SELF_UPDATE_STATUS.updating, message, false);
      }
      const restored = database.restoreIfNeeded(snapshot);
      if (!isOriginal) await docker.rename(parked?.Id ?? previous, name);
      await started(old?.Id ?? name);
      return finish(status, restored ? `${message} ${SELF_UPDATE_TEXT.dataRestored}` : message);
    } catch (error) {
      return blocked(error);
    }
  };
  // Held for the whole watch: what the old version needed goes.
  const watch = async () => {
    phase = SELF_UPDATE_PHASE.watching;
    step(SELF_UPDATE_STATUS.watching, SELF_UPDATE_TEXT.watching, false);
    const held = await staysHealthy(now() + timing.watchMilliseconds);
    if (held === HOLDER.another) return anotherHolds();
    if (held === HOLDER.unhealthy) return rollBack(SELF_UPDATE_STATUS.rolledBack, SELF_UPDATE_TEXT.didNotHold);
    // Only the container this update set aside goes: one of another identity under that name is someone else's.
    const parked = await docker.inspect(previous);
    if (parked !== null && !isTheOriginal(parked)) {
      return blocked(new Error(SELF_UPDATE_TEXT.notTheOriginal(previous)));
    }
    if (parked !== null) await docker.remove(parked.Id ?? previous, false);
    if (snapshot !== null) database.discard(snapshot);
    return finish(SELF_UPDATE_STATUS.succeeded, SELF_UPDATE_TEXT.succeeded);
  };

  if (resumed !== null) {
    // What Docker shows decides, as the record may be a step behind it.
    if (old === null) {
      const holder = await docker.inspect(name);
      if (!isHealthy(holder)) return blocked(new Error(`${original} is gone`));
      // Only a container on the image this update asked for is this update's. Any other was put there by hand since:
      // it is not called a success, and the copy of the database from before the update is not removed on a guess.
      if (holder?.Image !== request.image) return finish(SELF_UPDATE_STATUS.failed, SELF_UPDATE_TEXT.replacedOutside);
      if (snapshot !== null) database.discard(snapshot);
      // One that was going back, or had put the database back, did not hold: what runs now was started elsewhere.
      const wentBack = resumed.phase === SELF_UPDATE_PHASE.rollingBack || dataRestored;
      if (!wentBack) return finish(SELF_UPDATE_STATUS.succeeded, SELF_UPDATE_TEXT.succeeded);
      const restoredNote = dataRestored ? ` ${SELF_UPDATE_TEXT.dataRestored}` : "";
      return finish(SELF_UPDATE_STATUS.failed, `${SELF_UPDATE_TEXT.startedOutside}${restoredNote}`);
    }
    if (resumed.phase === SELF_UPDATE_PHASE.rollingBack) {
      return rollBack(SELF_UPDATE_STATUS.rolledBack, SELF_UPDATE_TEXT.interrupted);
    }
    if (containerNameOf(old) === previous) {
      const holder = await holderNow();
      if (holder === HOLDER.another) return anotherHolds();
      if (holder === HOLDER.healthy) return watch();
      return rollBack(SELF_UPDATE_STATUS.rolledBack, SELF_UPDATE_TEXT.interrupted);
    }
  }
  const current = old!;
  step(SELF_UPDATE_STATUS.updating, SELF_UPDATE_TEXT.started, false);
  const specification = recreateSpecification(
    current,
    (await docker.inspectImage(current.Image ?? ""))?.Config ?? {},
    request.image,
  );
  specification.create.Labels = {
    ...(specification.create.Labels as Record<string, string> | undefined),
    [SELF_UPDATE.referenceLabel]: request.reference,
  };
  try {
    await stopped(name);
    snapshot = await database.snapshot();
    // Noted before the replacing begins, and part of what may fail before it: with no room left to write this, after
    // a large copy say, the old one is started again like for any other failure here, not left stopped.
    phase = SELF_UPDATE_PHASE.replacing;
    step(SELF_UPDATE_STATUS.updating, SELF_UPDATE_TEXT.started, false);
  } catch (error) {
    // Nothing has been replaced, and its database is its own.
    phase = SELF_UPDATE_PHASE.preparing;
    const message = SELF_UPDATE_TEXT.helperFailed(describeError(error));
    try {
      await started(name);
    } catch (notStarted) {
      return blocked(notStarted);
    }
    // The old one runs on its own database, seen to: the copy is not needed, and its room may be what was missing.
    if (snapshot !== null) database.discard(snapshot);
    snapshot = null;
    return finish(SELF_UPDATE_STATUS.failed, message);
  }
  try {
    // Parking the original belongs inside the replacement, not before it: a refused rename has to put the original
    // back, and one Docker carried out whose answer was lost must not read as one that never happened. Which it was
    // is told apart below by what holds the name, so neither leaves the dashboard stopped with nothing replacing it.
    await docker.rename(name, previous);
    replacement = await docker.create(name, specification.create);
    // Which container this update made is on record before it starts: a later helper tells it from any other.
    step(SELF_UPDATE_STATUS.updating, SELF_UPDATE_TEXT.started, false);
    for (const [network, endpoint] of specification.extraNetworks) {
      await docker.connect(network, name, endpoint);
    }
    startAsked = true;
    await docker.start(name);
  } catch (error) {
    return rollBack(SELF_UPDATE_STATUS.failed, SELF_UPDATE_TEXT.helperFailed(describeError(error)));
  }
  const cameUp = await healthyBefore(now() + timing.healthyWithinMilliseconds);
  if (cameUp === HOLDER.another) return anotherHolds();
  if (cameUp === HOLDER.unhealthy) return rollBack(SELF_UPDATE_STATUS.rolledBack, SELF_UPDATE_TEXT.notHealthy);
  return watch();
}
