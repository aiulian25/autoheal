import { isLeftBehind } from "../../shared/networks.js";
import type { MaintenanceService } from "../maintenance/maintenance-service.js";
import { and, eq, gte, isNotNull, isNull, lt, or, type SQL } from "drizzle-orm";
import {
  API_ERRORS,
  type ContainerControlChange,
  givenToOllama,
  type ContainerView,
  type HostControlChange,
  type CheckpointExceptionView,
  type HostCleanupsView,
  type MissedCleanupView,
  type HostControlView,
  type HostUpdateSettingsView,
  type HostView,
  type IgnoredVersionChange,
  type JobView,
} from "../../shared/api.js";
import {
  AGENT_AUTOHEAL,
  AUDIT_ACTIONS,
  HOST_STATE,
  IGNORE_EVERY_VERSION,
  IMAGE_CLEANUP,
  IMAGE_TAG_PATTERN,
  JOB_ACTION,
  JOB_STATUS,
  CHECKPOINT_COVERAGE,
  CLEANUP_ATTEMPTS,
  CLEANUP_HISTORY_JOBS,
  KEPT_IMAGES_GAP_MILLISECONDS,
  MILLISECONDS_PER_SECOND,
  RESTART_CHOICE,
  RESTART_WINDOW_SECONDS,
  TARGET_HOST,
  type ImageCleanup,
  type JobAction,
} from "../../shared/constants.js";
import { describeError } from "../../shared/errors.js";
import { log } from "../../shared/log.js";
import type { CheckpointException, HostControl } from "../../shared/protocol.js";
import { knownTimeZone, wallClock } from "../../shared/time-zones.js";
import type { Actor, AuditLog } from "../audit/audit-log.js";
import type { DatabaseHandle } from "../database/connection.js";
import { checkpointExceptions, containerControls, hosts, ignoredVersions, jobs } from "../database/schema.js";
import { DomainError } from "../domain-error.js";
import type { HostRow } from "../hosts/hosts-service.js";
import { insideWindow, windowReadsOpenFrom } from "../host-packages/host-packages-service.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import { jobViews } from "../jobs/job-views.js";
import type { JobsService } from "../jobs/jobs-service.js";
import type { TaskAuthor } from "../tasks/tasks-service.js";
import {
  cleansOn,
  cleanupWindowAt,
  imagesPastKeeping,
  lastClosedCleanupWindow,
  type CleanupWindow,
} from "./host-control.js";

// An admin's resets within the hour: an older one is moot, since the restarts it cleared have left the window.
function recentResets(host: HostRow, now: number): Record<string, number> {
  const resets = Object.entries(JSON.parse(host.restartResetsJson) as Record<string, number>);
  return Object.fromEntries(resets.filter(([, at]) => now - at < RESTART_WINDOW_SECONDS * MILLISECONDS_PER_SECOND));
}

export interface HostControlDependencies {
  maintenance?: Pick<MaintenanceService, "forRunner" | "held">;
  databaseHandle: DatabaseHandle;
  auditLog: AuditLog;
  inventory: Pick<InventoryService, "hosts" | "containers" | "networks" | "unusedImages">;
  jobs: Pick<JobsService, "request">;
  // Each host's nightly window, from Settings → System → Host updates.
  window: () => HostUpdateSettingsView;
  clock?: () => number;
}

const AUTOHEAL: TaskAuthor = { kind: "agent", agent: AGENT_AUTOHEAL };
const OPEN_JOB_STATUSES: readonly string[] = [JOB_STATUS.pending, JOB_STATUS.delivered];
const timeZoneOf = (host: HostView | undefined) => knownTimeZone(host?.health?.packages?.timeZone);

// A tick the host's .env, the container's label or the database rule fixes can't be set from the page.
const lockedFor = (change: ContainerControlChange, container: ContainerView) =>
  (change.restart !== undefined && container.byItself.restartLock !== null) ||
  (change.update !== undefined && container.byItself.updateLock !== null);

/**
 * What each host's page lets Autoheal do there on its own: a container's ticks, the ticks a container
 * that appears later takes, and when the images no container uses are removed. The host's .env still
 * has the last word: a host that only watches changes nothing, and protected containers take no tick.
 */
