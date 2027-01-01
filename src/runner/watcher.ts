import {
  RUNNER_MESSAGES,
  CATCH_UP_WINDOW_MILLISECONDS,
  CONTAINER_STATE_REMOVING,
  CONTAINER_STATE_RUNNING,
  EVENT_KILL,
  EXIT_CODE_SUCCESS,
  HANDLE_COOLDOWN_SECONDS,
  MILLISECONDS_PER_SECOND,
  OUTCOMES,
  RESTARTING_ACTIONS,
  RESULT_JOURNAL_FULL_RETELL_MILLISECONDS,
  RESULT_JOURNAL_WARNING_PLACES,
  TRIGGER_BY_EVENT,
  VERDICT_ESCALATED,
  VERDICT_SKIPPED,
  isAutohealHelper,
  isParkedContainer,
  type Trigger,
} from "../shared/constants.js";
import { containerProblem } from "../shared/container-problem.js";
import { modelDecision, type Decision } from "../shared/decision.js";
import { describeError } from "../shared/errors.js";
import { log } from "../shared/log.js";
import type { DecisionOutcome } from "./decider.js";
import type { DockerClient, DockerEvent } from "./docker-client.js";
import type { Executor } from "./executor.js";
import {
  buildIncidentReport,
  composeProjectOf,
  containerNameOf,
  isBroken,
  restartPolicyOf,
  summariseState,
  triggerOf,
  type ContainerDetails,
} from "./incident-report.js";
import { neighboursOf } from "./neighbours.js";
import { ResultJournalFull } from "./result-journal.js";
import type { RemedyGuard } from "./remedy-guard.js";
import { dependenciesIn } from "./topology.js";
import type { ContainerSnapshot, IncidentNotice, IncidentSubmission, Outcome } from "../shared/protocol.js";
import type { IncidentReport } from "../shared/report.js";

export interface WatcherDependencies {
  docker: Pick<
    DockerClient,
    "inspect" | "containerNames" | "composeProjectNames" | "containerSummaries" | "logs" | "allEnvironmentEntries"
  >;
  guard: RemedyGuard;
  decider: {
    decide(submission: IncidentSubmission): Promise<DecisionOutcome>;
    prepareOutcome?(submission: IncidentSubmission, decided: DecisionOutcome): Promise<void>;
    resultsLeft?(): number;
    recordOutcome(submission: IncidentSubmission, decided: DecisionOutcome, result: Outcome): Promise<void>;
  };
  executor: Pick<Executor, "carryOut" | "watches">;
  notify: (notice: IncidentNotice) => Promise<void>;
  settings: { protectedContainers: ReadonlySet<string> };
  settleMilliseconds: number;
  clock?: () => number;
}

/** What a failed container depends on among its compose project's, as their files and Docker say. */
async function dependenciesOf(
  docker: Pick<DockerClient, "inspect">,
  container: ContainerDetails,
  members: ReadonlySet<string>,
): Promise<string[]> {
  const name = containerNameOf(container);
  const others = await Promise.all(
    [...members]
      .filter((member) => member !== name)
      .map(async (member) => ({ name: member, details: await docker.inspect(member) })),
  );
  const inspected = others.flatMap(({ name: member, details }) =>
    details === null ? [] : [{ name: member, details }],
  );
  return dependenciesIn([{ name, details: container }, ...inspected], name);
}

// A container found broken, and the report its failure is decided by.
interface Failure {
  container: ContainerDetails;
  report: IncidentReport;
}

// Broken now and, if it has stopped, stopped since then. A running container has no moment it turned unhealthy.
function brokeSince(snapshot: ContainerSnapshot, since: number): boolean {
  if (containerProblem(snapshot) === null) {
    return false;
  }
  const stoppedSince = snapshot.finishedAt !== null && snapshot.finishedAt >= since;
  return snapshot.state === CONTAINER_STATE_RUNNING || stoppedSince;
}

/** Turns Docker events into handled incidents: wait, look again, decide, act, tell the owner. */
export class Watcher {
  private stopping = false;
  // When the owner was last told that the result journal is full; null while it has room.
  private fullToldAt: number | null = null;
  private readonly settling = new Set<() => void>();
  private readonly pending = new Set<Promise<void>>();
  // Containers whose failure is being looked at, from the claim until what the look leads to is done.
  private readonly looking = new Set<string>();
  // Looks still owed, each made when the wait its container is in ends: at a failure that came within that wait, and
  // at one whose own look ended in an error.
  private readonly later = new Map<string, NodeJS.Timeout>();

