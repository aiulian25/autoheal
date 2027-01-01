import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { z } from "zod";
import { API_ERRORS, hasUpdate, type UpdateRunView } from "../../shared/api.js";
import {
  AGENT_AUTOHEAL,
  AUDIT_ACTIONS,
  JOB_ACTION,
  JOB_STATUS,
  REPORT_LIMITS,
  TARGET_HOST,
  UPDATE_RUN_INTERRUPTED,
  UPDATE_RUN_STATUS,
  type UpdateRunStatus,
} from "../../shared/constants.js";
import type { Actor, AuditLog } from "../audit/audit-log.js";
import type { DatabaseHandle } from "../database/connection.js";
import { jobs, updateRuns } from "../database/schema.js";
import { DomainError } from "../domain-error.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import type { TopologyService } from "../inventory/topology-service.js";
import { updateTaskKey } from "../tasks/detectors.js";
import type { TaskAuthor, TasksService } from "../tasks/tasks-service.js";
import type { JobsService } from "./jobs-service.js";

type UpdateRunRow = typeof updateRuns.$inferSelect;

export interface UpdateRunsDependencies {
  databaseHandle: DatabaseHandle;
  auditLog: AuditLog;
  jobs: Pick<JobsService, "request" | "onFinished">;
  inventory: Pick<InventoryService, "containers">;
  tasks: Pick<TasksService, "openFor">;
  // A fresh review of what updating a container touches; absent where no host can give one.
  topology?: Pick<TopologyService, "refresh">;
  clock?: () => number;
}

/** What a person reviewed before a container's update: its fingerprint, and the containers it touches by name. */
export interface ReviewedUpdate {
  fingerprint: string;
  members: readonly string[];
  // The very container that was reviewed, where its host said: one made since under its name is another.
  containerId?: string;
}

const AUTOHEAL: TaskAuthor = { kind: "agent", agent: AGENT_AUTOHEAL };
// A job its runner has yet to take or answer: how it went is still to be heard.
const WAITING: ReadonlySet<string> = new Set([JOB_STATUS.pending, JOB_STATUS.delivered]);
// A fresh review of the next one that could not be had.
const REVIEW_FAILED = Symbol("review failed");
const storedNames = z.array(z.string().min(1).max(REPORT_LIMITS.nameCharacters));
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
// Runs kept before reviews named their members hold the fingerprint alone.
const storedReview = z.union([
  fingerprint.transform((value): ReviewedUpdate => ({ fingerprint: value, members: [] })),
  z.object({ fingerprint, members: storedNames, containerId: z.string().min(1).max(128).optional() }),
]);
const reviewsOf = (run: UpdateRunRow): Record<string, ReviewedUpdate> =>
  run.expectedResourcesJson === null
    ? {}
    : z.record(z.string(), storedReview).parse(JSON.parse(run.expectedResourcesJson));
const sameNames = (first: readonly string[], second: readonly string[]) =>
  JSON.stringify([...first].sort()) === JSON.stringify([...second].sort());
const namesOf = (run: UpdateRunRow) => storedNames.parse(JSON.parse(run.namesJson));

/**
 * Several containers' new images on one host, applied one at a time in the order a person gave them.
 * Each waits for the one before it to come back healthy; the first that does not stops the run, and the
 * ones after it wait for a person. The person asks for the first; Autoheal asks for each next one.
 */
export class UpdateRunsService {
  private readonly clock: () => number;

  constructor(private readonly dependencies: UpdateRunsDependencies) {
    this.clock = dependencies.clock ?? Date.now;
    dependencies.jobs.onFinished((job, succeeded) => this.jobFinished(job.id, succeeded));
    this.reconcile();
  }

  private get database() {
    return this.dependencies.databaseHandle.database;
  }