export class HostControlService {
  private readonly clock: () => number;

  constructor(private readonly dependencies: HostControlDependencies) {
    this.clock = dependencies.clock ?? Date.now;
  }

  private get database() {
    return this.dependencies.databaseHandle.database;
  }

  /** How often the host's page lets Autoheal clean its unused images; "off" when it does not. */
  imageCleanupOf(hostId: string): ImageCleanup {
    return this.hostRow(hostId).imageCleanup;
  }

  private hostRow(hostId: string) {
    const host = this.database.select().from(hosts).where(eq(hosts.id, hostId)).get();
    if (host === undefined) {
      throw new DomainError(API_ERRORS.hostNotFound);
    }
    return host;
  }

  /**
   * An admin clears a container's restarts this hour and Autoheal's wait on it; the limits stay. Its runner hears
   * of it with its next answer, so only a runner that reports its waits, and so takes a reset, is asked.
   */
  /** The mounts of one container a person said to leave out of copies, each with who reviewed it and when. */
  checkpointExceptions(hostId: string, containerName: string): CheckpointExceptionView[] {
    this.hostRow(hostId);
    return this.database
      .select()
      .from(checkpointExceptions)
      .where(and(eq(checkpointExceptions.hostId, hostId), eq(checkpointExceptions.containerName, containerName)))
      .all()
      .map(({ target, source, kind, reviewedBy, reviewedAt }) => ({ target, source, kind, reviewedBy, reviewedAt }));
  }

  /**
   * A person looked at one mount and said to leave it out of copies. Only what its runner then finds to be a
   * directory holding other apps' data is ever left out: anything else stays covered whatever is kept here.
   */
  reviewCheckpointException(actor: Actor, hostId: string, containerName: string, mount: CheckpointException) {
    this.requireContainer(hostId, containerName);
    const kept = this.checkpointExceptions(hostId, containerName);
    const replaces = kept.some(({ target, kind }) => target === mount.target && kind === mount.kind);
    if (!replaces && kept.length >= CHECKPOINT_COVERAGE.exceptions) {
      throw new DomainError(API_ERRORS.checkpointExceptionLimit);
    }
    const reviewed = { ...mount, reviewedBy: actor.username, reviewedAt: this.clock() };
    this.database
      .insert(checkpointExceptions)
      .values({ hostId, containerName, ...reviewed })
      .onConflictDoUpdate({
        target: [
          checkpointExceptions.hostId,
          checkpointExceptions.containerName,
          checkpointExceptions.target,
          checkpointExceptions.kind,
        ],
        set: { source: reviewed.source, reviewedBy: reviewed.reviewedBy, reviewedAt: reviewed.reviewedAt },
      })
      .run();
    this.dependencies.auditLog.recordUserAction(
      actor,
      AUDIT_ACTIONS.checkpointExceptionReviewed,
      { kind: TARGET_HOST, id: hostId },
      { containerName, target: mount.target, source: mount.source, kind: mount.kind },
    );
    return this.checkpointExceptions(hostId, containerName);
  }

  /** The mount, or the sockets and pipes in it, is covered by copies again. */
  withdrawCheckpointException(
    actor: Actor,
    hostId: string,
    containerName: string,
    { target, kind }: Pick<CheckpointException, "target" | "kind">,
  ) {
    this.hostRow(hostId);
    const removed = this.database
      .delete(checkpointExceptions)
      .where(
        and(
          eq(checkpointExceptions.hostId, hostId),
          eq(checkpointExceptions.containerName, containerName),
          eq(checkpointExceptions.target, target),
          eq(checkpointExceptions.kind, kind),
        ),
      )
      .run();
    if (removed.changes === 0) throw new DomainError(API_ERRORS.checkpointExceptionNotFound);
    this.dependencies.auditLog.recordUserAction(
      actor,
      AUDIT_ACTIONS.checkpointExceptionWithdrawn,
      { kind: TARGET_HOST, id: hostId },
      { containerName, target, kind },
    );
    return this.checkpointExceptions(hostId, containerName);
  }