  constructor(private readonly dependencies: WatcherDependencies) {
    dependencies.guard.stopNoted = (name) => this.callOff(name);
  }

  stop() {
    this.stopping = true;
    for (const wake of this.settling) wake();
    this.settling.clear();
    for (const timer of this.later.values()) clearTimeout(timer);
    this.later.clear();
  }

  async handleEvent(event: DockerEvent) {
    if (this.stopping) return;
    if (isAutohealHelper(event.Actor?.Attributes)) return;
    const action = event.Action ?? "";
    const name = event.Actor?.Attributes?.name ?? "";
    if (action === EVENT_KILL) {
      this.dependencies.guard.noteKill(name);
      // Saved beside the stream, not before the next event: the stops of a burst (a stack taken down) go in one save.
      // What depends on it waits for it all the same, as a failure is handled only once the state is saved. A save
      // that can no longer happen is the guard's hold (logged once, sent with every heartbeat, every claim refused
      // meanwhile), no reason to drop Docker's event stream.
      void this.dependencies.guard.persisted().catch(() => undefined);
      return;
    }
    const trigger = TRIGGER_BY_EVENT.get(action);
    if (trigger !== undefined) {
      this.takeOn(name, trigger);
    }
  }

  /**
   * The event stream has connected: the containers that broke while nobody listened are handled as if their events
   * had come. Stopped ones count from when the stream was lost (null: never connected before), at most an hour
   * back; the old container an update keeps aside is a person's. Returns how many the guard let it take on now.
   */
  catchUp(snapshots: readonly ContainerSnapshot[], now: number, streamLostAt: number | null): number {
    const since = Math.max(streamLostAt ?? -Infinity, now - CATCH_UP_WINDOW_MILLISECONDS);
    const missed = snapshots.filter((snapshot) => brokeSince(snapshot, since) && !isParkedContainer(snapshot.name));
    const takenOn = missed.map((snapshot) => this.takeOn(snapshot.name, triggerOf(snapshot)));
    return takenOn.filter((taken) => taken).length;
  }

  /** Resolves when every incident seen so far has been handled; for tests and shutdown. */
  async settled() {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }

  // Looks at a failure now, or when the wait after its container was last handled ends; true when it is now. The
  // events of the failure being looked at right now, out of memory and then die, are that look's own.
  private takeOn(name: string, trigger: Trigger): boolean {
    if (this.stopping || this.looking.has(name)) return false;
    // Asked before the claim, not after a refused one: a wait that ended in between would leave the failure unseen.
    const waitSeconds = this.dependencies.guard.waitLeft(name);
    if (waitSeconds === null) return this.track(name, trigger);
    this.lookWhenItsWaitEnds(name, trigger, waitSeconds);
    return false;
  }

  /**
   * A failure that came within the wait after its container was last handled. A container that stays down says nothing
   * more, so no later event would bring it up again: it is looked at when that wait ends, unless someone stops or
   * changes it first.
   */
  private lookWhenItsWaitEnds(name: string, trigger: Trigger, waitSeconds: number) {
    if (this.later.has(name)) return;
    const wholeSeconds = Math.ceil(waitSeconds);
    log(RUNNER_MESSAGES.lookingAfterWait(name, trigger, wholeSeconds));
    this.lookLater(name, trigger, wholeSeconds);
  }

  private lookLater(name: string, trigger: Trigger, seconds: number) {
    const look = () => {
      this.later.delete(name);
      // A guard that cannot save its state lets no look through until it can: this one is owed still.
      if (this.dependencies.guard.stateBlocked()) {
        this.lookLater(name, trigger, HANDLE_COOLDOWN_SECONDS);
        return;
      }
      // The guard's clock is not the timer's: a moment of the wait may be left, and is waited out as well.
      this.takeOn(name, trigger);
    };
    this.callOff(name);
    // unref: a look put off must not keep a runner that is stopping alive.
    this.later.set(name, setTimeout(look, seconds * MILLISECONDS_PER_SECOND).unref());
  }

  private callOff(name: string) {
    clearTimeout(this.later.get(name));
    this.later.delete(name);
  }

