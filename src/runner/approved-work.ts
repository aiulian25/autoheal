import { ResultJournal, type ResultReport } from "./result-journal.js";
import {
  HOST_PACKAGE_OUTCOMES,
  HTTP_STATUS,
  IMAGE_REMOVING_ACTIONS,
  JOB_OUTCOMES,
  OUTCOMES,
  OUTCOME_TEXT_LIMIT,
  RUNNER_JOB_CONCURRENCY,
  RUNNER_MESSAGES,
  VERDICT_ESCALATED,
  VERDICT_SKIPPED,
} from "../shared/constants.js";
import { validateAnswer, type Decision } from "../shared/decision.js";
import { describeError } from "../shared/errors.js";
import { log } from "../shared/log.js";
import {
  isHostJob,
  type HostJob,
  type Job,
  type DockerJob,
  type IncidentNotice,
  type JobResult,
  type Outcome,
  type WorkItem,
} from "../shared/protocol.js";
import type { ContainerJobs } from "./container-jobs.js";
import { ControlPlaneError, refusedForGood, type ControlPlaneClient } from "./control-plane-client.js";
import type { DockerClient } from "./docker-client.js";
import type { Executor } from "./executor.js";
import type { HostPackageJobs } from "./host-package-jobs.js";
import { isBroken, restartPolicyOf, summariseState, type ContainerDetails } from "./incident-report.js";

// What a job without a container acts on, in the result journal: the host itself (its packages, its images).
const HOST_TARGET = "host";

export interface ApprovedWorkDependencies {
  maintenanceHeld?: (name: string) => boolean;
  controlPlane: Pick<ControlPlaneClient, "takeWork" | "reportWorkResult" | "reportJobResult" | "startWork">;
  docker: Pick<DockerClient, "inspect" | "containerNames">;
  executor: Pick<Executor, "carryOut">;
  jobs: Pick<ContainerJobs, "run">;
  hostJobs: Pick<HostPackageJobs, "run" | "followable">;
  notify: (notice: IncidentNotice) => Promise<void>;
  settings: { protectedContainers: ReadonlySet<string> };
}

/**
 * Runs what people decided in the dashboard: approved incident actions, and container actions.
 * Approval is not a bypass: the container is looked at again, and the menu, protected list,
 * restart budget and dry-run still apply here.
 */
// An approved action once its container is looked at again: the decision to carry out, or what came of it undone.
type LookedAgain = { container: ContainerDetails | null } & ({ decision: Decision } | { outcome: Outcome });

// A job that stopped on an error ends as failed, saying why: never left for the control plane to give up on.
const stoppedOn = (error: unknown): JobResult => ({
  succeeded: false,
  outcome: describeError(error).slice(0, OUTCOME_TEXT_LIMIT),
  output: null,
});

export class ApprovedWork {
  private busy = false;
  private stopping = false;
  private poll: Promise<void> | null = null;
  // Results the control plane did not accept yet: reported again before new work is taken, so an
  // action that ran is never mistaken for one that did not and approved a second time.
  private readonly results: ResultJournal;
  // Approved actions still going on: a restart is watched for a minute afterwards, and the
  // dashboard's other actions do not wait for that.
  private readonly running = new Set<Promise<void>>();
  // The one sending of reports under way: jobs that end together each add theirs, and it takes them.
  private reporting: Promise<void> | null = null;
  // Each container's last job, the next one asked for it chained after it: a stop is done before a removal.
  private readonly chains = new Map<string, Promise<void>>();
  // Container jobs running now, whether an image removal runs (alone), and the jobs waiting for their turn.
  private jobsRunning = 0;
  private removingImages = false;
  private readonly waitingForTurn: (() => void)[] = [];

  constructor(
    private readonly dependencies: ApprovedWorkDependencies,
    results = new ResultJournal(),
  ) {
    this.results = results;
  }

  /** One poll; skipped while the previous one is still sending or taking. Container jobs go on in the background. */
  runOnce(): Promise<void> {
    if (this.stopping || this.busy) return Promise.resolve();
    this.poll = this.pollOnce().finally(() => {
      this.poll = null;
    });
    return this.poll;
  }

  private async pollOnce() {
    if (this.busy) {
      return;
    }
    this.busy = true;
    try {
      await this.reportPending();
      const { items, jobs } = await this.dependencies.controlPlane.takeWork();
      for (const item of items) {
        this.start(item);
      }
      for (const job of jobs.filter(isHostJob)) {
        this.startHostJob(job);
      }
      for (const job of jobs.filter((job): job is DockerJob => !isHostJob(job))) {
        this.startJob(job);
      }
    } finally {
      this.busy = false;
    }
  }

  get pendingResults(): number {
    return this.results.count(["work", "job"], true);
  }

  stop() {
    this.stopping = true;
  }