  private requireContainer(hostId: string, containerName: string) {
    this.hostRow(hostId);
    if (!this.dependencies.inventory.containers({ hostId }).some((container) => container.name === containerName)) {
      throw new DomainError(API_ERRORS.containerNotFound);
    }
  }

  // What its runner is told to leave out, by container.
  private exceptionsForRunner(hostId: string): Record<string, CheckpointException[]> {
    const rows = this.database.select().from(checkpointExceptions).where(eq(checkpointExceptions.hostId, hostId)).all();
    const byContainer: Record<string, CheckpointException[]> = {};
    for (const { containerName, target, source, kind } of rows) {
      byContainer[containerName] = [...(byContainer[containerName] ?? []), { target, source, kind }];
    }
    return byContainer;
  }

  resetRestarts(actor: Actor, hostId: string, containerName: string) {
    const host = this.hostRow(hostId);
    if (host.restartWaitJson === null) {
      throw new DomainError(API_ERRORS.restartResetUnsupported);
    }
    if (!this.dependencies.inventory.containers({ hostId }).some((container) => container.name === containerName)) {
      throw new DomainError(API_ERRORS.containerNotFound);
    }
    const now = this.clock();
    const resets = { ...recentResets(host, now), [containerName]: now };
    this.database
      .update(hosts)
      .set({ restartResetsJson: JSON.stringify(resets) })
      .where(eq(hosts.id, hostId))
      .run();
    this.dependencies.auditLog.recordUserAction(
      actor,
      AUDIT_ACTIONS.restartsReset,
      { kind: TARGET_HOST, id: hostId },
      { containerName },
    );
  }

  private hostView(hostId: string): HostView | undefined {
    return this.dependencies.inventory.hosts().find((host) => host.id === hostId);
  }

  // The host's latest job of a kind; `only` narrows which of them count.
  private lastJob(hostId: string, action: JobAction, only?: SQL): JobView | null {
    const condition = and(eq(jobs.hostId, hostId), eq(jobs.action, action), only);
    return jobViews(this.dependencies.databaseHandle, condition, 1)[0] ?? null;
  }

  // The schedule's own clean-ups: one run at once for a full disk carries that disk's task, and is none of them.
  private scheduledCleanups(hostId: string, only: SQL | undefined, count: number): JobView[] {
    const condition = and(eq(jobs.hostId, hostId), eq(jobs.action, JOB_ACTION.pruneImages), isNull(jobs.taskId), only);
    return jobViews(this.dependencies.databaseHandle, condition, count);
  }

  // When the schedule last finished a clean-up, before `before` where given. One that failed or expired is an
  // attempt, not a clean-up done: it does not use up the schedule's period.
  private lastScheduledDoneAt(hostId: string, before?: number): number | null {
    const done = and(
      eq(jobs.status, JOB_STATUS.succeeded),
      before === undefined ? undefined : lt(jobs.createdAt, before),
    );
    return this.scheduledCleanups(hostId, done, 1)[0]?.createdAt ?? null;
  }

  // The tries a window has had, newest first.
  private attemptsIn(hostId: string, window: CleanupWindow): JobView[] {
    const inWindow = and(gte(jobs.createdAt, window.opensAt), lt(jobs.createdAt, window.closesAt));
    return this.scheduledCleanups(hostId, inWindow, CLEANUP_ATTEMPTS.perWindow);
  }

  // When the open window may next be tried, or null once it has had its tries or one is on its way.
  private nextAttemptAt(hostId: string, window: CleanupWindow, now: number): number | null {
    const attempts = this.attemptsIn(hostId, window);
    const [latest] = attempts;
    if (latest === undefined) return now;
    if (OPEN_JOB_STATUSES.includes(latest.status)) return null;
    if (attempts.length >= CLEANUP_ATTEMPTS.perWindow) return null;
    const again = (latest.completedAt ?? latest.createdAt) + CLEANUP_ATTEMPTS.gapMilliseconds;
    return again < window.closesAt ? Math.max(again, now) : null;
  }