  // Waits for Docker's restart policy, then handles what is still broken; false when the guard leaves it alone.
  private track(name: string, trigger: Trigger): boolean {
    const { guard, settleMilliseconds } = this.dependencies;
    if (!guard.claim(name)) {
      return false;
    }
    this.looking.add(name);
    // The next look is owed from the start, until this one has its answers: so a stop made while Docker is asked calls it
    // off. It takes the place of one put off before, where an admin's reset has ended the wait early.
    this.lookLater(name, trigger, HANDLE_COOLDOWN_SECONDS);
    log(RUNNER_MESSAGES.lookingAgain(name, trigger));
    const detectedAt = (this.dependencies.clock ?? Date.now)();
    // unref: a docker stop of the runner itself must not wait out the settle time.
    const handled = new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        this.settling.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, settleMilliseconds).unref();
      this.settling.add(wake);
    })
      .then(() => this.look(name, trigger, detectedAt))
      // What was decided is done, if not told of yet: a failure that comes from here on is another one.
      .finally(() => this.looking.delete(name))
      .then((tell) => tell?.())
      .catch((error: unknown) => log(RUNNER_MESSAGES.couldNotHandle(name, describeError(error))))
      .finally(() => this.pending.delete(handled));
    this.pending.add(handled);
    return true;
  }

  /**
   * Returns what is left once a failure is dealt with: telling of it. An error before anything is decided leaves the
   * failure unseen, and nothing sends it again, so its next look stays owed. From the decision on it is an incident,
   * which another look would only open a second time.
   */
  private async look(name: string, trigger: Trigger, detectedAt: number): Promise<(() => Promise<void>) | undefined> {
    let failure: Failure | null;
    try {
      await this.dependencies.guard.persisted();
      failure = await this.failureOf(name, trigger);
    } catch (error) {
      log(RUNNER_MESSAGES.couldNotLook(name, describeError(error)));
      return;
    }
    this.callOff(name);
    if (failure === null) return;
    return this.handle(name, failure, detectedAt);
  }

  /**
   * What Docker has to say of a failure, or null when there is nothing of its own to handle. Its claim is given back
   * then: the wait a claim begins is for a failure that was handled, and kept after a look that did nothing it left the
   * next failure, minutes later, unseen.
   */
  private async failureOf(name: string, trigger: Trigger): Promise<Failure | null> {
    if (this.stopping) return null;
    const { docker, executor, guard, settings } = this.dependencies;
    // A person's action started while this waited to settle: it is not a failure to heal.
    if (guard.isHeld(name)) {
      log(RUNNER_MESSAGES.standingAside(name));
      guard.unclaim(name);
      return null;
    }
    // Its host's page leaves it unwatched: no incident, no notice. Its claim stays: once in a while is often enough
    // to look at what nobody asked to hear of.
    if (!executor.watches(name)) {
      log(RUNNER_MESSAGES.notWatched(name));
      return null;
    }
    const container = await docker.inspect(name);
    if (container === null || container.State.Status === CONTAINER_STATE_REMOVING) {
      guard.unclaim(name);
      return null;
    }
    const restartPolicy = restartPolicyOf(container);
    if (!isBroken(container.State, restartPolicy)) {
      const exitedCleanly = !container.State.Running && container.State.ExitCode === EXIT_CODE_SUCCESS;
      log(exitedCleanly ? RUNNER_MESSAGES.exitedByDesign(name) : RUNNER_MESSAGES.recovered(name));
      guard.unclaim(name);
      return null;
    }
    const knownContainers = await docker.containerNames();
    const project = composeProjectOf(container);
    const projectContainers = project === null ? new Set<string>() : await docker.composeProjectNames(project);
    const { logs, logsProblem } = await this.logsOf(name, container);
    // Its neighbours are evidence, not a condition: without them the incident goes on as before.
    const neighbours = await neighboursOf(docker, container).catch(() => []);
    // Without them, no dependency of its may be restarted for it: it may still be restarted itself, or escalated.
    const dependencies = await dependenciesOf(docker, container, projectContainers).catch(() => []);
    const otherEnvironment = await docker.allEnvironmentEntries();
    const report = buildIncidentReport(
      container,
      trigger,
      logs,
      knownContainers,
      settings.protectedContainers,
      otherEnvironment,
      projectContainers,
      neighbours,
      logsProblem,
      dependencies,
    );
    return { container, report };
  }

  /**
   * Its logs are evidence too. Docker has none to give where logging is turned off, nor of a stopped container while
   * its log server is away, so a failure that waited for them might never be handled.
   */
  private async logsOf(name: string, container: ContainerDetails): Promise<{ logs: string; logsProblem?: string }> {
    try {
      return { logs: await this.dependencies.docker.logs(name, container.Config.Tty ?? false) };
    } catch (error) {
      const logsProblem = describeError(error);
      log(RUNNER_MESSAGES.withoutLogs(name, logsProblem));
      return { logs: "", logsProblem };
    }
  }

  private async handle(
    name: string,
    { container, report }: Failure,
    detectedAt: number,
  ): Promise<(() => Promise<void>) | undefined> {
    const { decider, executor } = this.dependencies;
    const submission = { report, detectedAt };
    const decided = await decider.decide(submission);
    // The decision may come from the control plane: check it here again, against what this host reported.
    if (this.stopping) return;
    const decision = modelDecision({ ...decided.decision }, report);
    const finalDecision = { ...decided, decision };
    try {
      await decider.prepareOutcome?.(submission, finalDecision);
    } catch (error) {
      if (!(error instanceof ResultJournalFull)) throw error;
      return this.journalFull(container, decision.diagnosis, finalDecision, error.capacity);
    }
    this.fullToldAt = null;
    const left = decider.resultsLeft?.() ?? Number.POSITIVE_INFINITY;
    const result =
      (await this.whyNotRestart(name, container, decision)) ??
      (await executor.carryOut(decision, report.containerName));
    const told =
      left > RESULT_JOURNAL_WARNING_PLACES
        ? result
        : { ...result, outcome: `${result.outcome}${RUNNER_MESSAGES.resultJournalPlacesLeft(left)}` };
    return async () => {
      await decider.recordOutcome(submission, finalDecision, result);
      await this.tellOwner(
        containerNameOf(container),
        summariseState(container),
        decision.diagnosis,
        told,
        finalDecision,
      );
    };
  }

  /**
   * No room for this action's result, so it is not taken: the owner is told the first time, and again only after a
   * while, since every failure meanwhile meets the same. Once a result fits again the next fill is told at once.
   */
  private journalFull(
    container: ContainerDetails,
    diagnosis: string,
    decided: DecisionOutcome,
    capacity: number,
  ): (() => Promise<void>) | undefined {
    log(RUNNER_MESSAGES.resultJournalFull);
    const now = (this.dependencies.clock ?? Date.now)();
    if (this.fullToldAt !== null && now - this.fullToldAt < RESULT_JOURNAL_FULL_RETELL_MILLISECONDS) return undefined;
    this.fullToldAt = now;
    const result: Outcome = {
      outcome: RUNNER_MESSAGES.resultJournalFullNotice(capacity),
      verdict: VERDICT_ESCALATED,
      executed: false,
    };
    return () => this.tellOwner(containerNameOf(container), summariseState(container), diagnosis, result, decided);
  }

  /**
   * The outcome of a restart that is not carried out, or null when nothing stands in its way. A model can take a while:
   * the container it decided about may no longer fail. Docker giving an error here is told like one the restart itself
   * meets, for a person to see to.
   */
  private async whyNotRestart(name: string, seen: ContainerDetails, decision: Decision): Promise<Outcome | null> {
    if (!RESTARTING_ACTIONS.has(decision.action)) return null;
    try {
      if (await this.stillFailing(name, seen)) return null;
      return { outcome: OUTCOMES.decidedTooLate(name), verdict: VERDICT_SKIPPED, executed: false };
    } catch (error) {
      const outcome = OUTCOMES.restartFailed(decision.target, describeError(error));
      return { outcome, verdict: VERDICT_ESCALATED, executed: false };
    }
  }

  // The same container, not one made since under its name, and still broken.
  private async stillFailing(name: string, seen: ContainerDetails): Promise<boolean> {
    const now = await this.dependencies.docker.inspect(name);
    return now !== null && now.Id === seen.Id && isBroken(now.State, restartPolicyOf(now));
  }

  private tellOwner(container: string, summary: string, diagnosis: string, result: Outcome, decided: DecisionOutcome) {
    return this.dependencies.notify({
      ...(decided.resultId === undefined ? {} : { notificationId: decided.resultId }),
      containerName: container,
      verdict: result.verdict,
      outcome: result.outcome,
      diagnosis,
      stateSummary: summary,
      incidentId: decided.incidentId,
    });
  }
}
