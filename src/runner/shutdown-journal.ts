import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { log } from "../shared/log.js";
import { describeError } from "../shared/errors.js";
import { HOST_HELPER, HOST_RUN_FOLLOW_WINDOW_MILLISECONDS, RUNNER_MESSAGES } from "../shared/constants.js";
import type { FollowedRun } from "./host-package-jobs.js";
import type { DockerClient } from "./docker-client.js";

const LABEL = "autoheal.shutdown.journal";
const RECORD = "autoheal.shutdown.record";
const schema = z.object({
  version: z.literal(1),
  id: z.uuid(),
  operation: z.string().min(1).max(256),
  target: z.string().max(256),
  step: z.number().int().nonnegative(),
  phase: z.string().min(1).max(64),
  reference: z.string().max(256).nullable(),
  at: z.number().int(),
  // A reboot's or a shutdown's record.
  power: z.literal(true).optional(),
  // How runners up to 1.5.3 marked one: the boot it was started in, null where that could not be read.
  bootId: z.string().max(64).nullable().optional(),
});
export type ShutdownRecord = z.infer<typeof schema>;
const isPowerJob = (record: ShutdownRecord) => record.power === true || record.bootId !== undefined;
// A host package run systemd owns now: followed after a restart, never launched again.
const isHandedOver = (record: ShutdownRecord) => record.phase === "delegated" && record.operation.startsWith("host:");
// A reboot's leftover helper container is removed with its record, where the store can remove containers.
type Store = Pick<DockerClient, "volumes" | "createVolume" | "removeVolume"> & Partial<Pick<DockerClient, "remove">>;
const UNTOUCHED_OPERATION = /^job:[^:]+:(start|stop|restart|pause|unpause|update)$/;

/** What turns a runner away as it starts: operations interrupted part-way, each one for a person to look at first. */
/** A record as it was shown to the person who clears it: exactly what their clearing may let go of. */
export type ShownRecord = Pick<ShutdownRecord, "id" | "operation" | "target" | "step">;

/** What was shown is not what holds the runner back now: nothing is cleared. */
export class ShownRecordsChanged extends Error {
  constructor() {
    super(RUNNER_MESSAGES.recoveryChanged);
  }
}

/** Clearing that stopped part-way: what it did let go of, for the audit, and why it stopped. */
export class ClearingIncomplete extends Error {
  constructor(
    readonly cleared: readonly ShutdownRecord[],
    cause: unknown,
  ) {
    super(RUNNER_MESSAGES.recoveryClearStopped(cleared.length, describeError(cause)));
  }
}

export class RecoveryNeeded extends Error {
  constructor(
    readonly records: readonly ShutdownRecord[],
    wayOut: string,
  ) {
    super(RUNNER_MESSAGES.recoveryNeeded(records, wayOut));
  }
}

const mutations = new Set([
  "restart",
  "start",
  "stop",
  "pause",
  "unpause",
  "rename",
  "remove",
  "removeStopped",
  "create",
  "connect",
  "disconnect",
  "createNetwork",
  "removeNetwork",
  "tag",
  "removeImage",
  "pruneBuildCache",
  "pull",
  "createVolume",
  "removeVolume",
  "putArchive",
  "runCommand",
]);

/** A write-ahead operation/phase record, on the existing engine. Never contains commands, settings or output. */
export class ShutdownJournal {
  private readonly context = new AsyncLocalStorage<{ record: ShutdownRecord; writes: Promise<void> }>();
  private readonly clock: () => number;
  // How a person clears what holds a runner back, where this runner runs.
  private readonly wayOut: string;

  constructor(
    private readonly store: Store,
    { clock = Date.now, wayOut = RUNNER_MESSAGES.clearWithRecover }: { clock?: () => number; wayOut?: string } = {},
  ) {
    this.clock = clock;
    this.wayOut = wayOut;
  }