  // When the schedule's clean-up starts next: in the window open now while it still has a try, else in the next.
  private nextCleanupAt(hostId: string, cleanup: ImageCleanup, timeZone: string, now: number): number | null {
    const settings = this.dependencies.window();
    const doneAt = this.lastScheduledDoneAt(hostId);
    const window = cleanupWindowAt(cleanup, doneAt, timeZone, settings, now);
    if (window === null) return null;
    const attemptAt = window.opensAt > now ? window.opensAt : this.nextAttemptAt(hostId, window, now);
    // What the scheduler waits for too: the host's clock reading inside the window. Where a clock change repeats part
    // of the window, a try due between its two readings waits for the second one's opening.
    const eligibleAt = attemptAt === null ? null : windowReadsOpenFrom(settings, timeZone, attemptAt, window.closesAt);
    if (eligibleAt !== null) return eligibleAt;
    return cleanupWindowAt(cleanup, doneAt, timeZone, settings, window.closesAt)?.opensAt ?? null;
  }

  // The last window that was the schedule's to clean in and closed without a finished clean-up. Only where the
  // schedule had run before it: a schedule switched on since has missed nothing.
  private missedCleanup(
    hostId: string,
    cleanup: ImageCleanup,
    timeZone: string,
    now: number,
  ): MissedCleanupView | null {
    const window = lastClosedCleanupWindow(cleanup, timeZone, this.dependencies.window(), now);
    if (window === null) return null;
    const attempts = this.attemptsIn(hostId, window);
    const ranBefore = this.scheduledCleanups(hostId, lt(jobs.createdAt, window.opensAt), 1).length > 0;
    if (attempts.length === 0 && !ranBefore) return null;
    const day = wallClock(window.opensAt, timeZone);
    const wasDue = cleansOn(cleanup, day, window.opensAt, this.lastScheduledDoneAt(hostId, window.opensAt));
    const doneSince = (this.lastScheduledDoneAt(hostId) ?? 0) >= window.opensAt;
    if (!wasDue || doneSince) return null;
    return { opensAt: window.opensAt, attempts: attempts.length, lastOutcome: attempts[0]?.outcome ?? null };
  }

  view(hostId: string): HostControlView {
    const host = this.hostRow(hostId);
    const timeZone = timeZoneOf(this.hostView(hostId));
    // A host that only watches removes nothing, whatever its schedule says.
    const live = host.dryRun === false;
    const now = this.clock();
    return {
      hostId,
      restartDefault: host.restartDefault,
      updateDefault: host.updateDefault,
      imageCleanup: host.imageCleanup,
      clearBuildCache: host.clearBuildCache,
      clearLeftNetworks: host.clearLeftNetworks,
      nextCleanupAt: live ? this.nextCleanupAt(hostId, host.imageCleanup, timeZone, now) : null,
      timeZone,
      cleanups: this.cleanups(hostId),
      missedCleanup: this.missedCleanup(hostId, host.imageCleanup, timeZone, now),
    };
  }

  // Each kind of clean-up by its own last run: a run at once for a full disk never stands in for the schedule's.
  private cleanups(hostId: string): HostCleanupsView {
    const byAutoheal = eq(jobs.requestedByAgent, AGENT_AUTOHEAL);
    const scheduled = and(eq(jobs.action, JOB_ACTION.pruneImages), isNull(jobs.taskId));
    const fullDisk = and(eq(jobs.action, JOB_ACTION.pruneImages), isNotNull(jobs.taskId));
    const nightly = and(eq(jobs.action, JOB_ACTION.removeImages), byAutoheal);
    const networks = and(eq(jobs.action, JOB_ACTION.removeNetworks), byAutoheal);
    const last = (kind: SQL | undefined, count = 1) =>
      jobViews(this.dependencies.databaseHandle, and(eq(jobs.hostId, hostId), kind), count);
    return {
      scheduled: last(scheduled)[0] ?? null,
      nightly: last(nightly)[0] ?? null,
      networks: last(networks)[0] ?? null,
      fullDisk: last(fullDisk)[0] ?? null,
      recent: last(or(scheduled, fullDisk, nightly, networks), CLEANUP_HISTORY_JOBS),
    };
  }

  save(actor: Actor, hostId: string, change: HostControlChange): HostControlView {
    this.hostRow(hostId);
    this.database.update(hosts).set(change).where(eq(hosts.id, hostId)).run();
    this.dependencies.auditLog.recordUserAction(
      actor,
      AUDIT_ACTIONS.hostControlSaved,
      { kind: TARGET_HOST, id: hostId },
      { ...change },
    );
    return this.view(hostId);
  }