  start(
    actor: Actor,
    hostId: string,
    names: readonly string[],
    reviews?: Readonly<Record<string, ReviewedUpdate>>,
  ): UpdateRunView {
    const ordered = [...new Set(names)];
    if (this.runningOn(hostId) !== undefined) {
      throw new DomainError(API_ERRORS.updateRunBusy);
    }
    this.requireWaiting(hostId, ordered);
    // The first job and the run that follows it are kept together. Asked first: a host that can't take it says so
    // to the person asking, and nothing is kept.
    const run = this.dependencies.databaseHandle.atomically(() => {
      const first = this.request({ kind: "user", actor }, hostId, ordered[0]!, reviews?.[ordered[0]!]?.fingerprint);
      const now = this.clock();
      const started = this.database
        .insert(updateRuns)
        .values({
          id: randomUUID(),
          hostId,
          namesJson: JSON.stringify(ordered),
          expectedResourcesJson: reviews === undefined ? null : JSON.stringify(reviews),
          status: UPDATE_RUN_STATUS.running,
          doneCount: 0,
          currentJobId: first,
          requestedByUserId: actor.userId,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      this.dependencies.auditLog.recordUserAction(
        actor,
        AUDIT_ACTIONS.updateRunStarted,
        { kind: TARGET_HOST, id: hostId },
        { names: ordered },
      );
      return started;
    });
    return this.view(run);
  }

  /** The host's newest run, going or ended; null before its first. */
  latest(hostId: string): UpdateRunView | null {
    const run = this.database
      .select()
      .from(updateRuns)
      .where(eq(updateRuns.hostId, hostId))
      .orderBy(desc(updateRuns.createdAt))
      .limit(1)
      .get();
    return run === undefined ? null : this.view(run);
  }

  /**
   * At the start: what a run's job did while nobody was left to hear of it, and a run whose job is gone. One still
   * waiting on its job hears of it as it ends.
   */
  private reconcile() {
    const running = this.database
      .select()
      .from(updateRuns)
      .where(eq(updateRuns.status, UPDATE_RUN_STATUS.running))
      .all();
    for (const run of running) {
      const job =
        run.currentJobId === null
          ? undefined
          : this.database.select().from(jobs).where(eq(jobs.id, run.currentJobId)).get();
      if (job === undefined) {
        this.end(run, UPDATE_RUN_STATUS.stopped, run.currentJobId);
        continue;
      }
      if (!WAITING.has(job.status)) this.jobFinished(job.id, job.status === JOB_STATUS.succeeded);
    }
  }

  private jobFinished(jobId: string, succeeded: boolean) {
    const run = this.database
      .select()
      .from(updateRuns)
      .where(and(eq(updateRuns.currentJobId, jobId), eq(updateRuns.status, UPDATE_RUN_STATUS.running)))
      .get();
    if (run === undefined) {
      return;
    }
    if (!succeeded) {
      this.end(run, UPDATE_RUN_STATUS.stopped, jobId);
      return;
    }
    void this.next({ ...run, doneCount: run.doneCount + 1 }).catch(() => this.end(run, UPDATE_RUN_STATUS.stopped));
  }

  /**
   * The containers this run has itself replaced so far: the ones it updated, and whatever their own reviews said
   * updating them touches. Only these may be other instances now than a later review saw, by this run's doing.
   */
  private replacedSoFar(run: UpdateRunRow): ReadonlySet<string> {
    const reviews = reviewsOf(run);
    const updated = namesOf(run).slice(0, run.doneCount);
    return new Set(updated.flatMap((name) => [name, ...(reviews[name]?.members ?? [])]));
  }

  /**
   * The fingerprint the next update must still match. The containers before it in this run were replaced by it, so
   * a review a person made that names one of them names a container that is now a new instance: a fresh review that
   * touches the very same containers, by name, stands in for it. Only then. A review naming none of them has nothing
   * of this run's to explain a change, and a container that is itself another than the one reviewed was not changed
   * by this run either: both keep the first fingerprint, as does a fresh review that touches others or that the host
   * cannot give, and the update refuses where anything differs.
   */
  private async fingerprintFor(run: UpdateRunRow, name: string): Promise<string | undefined> {
    const reviewed = reviewsOf(run)[name];
    const topology = this.dependencies.topology;
    if (reviewed === undefined || reviewed.members.length === 0 || topology === undefined) return reviewed?.fingerprint;
    const replaced = this.replacedSoFar(run);
    if (!reviewed.members.some((member) => replaced.has(member))) return reviewed.fingerprint;
    const fresh = await topology.refresh(run.hostId, name);
    if (fresh === null || fresh.refusals.length > 0) return reviewed.fingerprint;
    const sameMembers = sameNames(
      fresh.members.map((member) => member.name),
      reviewed.members,
    );
    const itselfNow = fresh.rolloutSafety?.sourceContainerId;
    const itselfReplacedOutside =
      !replaced.has(name) && reviewed.containerId !== undefined && itselfNow !== reviewed.containerId;
    return sameMembers && !itselfReplacedOutside ? fresh.fingerprint : reviewed.fingerprint;
  }

  /**
   * Asks for the next one, or ends the run when none is left. `run` is as it was when the job before finished, its
   * count past that one. The next job and the run's move to it are kept together, and only while the run still waits
   * on that job: heard of twice, as when a start finds it finished while a first hearing still waits on a review,
   * the run moves once.
   */
  private async next(run: UpdateRunRow) {
    const name = namesOf(run)[run.doneCount];
    if (name === undefined) {
      this.end(run, UPDATE_RUN_STATUS.finished);
      return;
    }
    const expected = await this.fingerprintFor(run, name).catch((): typeof REVIEW_FAILED => REVIEW_FAILED);
    if (expected === REVIEW_FAILED) {
      this.end(run, UPDATE_RUN_STATUS.stopped);
      return;
    }
    try {
      this.dependencies.databaseHandle.atomically(() => {
        if (this.database.select({ id: updateRuns.id }).from(updateRuns).where(this.stillAt(run)).get() === undefined)
          return;
        const jobId = this.request(AUTOHEAL, run.hostId, name, expected);
        this.database
          .update(updateRuns)
          .set({ doneCount: run.doneCount, currentJobId: jobId, updatedAt: this.clock() })
          .where(eq(updateRuns.id, run.id))
          .run();
      });
    } catch (error) {
      // Gone, kept aside, or its label turned updates off since it was ticked: it waits with the rest.
      if (!(error instanceof DomainError)) {
        throw error;
      }
      this.end(run, UPDATE_RUN_STATUS.stopped);
    }
  }

  // The run still going, and still waiting on the job it waited on when `run` was read.
  private stillAt(run: UpdateRunRow) {
    return and(
      eq(updateRuns.id, run.id),
      eq(updateRuns.status, UPDATE_RUN_STATUS.running),
      run.currentJobId === null ? isNull(updateRuns.currentJobId) : eq(updateRuns.currentJobId, run.currentJobId),
    );
  }

  // The update closes the container's update task when it comes back healthy.
  private request(author: TaskAuthor, hostId: string, name: string, expectedResourcesFingerprint?: string): string {
    const task = this.dependencies.tasks.openFor(updateTaskKey(hostId, name));
    return this.dependencies.jobs.request(
      author,
      hostId,
      name,
      JOB_ACTION.update,
      task?.id ?? null,
      expectedResourcesFingerprint ? { expectedResourcesFingerprint } : {},
    ).id;
  }

  /**
   * A run that stopped keeps the job that stopped it, so the page can say what happened; a finished one keeps none.
   * Only while it still waits on the job it waited on when `run` was read: one moved on since is not this one's to end.
   */
  private end(run: UpdateRunRow, status: UpdateRunStatus, stoppedBy: string | null = null) {
    // Stopped by the job it waited on, that one is left named as it is: it may be one no longer there.
    const job = stoppedBy === run.currentJobId ? {} : { currentJobId: stoppedBy };
    this.database
      .update(updateRuns)
      .set({ status, doneCount: run.doneCount, ...job, updatedAt: this.clock() })
      .where(this.stillAt(run))
      .run();
  }

  private runningOn(hostId: string): UpdateRunRow | undefined {
    return this.database
      .select()
      .from(updateRuns)
      .where(and(eq(updateRuns.hostId, hostId), eq(updateRuns.status, UPDATE_RUN_STATUS.running)))
      .get();
  }

  // Each one must be on the host with a new image waiting that someone may apply.
  private requireWaiting(hostId: string, names: readonly string[]) {
    if (names.length === 0) {
      throw new DomainError(API_ERRORS.noUpdate);
    }
    const containers = new Map(
      this.dependencies.inventory.containers({ hostId }).map((container) => [container.name, container]),
    );
    for (const name of names) {
      const container = containers.get(name);
      if (container === undefined) {
        throw new DomainError(API_ERRORS.containerNotFound);
      }
      if (container.handsOff !== null) {
        throw new DomainError(API_ERRORS.handsOff);
      }
      if (!hasUpdate(container)) {
        throw new DomainError(API_ERRORS.noUpdate);
      }
    }
  }

  /**
   * The words its runner gave for the job that stopped the run, so the page says what happened rather than a guess. A
   * job that is no longer there stopped it at a start, with nobody left to hear how it went.
   */
  private outcomeOf(jobId: string | null): string | null {
    if (jobId === null) return null;
    const job = this.database.select({ outcome: jobs.outcome }).from(jobs).where(eq(jobs.id, jobId)).get();
    return job === undefined ? UPDATE_RUN_INTERRUPTED : job.outcome;
  }

  private view(run: UpdateRunRow): UpdateRunView {
    const names = namesOf(run);
    const waitingOn = names[run.doneCount] ?? null;
    return {
      id: run.id,
      hostId: run.hostId,
      names,
      status: run.status,
      current: run.status === UPDATE_RUN_STATUS.running ? waitingOn : null,
      done: names.slice(0, run.doneCount),
      failed: run.status === UPDATE_RUN_STATUS.stopped ? waitingOn : null,
      failedOutcome: run.status === UPDATE_RUN_STATUS.stopped ? this.outcomeOf(run.currentJobId) : null,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }
}