  async pending(): Promise<ShutdownRecord[]> {
    const latest = new Map<string, ShutdownRecord>();
    for (const volume of await this.store.volumes(LABEL)) {
      if (volume.Labels?.[LABEL] !== "1")
        throw new Error("Unsupported shutdown journal; operator recovery is required.");
      const record = schema.parse(JSON.parse(volume.Labels?.[RECORD] ?? ""));
      if (volume.Name !== this.name(record))
        throw new Error("Invalid shutdown journal identity; operator recovery is required.");
      const before = latest.get(record.id);
      if (before && (before.operation !== record.operation || before.target !== record.target))
        throw new Error("Inconsistent shutdown journal; operator recovery is required.");
      if (!before || before.step < record.step) latest.set(record.id, record);
    }
    return [...latest.values()].filter((record) => record.phase !== "finished");
  }

  /**
   * Stopped at the door: every change these actions make goes through docker() below, which notes it first, so at
   * step 0 none was asked of Docker and nothing needs a person. Others also change a host in ways no note here sees.
   */
  async settleUntouched() {
    const untouched = (await this.pending()).filter(
      (record) => record.step === 0 && record.phase === "admitted" && UNTOUCHED_OPERATION.test(record.operation),
    );
    for (const record of untouched) {
      await this.finish(record);
      log(RUNNER_MESSAGES.untouchedSettled(record.operation, record.target));
    }
  }

  /**
   * A reboot or a shutdown never stands between a runner and starting: it leaves nothing half done, the control plane
   * follows how it ended by the host's boot, and one cut short is said so there, for a person to ask again. Often it
   * ends the runner before the hand-over to systemd is noted, and systemd's runs of it are never followed after a
   * restart, so its record is cleared here and its helper container removed, booted again or not. Whatever else was
   * interrupted still waits for a person.
   */
  async settleReboots() {
    for (const record of (await this.pending()).filter(isPowerJob)) {
      if (record.reference?.startsWith(HOST_HELPER.containerPrefix)) {
        await this.store.remove?.(record.reference).catch(() => undefined);
      }
      await this.finish(record);
      log(RUNNER_MESSAGES.rebootSettled(record.operation));
    }
  }

  /**
   * What stands between this runner and starting: operations interrupted part-way, which it will not step over on
   * its own because one of them may have half-applied something destructive. A hand-over to systemd is not one while
   * its run may still be followed; handed over longer ago than any run is, it is over, and only a person can say how.
   */
  async blocking(): Promise<ShutdownRecord[]> {
    return (await this.pending()).filter((record) => !isHandedOver(record) || this.beyondFollowing(record));
  }

  // A hand-over is judged once its runs are read, in reconcileHostRuns: one whose run can still be read is followed.
  async assertClean() {
    const pending = (await this.blocking()).filter((record) => !isHandedOver(record));
    if (pending.length) throw new RecoveryNeeded(pending, this.wayOut);
  }

  /**
   * Give up on what was interrupted, because a person has looked and said so: exactly the records they were shown,
   * and only as they were shown. One that has moved on since, or gone, or a shown list that is no longer what blocks,
   * clears nothing: they look again. Nothing is undone or re-applied; the record is a note that something was in
   * flight, so dropping it only says "I have checked". Each is let go as an action that ends is: its end written down
   * first, then what came before it removed, so one cut off part-way still reads as done and never as admitted.
   * Returns what it let go of.
   */
  async clearBlocking(shown: readonly ShownRecord[]): Promise<ShutdownRecord[]> {
    const now = new Map((await this.blocking()).map((record) => [record.id, record]));
    const asShown = shown.map((seen) => {
      const record = now.get(seen.id);
      const same =
        record !== undefined &&
        record.step === seen.step &&
        record.operation === seen.operation &&
        record.target === seen.target;
      return same ? record : null;
    });
    if (asShown.includes(null)) throw new ShownRecordsChanged();
    const cleared: ShutdownRecord[] = [];
    for (const record of asShown as ShutdownRecord[]) {
      try {
        await this.finish(record);
      } catch (error) {
        // Written down as done, its leftovers aside: let go all the same. Not written down: still there.
        const done = !(await this.pending()).some(({ id }) => id === record.id);
        if (done) cleared.push(record);
        throw new ClearingIncomplete(cleared, error);
      }
      cleared.push(record);
    }
    return cleared;
  }