  /** One tick for several containers at once: a container's, a stack's or every one's. */
  setContainers(actor: Actor, hostId: string, change: ContainerControlChange) {
    this.hostRow(hostId);
    const onHost = new Map(
      this.dependencies.inventory.containers({ hostId }).map((container) => [container.name, container]),
    );
    const names = [...new Set(change.names)];
    const chosen = names.flatMap((name) => onHost.get(name) ?? []);
    if (chosen.length !== names.length) {
      throw new DomainError(API_ERRORS.containerNotFound);
    }
    if (chosen.some((container) => lockedFor(change, container))) {
      throw new DomainError(API_ERRORS.controlLocked);
    }
    const changedAt = this.clock();
    // The whole selection and its record, or none of it: a write that fails part-way leaves every choice as it was.
    this.dependencies.databaseHandle.atomically(() => {
      for (const container of chosen) {
        const values = {
          hostId,
          containerName: container.name,
          restartChoice: change.restart ?? container.byItself.restart,
          updateChoice: change.update ?? container.byItself.update,
          changedAt,
        };
        this.database
          .insert(containerControls)
          .values(values)
          .onConflictDoUpdate({ target: [containerControls.hostId, containerControls.containerName], set: values })
          .run();
      }
      this.dependencies.auditLog.recordUserAction(
        actor,
        AUDIT_ACTIONS.containerControlSaved,
        { kind: TARGET_HOST, id: hostId },
        { ...change },
      );
    });
  }

  /**
   * The newer versions a person ignores: one version (the next one shows again), every new version of a container,
   * or none any more. An ignored version gets no task, no badge and nothing on Attention.
   */
  ignoreVersions(actor: Actor, hostId: string, changes: readonly IgnoredVersionChange[]) {
    this.hostRow(hostId);
    const onHost = new Set(this.dependencies.inventory.containers({ hostId }).map(({ name }) => name));
    const valid = ({ container, version }: IgnoredVersionChange) =>
      onHost.has(container) &&
      (version === null || version === IGNORE_EVERY_VERSION || IMAGE_TAG_PATTERN.test(version));
    if (!changes.every(valid)) {
      throw new DomainError(API_ERRORS.containerNotFound);
    }
    const ignoredAt = this.clock();
    // All of them and their record, or none: a write that fails part-way leaves every container's as it was.
    this.dependencies.databaseHandle.atomically(() => {
      for (const { container, version } of changes) {
        const row = and(eq(ignoredVersions.hostId, hostId), eq(ignoredVersions.containerName, container));
        if (version === null) {
          this.database.delete(ignoredVersions).where(row).run();
          continue;
        }
        const values = { hostId, containerName: container, version, ignoredBy: actor.username, ignoredAt };
        this.database
          .insert(ignoredVersions)
          .values(values)
          .onConflictDoUpdate({ target: [ignoredVersions.hostId, ignoredVersions.containerName], set: values })
          .run();
      }
      this.dependencies.auditLog.recordUserAction(
        actor,
        AUDIT_ACTIONS.versionsIgnored,
        { kind: TARGET_HOST, id: hostId },
        { changes: changes.map((change) => ({ ...change })) },
      );
    });
  }