  /** Flush results without taking more work. Host systemd followers retain their own durable job IDs. */
  async flush() {
    await this.reportPending();
    if (this.results.count(["work", "job"], true) > 0)
      throw new Error(`${this.results.count(["work", "job"], true)} approved results remain unacknowledged.`);
  }

  /** Includes an admitted poll whose delivered work has not been dispatched yet. */
  async settled() {
    // A failed poll must not cut short jobs admitted by an earlier successful poll.
    await this.poll?.catch(() => undefined);
    while (this.running.size > 0) {
      await Promise.all([...this.running]);
    }
  }

  private start(item: WorkItem) {
    const action = this.run(item)
      .catch((error: unknown) => log(RUNNER_MESSAGES.couldNotHandle(item.containerName, describeError(error))))
      .finally(() => this.running.delete(action));
    this.running.add(action);
  }

  private async run(item: WorkItem) {
    if (!(await this.results.reserve("work", item.id, item.target))) return;
    const { executor, notify } = this.dependencies;
    const approvedBy = OUTCOMES.approvedBy(item.approvedBy);
    const looked = await this.lookAgain(item, approvedBy);
    const result: Outcome =
      "decision" in looked
        ? ((await this.withdrawn(item)) ?? (await executor.carryOut(looked.decision, item.containerName, true)))
        : looked.outcome;
    await this.results.complete({ kind: "work", id: item.id, result });
    await notify({
      notificationId: item.id,
      containerName: item.containerName,
      verdict: result.verdict,
      outcome: result.outcome,
      diagnosis: approvedBy,
      stateSummary: looked.container === null ? "" : summariseState(looked.container),
      incidentId: item.incidentId,
    });
  }

  /**
   * Asked last, with the look at the container done and nothing left between the answer and the action: null while
   * the approval still stands, which the control plane then keeps as started. Otherwise why nothing is done: it
   * expired or was decided otherwise while this host got ready, or the control plane could not be asked.
   */
  private async withdrawn(item: WorkItem): Promise<Outcome | null> {
    try {
      if (await this.dependencies.controlPlane.startWork(item.id)) return null;
      return { outcome: OUTCOMES.approvalWithdrawn(item.containerName), verdict: VERDICT_SKIPPED, executed: false };
    } catch (error) {
      const outcome = OUTCOMES.approvalUnconfirmed(item.containerName, describeError(error));
      return { outcome: outcome.slice(0, OUTCOME_TEXT_LIMIT), verdict: VERDICT_ESCALATED, executed: false };
    }
  }

  /**
   * The container looked at again before an approved action is carried out: the action, while it is still broken. A
   * read that fails ends the action with nothing done, saying why, and back with the person: left reserved with no
   * result, it would wait for a restart of the runner to be settled.
   */
  private async lookAgain(item: WorkItem, approvedBy: string): Promise<LookedAgain> {
    const { docker, settings } = this.dependencies;
    try {
      const container = await docker.inspect(item.containerName);
      if (container === null || !isBroken(container.State, restartPolicyOf(container))) {
        const outcome = OUTCOMES.recovered(item.containerName);
        return { container, outcome: { outcome, verdict: VERDICT_SKIPPED, executed: false } };
      }
      const answer = { action: item.action, target: item.target, diagnosis: approvedBy };
      const names = await docker.containerNames();
      return {
        container,
        decision: validateAnswer(answer, item.containerName, names, settings.protectedContainers),
      };
    } catch (error) {
      const outcome = OUTCOMES.notLookedAt(item.containerName, describeError(error)).slice(0, OUTCOME_TEXT_LIMIT);
      return { container: null, outcome: { outcome, verdict: VERDICT_ESCALATED, executed: false } };
    }
  }

  /**
   * After the runner restarts: the package runs that were going on, reported once they end. A host job left behind
   * with no run to follow is reported failed, saying why: kept open, it would hold up every host job after it.
   */
  async resumeHostRuns() {
    for (const run of await this.dependencies.hostJobs.followable()) {
      await this.results.follow("job", run.jobId, HOST_TARGET);
      this.reportWhenDone(run.jobId, run.result, true);
    }
    for (const jobId of this.results.unfinished(HOST_TARGET)) {
      await this.results.follow("job", jobId, HOST_TARGET);
      const interrupted = { succeeded: false, outcome: JOB_OUTCOMES.interruptedByRestart, output: null };
      this.reportWhenDone(jobId, Promise.resolve(interrupted), true);
    }
  }

  // In the background, so a restart asked during a long update is not held up by it: several containers at once,
  // as a bulk action asks, each container's jobs in the order they were asked.
  private startJob(job: DockerJob) {
    const key = job.containerName;
    const chained = (this.chains.get(key) ?? Promise.resolve())
      .then(() => this.inTurn(IMAGE_REMOVING_ACTIONS.has(job.action), () => this.runJob(job)))
      .catch((error: unknown) => log(RUNNER_MESSAGES.couldNotHandle(key, describeError(error))));
    this.chains.set(key, chained);
    this.running.add(chained);
    void chained.finally(() => {
      this.running.delete(chained);
      if (this.chains.get(key) === chained) {
        this.chains.delete(key);
      }
    });
  }