  async run<Result>(
    operation: string,
    target: string,
    work: () => Promise<Result>,
    { reboot = false }: { reboot?: boolean } = {},
  ): Promise<Result> {
    // An approved incident enters the same executor as autonomous healing; keep its outer work identity.
    if (this.context.getStore()) return work();
    const record: ShutdownRecord = {
      version: 1,
      id: randomUUID(),
      operation,
      target,
      step: 0,
      phase: "admitted",
      reference: null,
      at: this.clock(),
      ...(reboot ? { power: true } : {}),
    };
    await this.save(record);
    return this.context.run({ record, writes: Promise.resolve() }, async () => {
      const result = await work();
      await this.finish(this.context.getStore()!.record).catch((error: unknown) =>
        log(`Retained shutdown journal for ${operation}: ${describeError(error)}`),
      );
      return result;
    });
  }

  /** systemd now owns this host job; it must be followed, never launched again after restart. */
  delegate(jobId: string) {
    return this.phase("delegated", jobId);
  }

  /** The host jobs handed to systemd whose end is not on record yet: the only ones a restart may still act for. */
  async handedOver(): Promise<ReadonlySet<string>> {
    const records = (await this.pending()).filter(isHandedOver);
    return new Set(records.flatMap(({ reference }) => (reference === null ? [] : [reference])));
  }

  async hostLaunchesSettled() {
    while (
      (await this.pending()).some((record) => record.operation.startsWith("host:") && record.phase !== "delegated")
    ) {
      await sleep(50);
    }
  }

  async reconcileHostRuns(runs: FollowedRun[]) {
    const handedOver = (await this.pending()).filter(isHandedOver);
    const runOf = (record: ShutdownRecord) =>
      runs.find((entry) => `host:${entry.jobId}` === record.operation && entry.jobId === record.reference);
    const lost = handedOver.filter((record) => runOf(record) === undefined && this.beyondFollowing(record));
    if (lost.length) throw new RecoveryNeeded(lost, this.wayOut);
    for (const record of handedOver) {
      const run = runOf(record);
      // Its files may be out of reach for now, as over a session short of channels: the next start looks again.
      if (!run)
        throw new Error(
          `Host job ${record.reference} needs operator reconciliation; its status files are unavailable.`,
        );
      void run.result.then(() => this.finish(record)).catch((error: unknown) => log(describeError(error)));
    }
  }

  // Handed over longer ago than any run is followed: its run is over.
  private beyondFollowing(record: ShutdownRecord) {
    return this.clock() - record.at >= HOST_RUN_FOLLOW_WINDOW_MILLISECONDS;
  }

  private async finish(record: ShutdownRecord) {
    const next = { ...record, step: record.step + 1, phase: "finished", reference: null, at: this.clock() };
    await this.save(next);
    const volumes = (await this.store.volumes(LABEL)).filter((volume) =>
      volume.Name.startsWith(`autoheal-shutdown-${record.id}-`),
    );
    const last = this.name(next);
    for (const volume of volumes) if (volume.Name !== last) await this.store.removeVolume(volume.Name);
    await this.store.removeVolume(last);
  }

  /** Instrument only mutation entrypoints; transport details and ordinary readers stay in DockerClient. */
  docker<Client extends object>(client: Client): Client {
    const methods = new Map<PropertyKey, unknown>();
    return new Proxy(client, {
      get: (target, key) => {
        const value = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        if (!methods.has(key))
          methods.set(key, (...args: unknown[]) => {
            const invoke = () => Reflect.apply(value, target, args);
            if (!mutations.has(String(key)) || !this.context.getStore()) return invoke();
            // Names/immutable IDs only. In particular, never record a command, archive, environment or shell input.
            const reference = typeof args[0] === "string" ? args[0].slice(0, 256) : null;
            return this.phase(String(key), reference).then(invoke);
          });
        return methods.get(key);
      },
    });
  }

  private phase(phase: string, reference: string | null): Promise<void> {
    const context = this.context.getStore()!;
    context.writes = context.writes.then(async () => {
      const next = { ...context.record, step: context.record.step + 1, phase, reference, at: this.clock() };
      await this.save(next);
      context.record = next;
    });
    return context.writes;
  }

  private save(record: ShutdownRecord) {
    return this.store.createVolume(this.name(record), { [LABEL]: "1", [RECORD]: JSON.stringify(schema.parse(record)) });
  }
  private name(record: ShutdownRecord) {
    return `autoheal-shutdown-${record.id}-${record.step}`;
  }
}