  /**
   * What the host's runner needs: sent back with each heartbeat, so it holds while the dashboard is away. To its
   * runner a container given to Ollama restarts as any other: what follows a restart that did not hold is the
   * dashboard's, so a runner from before it restarts it as before.
   */
  forRunner(hostId: string): HostControl {
    const host = this.hostRow(hostId);
    const containers = this.dependencies.inventory.containers({ hostId });
    const held = (name: string) => this.dependencies.maintenance?.held(hostId, name) ?? false;
    const whenFailing = (container: ContainerView) =>
      held(container.name)
        ? RESTART_CHOICE.ignore
        : container.byItself.restart === RESTART_CHOICE.repair
          ? RESTART_CHOICE.restart
          : container.byItself.restart;
    // Only "restart" restarts: a runner from before telling and going unwatched asks first instead.
    return {
      checkpointExceptions: this.exceptionsForRunner(hostId),
      ...(this.dependencies.maintenance && host.maintenanceGeneration !== null
        ? { maintenance: this.dependencies.maintenance.forRunner(hostId) }
        : {}),
      restartByDefault: !held("") && host.restartDefault === RESTART_CHOICE.restart,
      restart: Object.fromEntries(
        containers.map((container) => [container.name, whenFailing(container) === RESTART_CHOICE.restart]),
      ),
      whenFailingByDefault: held("") ? RESTART_CHOICE.ignore : host.restartDefault,
      whenFailing: Object.fromEntries(containers.map((container) => [container.name, whenFailing(container)])),
      undoFailedUpdates: containers
        .filter((container) => !held(container.name) && givenToOllama(container))
        .map((container) => container.name),
      clearBuildCache: host.clearBuildCache,
      restartsResetAt: recentResets(host, this.clock()),
    };
  }

  /** Each minute: a host whose clean-up is due gets it, once, in its own nightly window. */
  tick() {
    const window = this.dependencies.window();
    const now = this.clock();
    for (const host of this.dependencies.inventory.hosts()) {
      try {
        this.cleanUpIfDue(host, window, now);
      } catch (error) {
        log(describeError(error));
      }
    }
  }

  // Only what Compose made and left; the runner looks again before removing, and skips what a stopped container needs.
  private clearLeftNetworks(hostId: string) {
    if (!this.hostRow(hostId).clearLeftNetworks) return;
    const left = (this.dependencies.inventory.networks(hostId) ?? []).filter(isLeftBehind);
    if (left.length === 0) return;
    // Each as it is now, so the runner removes none that has become another network or come back into use.
    const leftBehind = left.map(({ name, id, project }) => ({ name, id: id ?? null, project: project ?? "" }));
    const removal = { names: left.map(({ name }) => name), evenIfStoppedNeedIt: false, leftBehind };
    this.dependencies.jobs.request(AUTOHEAL, hostId, "", JOB_ACTION.removeNetworks, null, { removal });
  }

  /**
   * The images updates replaced, once kept long enough: on any night, as updates come on any day. One Docker will not
   * let go of is asked for again the next night, not every minute of this one.
   */
  private clearKeptImages(hostId: string, now: number) {
    const images = imagesPastKeeping(this.dependencies.inventory.unusedImages(hostId) ?? [], now);
    if (images.length === 0) return;
    const last = this.lastJob(hostId, JOB_ACTION.removeImages, eq(jobs.requestedByAgent, AGENT_AUTOHEAL));
    if (last !== null && now - last.createdAt < KEPT_IMAGES_GAP_MILLISECONDS) return;
    this.dependencies.jobs.request(AUTOHEAL, hostId, "", JOB_ACTION.removeImages, null, { images });
  }

  private cleanUpIfDue(host: HostView, window: HostUpdateSettingsView, now: number) {
    const timeZone = timeZoneOf(host);
    const live = host.state === HOST_STATE.online && host.dryRun === false;
    if (!live || !insideWindow(window, timeZone, now)) {
      return;
    }
    const { imageCleanup } = this.hostRow(host.id);
    if (imageCleanup === IMAGE_CLEANUP.off) {
      return;
    }
    // Any clean-up on its way, a full disk's too, is waited for: two never run at once.
    const last = this.lastJob(host.id, JOB_ACTION.pruneImages);
    const waiting = last !== null && OPEN_JOB_STATUSES.includes(last.status);
    // The same window the host's page shows. One that did not finish is tried again in it, a bounded number of times.
    const open = cleanupWindowAt(imageCleanup, this.lastScheduledDoneAt(host.id), timeZone, window, now);
    const attemptAt = open !== null && open.opensAt <= now ? this.nextAttemptAt(host.id, open, now) : null;
    const due = attemptAt !== null && attemptAt <= now;
    if (due && !waiting) {
      this.dependencies.jobs.request(AUTOHEAL, host.id, "", JOB_ACTION.pruneImages, null);
      this.clearLeftNetworks(host.id);
    }
    this.clearKeptImages(host.id, now);
  }
}