  // ponytail: an image removal waits until no container job runs, so a steady stream of them could hold it back;
  // a queue that lets no newer job past a waiting removal if that ever shows.
  private async inTurn(alone: boolean, work: () => Promise<void>) {
    while (this.removingImages || (alone ? this.jobsRunning > 0 : this.jobsRunning >= RUNNER_JOB_CONCURRENCY)) {
      await new Promise<void>((resolve) => this.waitingForTurn.push(resolve));
    }
    if (alone) {
      this.removingImages = true;
    } else {
      this.jobsRunning += 1;
    }
    try {
      await work();
    } finally {
      if (alone) {
        this.removingImages = false;
      } else {
        this.jobsRunning -= 1;
      }
      for (const wake of this.waitingForTurn.splice(0)) {
        wake();
      }
    }
  }

  private async runJob(job: DockerJob) {
    if (!(await this.admitted(job))) return;
    const result =
      job.automatic && this.dependencies.maintenanceHeld?.(job.containerName)
        ? {
            succeeded: false,
            outcome: "Automatic work paused: maintenance policy is active or unavailable.",
            output: null,
          }
        : await this.dependencies.jobs.run(job).catch(stoppedOn);
    await this.results.complete({ kind: "job", id: job.id, result });
    log(RUNNER_MESSAGES.jobDone(job.action, job.containerName, job.requestedBy, result.outcome));
    await this.reportPending();
  }

  // An upgrade takes minutes: it runs in the background, and other work does not wait for it.
  private startHostJob(job: HostJob) {
    const launching = this.admitted(job)
      .then((admitted) => {
        if (admitted)
          this.reportWhenDone(
            job.id,
            job.automatic && this.dependencies.maintenanceHeld?.(job.containerName)
              ? Promise.resolve({
                  succeeded: false,
                  outcome: "Automatic work paused: maintenance policy is active or unavailable.",
                  output: null,
                })
              : this.dependencies.hostJobs.run(job),
          );
      })
      .catch((error: unknown) => log(describeError(error)))
      .finally(() => this.running.delete(launching));
    this.running.add(launching);
  }

  /**
   * Its reservation in the result journal: false for one already there. One the journal refuses (an interrupted action
   * on the same target) never starts, and is answered at once with why, rather than left for the control plane to
   * give up on.
   */
  private async admitted(job: Job): Promise<boolean> {
    try {
      return await this.results.reserve("job", job.id, job.containerName || HOST_TARGET);
    } catch (error) {
      const refused = { succeeded: false, outcome: describeError(error), output: null };
      await this.dependencies.controlPlane
        .reportJobResult(job.id, refused)
        .catch((reporting: unknown) => log(describeError(reporting)));
      return false;
    }
  }

  // Kept for the next poll to send, so two reports never go out at once.
  private reportWhenDone(jobId: string, running: Promise<JobResult>, followingHostRun = false) {
    void running
      .catch((error: unknown) => ({ succeeded: false, outcome: describeError(error), output: null }))
      // Never longer than the journal keeps: one it refused would hold its reservation with nothing to send.
      .then((result) => ({ ...result, outcome: result.outcome.slice(0, OUTCOME_TEXT_LIMIT) }))
      .then(async (result) => {
        const saving = this.results.complete({ kind: "job", id: jobId, result }, followingHostRun);
        this.running.add(saving);
        try {
          await saving;
          log(RUNNER_MESSAGES.hostJobDone(jobId, result.outcome));
        } finally {
          this.running.delete(saving);
        }
      })
      .catch((error: unknown) => log(describeError(error)));
  }

  private send(report: ResultReport) {
    const { controlPlane } = this.dependencies;
    if (report.kind === "job") {
      // One kept before results were weighed can be more than the control plane takes, however often it is sent:
      // what it says is then sent as too large to report, the action itself never run again.
      return controlPlane.reportJobResult(report.id, report.result).catch((error: unknown) => {
        const tooLarge = error instanceof ControlPlaneError && error.status === HTTP_STATUS.payloadTooLarge;
        if (!tooLarge) throw error;
        const outcome = HOST_PACKAGE_OUTCOMES.tooLargeToReport;
        return controlPlane.reportJobResult(report.id, { succeeded: false, outcome, output: null });
      });
    }
    if (report.kind === "work") return controlPlane.reportWorkResult(report.id, report.result);
    throw new Error("Unexpected report kind");
  }

  private reportPending(): Promise<void> {
    this.reporting ??= this.sendPending().finally(() => {
      this.reporting = null;
    });
    return this.reporting;
  }

  private async sendPending() {
    await this.results.flush(["work", "job"], (report) => this.send(report), refusedForGood);
  }
}
