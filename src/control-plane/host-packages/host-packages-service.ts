import { and, desc, eq, gte, inArray, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import {
  API_ERRORS,
  countPackages,
  type HalfInstalledView,
  type HostPackageSummaryView,
  type HostPackagesView,
  type HostUpdateSettingsView,
  type HostView,
  type JobView,
} from "../../shared/api.js";
import {
  AGENT_AUTOHEAL,
  AUDIT_ACTIONS,
  AUTOMATIC_UPDATE_MINIMUM_FREE_BYTES,
  BOOT_FILESYSTEM,
  CONTAINER_PROBLEMS,
  CONTAINER_RUNTIME_PACKAGES,
  CORE_SYSTEM_PACKAGES,
  LIVE_EVENT,
  DATA_PACKAGE_PREFIXES,
  HOST_PACKAGE_ACTIONS,
  HOST_PACKAGE_OUTCOMES,
  HOST_PACKAGE_FIRST_CHECK_RETRY_MILLISECONDS,
  HOST_PACKAGE_QUIET_MILLISECONDS,
  HOST_PACKAGE_RECENT_JOBS,
  HOST_PACKAGE_TASK_TEXT,
  HOST_PACKAGES,
  HOST_STATE,
  HOST_UPDATE_DEFAULTS,
  HOST_UPDATE_WINDOW_SAME_TIMES,
  CHANGING_PACKAGE_ACTIONS,
  isChangingPackageAction,
  isPowerAction,
  JOB_ACTION,
  JOB_STATUS,
  KERNEL_PACKAGE_PREFIXES,
  LIBRARY_PACKAGE_PREFIX,
  MILLISECONDS_PER_SECOND,
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_MINUTE,
  MINUTES_PER_HOUR,
  PACKAGES_UNSUPPORTED,
  POWER,
  ROOT_FILESYSTEM,
  SETTING_KEYS,
  TARGET_HOST,
  TIME_OF_DAY_PATTERN,
  type HostPackageAction,
  HOST_PACKAGE_MANAGER,
  NOTIFY_TEXT,
  PACKAGE_CHECK_CAUSE,
  type PackageCheckCause,
  PACKAGE_COVERAGE,
  PACKAGE_NOTICE_OPTIONS,
  PACKAGE_CHECK_EVERY_OPTIONS,
  PACKAGE_CHECK_SCHEDULE,
} from "../../shared/constants.js";
import { describeError } from "../../shared/errors.js";
import { log } from "../../shared/log.js";
import { packageCheckSchema, type JobResult, type PackageCheck } from "../../shared/protocol.js";
import { knownTimeZone, spanEndsAt, spanStartsAt, wallClock } from "../../shared/time-zones.js";
import type { Actor, AuditLog } from "../audit/audit-log.js";
import type { DatabaseHandle } from "../database/connection.js";
import { hostPackageChecks, jobs } from "../database/schema.js";
import { DomainError } from "../domain-error.js";
import type { HostRow } from "../hosts/hosts-service.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import { jobViews, packagesOf } from "../jobs/job-views.js";
import type { JobsService } from "../jobs/jobs-service.js";
import type { LiveEvents } from "../live/live-events.js";
import type { Notifier, PackageNotice } from "../notifications/notifier.js";
import type { SettingsStore } from "../settings/settings-store.js";
import { osUpdatesTaskKey } from "../tasks/detectors.js";
import type { TaskAuthor, TasksService } from "../tasks/tasks-service.js";
import { lifecycleOf } from "./lifecycle.js";
import type { PackageKinds } from "./package-kinds.js";
import { nextCheckAt } from "./package-check-schedule.js";
import { baselineOf, newSince, noticeKey, type NoticeBaseline, type NoticeEntry } from "./package-notices.js";
import { observe, withoutVerifying, type Observation, type Verifying } from "./package-observations.js";
import { bootKernelPackages, planFor, type PackagePlan } from "./package-rules.js";
import { markerReview, bootedAt, bootKeyOf, rebootNeedOf } from "./reboot-need.js";

export interface HostPackagesDependencies {
  databaseHandle: DatabaseHandle;
  auditLog: AuditLog;
  jobs: Pick<JobsService, "request">;
  tasks: Pick<TasksService, "openFor" | "comment">;
  inventory: Pick<InventoryService, "hosts" | "containers">;
  settings: SettingsStore;
  kinds: Pick<PackageKinds, "known" | "learn">;
  // When the host was last heard from, by its reports and its live stats together.
  lastSeenOf: (hostId: string) => number | null;
  live: Pick<LiveEvents, "publish">;
  notices: Pick<Notifier, "packageNotice" | "packageNoticeUnsent" | "withdrawPackageNotices">;
  clock?: () => number;
}

const AUTOHEAL: TaskAuthor = { kind: "agent", agent: AGENT_AUTOHEAL };
const OPEN_JOB_STATUSES = [JOB_STATUS.pending, JOB_STATUS.delivered];
// A check that ended with no answer at all: its host never took it, or never said how it went.
const ENDED_WITHOUT_ANSWER: ReadonlySet<string> = new Set([JOB_STATUS.failed, JOB_STATUS.expired]);
const SEVERE_PROBLEMS: ReadonlySet<string> = new Set([
  CONTAINER_PROBLEMS.restarting,
  CONTAINER_PROBLEMS.dead,
  CONTAINER_PROBLEMS.outOfMemory,
]);

export const hostUpdateSettingsSchema = z
  .object({
    securityInWindow: z.boolean(),
    windowStart: z.string().regex(TIME_OF_DAY_PATTERN),
    windowEnd: z.string().regex(TIME_OF_DAY_PATTERN),
    checkEvery: z.enum(PACKAGE_CHECK_EVERY_OPTIONS).default(HOST_UPDATE_DEFAULTS.checkEvery),
    notices: z.enum(PACKAGE_NOTICE_OPTIONS).default(HOST_UPDATE_DEFAULTS.notices),
  })
  .refine(({ windowStart, windowEnd }) => windowStart !== windowEnd, {
    message: HOST_UPDATE_WINDOW_SAME_TIMES,
    path: ["windowEnd"],
  });

export const minuteOfDay = (time: string) => {
  const [, hours = "0", minutes = "0"] = TIME_OF_DAY_PATTERN.exec(time) ?? [];
  return Number(hours) * MINUTES_PER_HOUR + Number(minutes);
};

/** Whether a clock in `timeZone` is inside the window now; a window may run past midnight. */
export function insideWindow(settings: HostUpdateSettingsView, timeZone: string, now: number): boolean {
  const { hour, minute } = wallClock(now, timeZone);
  const current = hour * MINUTES_PER_HOUR + minute;
  const start = minuteOfDay(settings.windowStart);
  const end = minuteOfDay(settings.windowEnd);
  return start <= end ? current >= start && current < end : current >= start || current < end;
}

// A window that opened yesterday evening can still be open after midnight.
export const YESTERDAY = -1;
const TODAY = 0;

/**
 * The host's window that opens on the local day `offset` days from today, and that day. Both ends are where the host's
 * clock reads them, the end on the next day for a window past midnight: a clock change inside it keeps its local times,
 * as the scheduler's check of the clock does.
 */
export function windowOnDay(offset: number, timeZone: string, window: HostUpdateSettingsView, now: number) {
  const today = wallClock(now, timeZone);
  const dayFromToday = (days: number) => {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day + days));
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
  };
  const readingAt = (minute: number) => ({
    hour: Math.floor(minute / MINUTES_PER_HOUR),
    minute: minute % MINUTES_PER_HOUR,
    second: 0,
  });
  const opening = minuteOfDay(window.windowStart);
  const closing = minuteOfDay(window.windowEnd);
  const day = dayFromToday(offset);
  const closingDay = closing > opening ? day : dayFromToday(offset + 1);
  return {
    day,
    opensAt: spanStartsAt({ ...day, ...readingAt(opening) }, timeZone),
    closesAt: spanEndsAt({ ...closingDay, ...readingAt(closing) }, timeZone),
  };
}

/**
 * When the window open now opened, by the host's clock: what was asked or checked before then was not tonight's,
 * however close. Null outside the window.
 */
export function windowOpenedAt(settings: HostUpdateSettingsView, timeZone: string, now: number): number | null {
  const open = [TODAY, YESTERDAY]
    .map((offset) => windowOnDay(offset, timeZone, settings, now))
    .find(({ opensAt, closesAt }) => opensAt <= now && now < closesAt);
  return open?.opensAt ?? null;
}

// Longer than any window, and than any clock change inside one.
const LONGEST_WINDOW_MILLISECONDS = MILLISECONDS_PER_DAY + 2 * MINUTES_PER_HOUR * MILLISECONDS_PER_MINUTE;

/**
 * Until when the host's clock goes on reading inside its window, from now: the latest moment something scheduled into
 * it may still start. Null outside the window. Counted by the clock's own readings, a minute at a time, so a clock
 * change inside the window ends it where the host's clock leaves it, not where the span of both its readings ends.
 */
export function windowClosesAt(settings: HostUpdateSettingsView, timeZone: string, now: number): number | null {
  if (!insideWindow(settings, timeZone, now)) return null;
  const limit = now + LONGEST_WINDOW_MILLISECONDS;
  let at = Math.floor(now / MILLISECONDS_PER_MINUTE) * MILLISECONDS_PER_MINUTE + MILLISECONDS_PER_MINUTE;
  while (at < limit && insideWindow(settings, timeZone, at)) at += MILLISECONDS_PER_MINUTE;
  return at;
}

/**
 * The first moment from `from` on, before `until`, at which the host's clock reads inside its window: `from` itself
 * when it does already. Null when it never does in that time, as between the two readings of a window a clock change
 * repeats once the second has closed, or through all of one the change skips.
 */
export function windowReadsOpenFrom(
  settings: HostUpdateSettingsView,
  timeZone: string,
  from: number,
  until: number,
): number | null {
  if (from >= until) return null;
  if (insideWindow(settings, timeZone, from)) return from;
  let at = Math.floor(from / MILLISECONDS_PER_MINUTE) * MILLISECONDS_PER_MINUTE + MILLISECONDS_PER_MINUTE;
  while (at < until && !insideWindow(settings, timeZone, at)) at += MILLISECONDS_PER_MINUTE;
  return at < until ? at : null;
}

// Libraries, and what the rules' own lists already sort, are never worth a question to Ollama.
const worthAsking = (name: string) =>
  !name.startsWith(LIBRARY_PACKAGE_PREFIX) &&
  !CONTAINER_RUNTIME_PACKAGES.has(name) &&
  !CORE_SYSTEM_PACKAGES.has(name) &&
  ![...DATA_PACKAGE_PREFIXES, ...KERNEL_PACKAGE_PREFIXES].some((prefix) => name.startsWith(prefix));

type LatestCheck = { checkedAt: number; check: PackageCheck };

// The notice queued last, and what the comparison moves on to once it has gone out.
interface PendingNotice {
  eventId: string;
  baseline: NoticeBaseline;
}

// Every package a check lists, offered or apart, as a notice compares it.
function noticeEntriesOf(check: PackageCheck, plan: PackagePlan): NoticeEntry[] {
  const architectures = new Map(
    [...check.upgradable, ...check.keptBack].map(({ name, architecture }) => [name, architecture ?? null]),
  );
  const entry = (offered: boolean) => (item: PackagePlan["packages"][number]) => ({
    name: item.name,
    architecture: architectures.get(item.name) ?? null,
    candidate: item.candidate,
    security: item.security,
    offered,
  });
  return [...plan.packages.map(entry(true)), ...plan.keptBack.map(entry(false))];
}

// What a batch's message says: its names, and of its security fixes those that install alone and those held back.
function noticeOf(news: readonly NoticeEntry[], plan: PackagePlan): PackageNotice {
  const alone = new Set([...plan.automatic, ...plan.unattended]);
  const security = news.filter((entry) => entry.security);
  return {
    names: news.map(({ name }) => name),
    security: security.length,
    installedAlone: security.filter(({ name, offered }) => offered && alone.has(name)).length,
    heldBack: security.filter(({ offered }) => !offered).length,
  };
}

// The evidence a row keeps; none where its check no longer reads as one.
function observationOf(row: typeof hostPackageChecks.$inferSelect): Observation | null {
  const parsed = packageCheckSchema.safeParse(JSON.parse(row.checkJson));
  if (!parsed.success) return null;
  return {
    checkedAt: row.checkedAt,
    check: parsed.data,
    sequence: row.sequence,
    attemptedAt: row.attemptedAt,
    attemptJobId: row.attemptJobId,
    attemptProblem: row.attemptProblem,
    coverage: row.coverage,
    revision: row.revision,
    verifying: row.verifyingJson === null ? null : (JSON.parse(row.verifyingJson) as Verifying),
    sourcesRefreshedAt: row.sourcesRefreshedAt,
  };
}

/**
 * A host's own packages: what its files and its checks say, who takes care of each package, and the
 * package jobs asked for. Every job is checked here first and again by the host's runner, whose .env
 * has the last word.
 */
export class HostPackagesService {
  private readonly clock: () => number;

  constructor(private readonly dependencies: HostPackagesDependencies) {
    this.clock = dependencies.clock ?? Date.now;
  }

  private get database() {
    return this.dependencies.databaseHandle.database;
  }

  // --- what a runner reported -------------------------------------------------------------------

  /** After a package job's result: keep a check, and check again after anything changed packages. */
  afterResult(host: HostRow, jobId: string, result: JobResult) {
    const job = this.database.select().from(jobs).where(eq(jobs.id, jobId)).get();
    if (job === undefined) {
      return;
    }
    if (result.packages !== undefined) {
      this.recordCheck(host.id, job, result.packages);
    } else if (result.succeeded && isChangingPackageAction(job.action)) {
      this.awaitVerification(host.id, job.action, packagesOf(job.packagesJson));
    }
    const autohealsNightly =
      job.action === JOB_ACTION.upgradePackages && job.requestedByAgent === AGENT_AUTOHEAL && job.taskId === null;
    const task = autohealsNightly ? this.dependencies.tasks.openFor(osUpdatesTaskKey(host.id)) : null;
    if (task !== null) {
      this.dependencies.tasks.comment(AUTOHEAL, task.id, HOST_PACKAGE_TASK_TEXT.nightly(result.outcome));
    }
    if (isChangingPackageAction(job.action) && this.openJob(host.id) === null) {
      this.checkUnlessMaintained(host.id, PACKAGE_CHECK_CAUSE.afterJob);
    }
  }

  /**
   * Asks for a check of the host's packages, unless a maintenance window holds the host: then it is left for the
   * minute's tick to ask once the window is over. A window delays Autoheal's own next step, and must never undo the
   * record of work that was done, which is what refusing here did to the result this follows.
   */
  private checkUnlessMaintained(hostId: string, cause: PackageCheckCause, rescan = false) {
    try {
      this.dependencies.jobs.request(AUTOHEAL, hostId, "", JOB_ACTION.checkPackages, null, { rescan, cause });
    } catch (error) {
      const maintained = error instanceof DomainError && error.code === API_ERRORS.maintenanceActive;
      if (!maintained) throw error;
    }
  }

  /**
   * What a finished change did waits for the check asked after it: until then its packages are out of the lists, so
   * nothing offers them again, and the evidence they came from is kept as it was, not edited to look checked.
   */
  private awaitVerification(hostId: string, action: string, upgraded: readonly string[]) {
    const kept = this.observation(hostId);
    if (kept === null) return;
    const before = kept.verifying ?? { packages: [], removed: false };
    const verifying: Verifying = {
      packages: [...new Set([...before.packages, ...upgraded])],
      removed: before.removed || action === JOB_ACTION.autoremovePackages,
    };
    this.database
      .update(hostPackageChecks)
      .set({ verifyingJson: JSON.stringify(verifying), revision: kept.revision + 1 })
      .where(eq(hostPackageChecks.hostId, hostId))
      .run();
    this.changed(hostId, kept.revision + 1);
  }

  // Told to the dashboards open only once kept: one told of a change that was undone would read the old one again.
  private changed(hostId: string, revision: number) {
    this.dependencies.databaseHandle.afterCommit(() =>
      this.dependencies.live.publish({ kind: LIVE_EVENT.packages, hostId, revision }),
    );
  }

  /**
   * A check's answer, kept only where it is newer than the evidence kept: a late answer stays with its job, as history.
   * One that brought no complete lists keeps the lists before it and their time; see `observe`.
   */
  private recordCheck(hostId: string, job: typeof jobs.$inferSelect, check: PackageCheck) {
    const next = observe(
      this.observation(hostId),
      { jobId: job.id, sequence: job.packageSequence, at: this.clock() },
      check,
    );
    if (next === null) {
      log(HOST_PACKAGE_OUTCOMES.checkOvertaken(job.id));
      return;
    }
    const values = {
      hostId,
      jobId: job.id,
      checkedAt: next.checkedAt,
      checkJson: JSON.stringify(next.check),
      sequence: next.sequence,
      attemptedAt: next.attemptedAt,
      attemptJobId: next.attemptJobId,
      attemptProblem: next.attemptProblem,
      coverage: next.coverage,
      revision: next.revision,
      verifyingJson: null,
      sourcesRefreshedAt: next.sourcesRefreshedAt,
    };
    this.database
      .insert(hostPackageChecks)
      .values(values)
      .onConflictDoUpdate({ target: hostPackageChecks.hostId, set: values })
      .run();
    this.changed(hostId, next.revision);
    const confirmed = next.coverage === PACKAGE_COVERAGE.complete && next.attemptProblem === null;
    if (confirmed && !check.needsRepair && check.auditUnknown !== true) this.notice(hostId, next);
    const names = [...check.upgradable, ...check.keptBack].map(({ name }) => name);
    void this.dependencies.kinds.learn(names.filter(worthAsking)).catch((error: unknown) => log(describeError(error)));
  }

  /**
   * What a confirmed check is news of, against the last confirmed packages told of: one message for a new batch, in
   * the mode a person chose. The comparison moves on only once the notice has gone out; until then news since is told
   * in its place, so changes over quiet hours are one message. A notice made obsolete by a confirmed check is called
   * off. A full queue leaves everything as it was, the evidence included, for the next confirmed check.
   */
  private notice(hostId: string, kept: Observation) {
    const host = this.hostView(hostId);
    const manager = host.health?.packages?.manager ?? HOST_PACKAGE_MANAGER.apt;
    const settings = this.settings();
    const plan = this.planOf(host, { checkedAt: kept.checkedAt, check: kept.check }, settings);
    const entries = noticeEntriesOf(kept.check, plan);
    const row = this.database.select().from(hostPackageChecks).where(eq(hostPackageChecks.hostId, hostId)).get()!;
    const pending = row.noticePendingJson === null ? null : (JSON.parse(row.noticePendingJson) as PendingNotice);
    const gone = pending !== null && !this.dependencies.notices.packageNoticeUnsent(pending.eventId);
    const baseline = gone ? pending.baseline : (JSON.parse(row.noticeBaselineJson ?? "null") as NoticeBaseline | null);
    const waiting = gone ? null : pending;
    const news = newSince(baseline, manager, entries, settings.notices ?? HOST_UPDATE_DEFAULTS.notices);
    const keep = (values: { baseline: NoticeBaseline; pending: PendingNotice | null }) =>
      this.database
        .update(hostPackageChecks)
        .set({
          noticeBaselineJson: JSON.stringify(values.baseline),
          noticePendingJson: values.pending === null ? null : JSON.stringify(values.pending),
        })
        .where(eq(hostPackageChecks.hostId, hostId))
        .run();
    if (news.length === 0) {
      if (waiting !== null) this.dependencies.notices.withdrawPackageNotices(hostId);
      keep({ baseline: baselineOf(manager, entries), pending: null });
      return;
    }
    const key = noticeKey(hostId, manager, news);
    let eventId: string | null;
    try {
      eventId = this.dependencies.notices.packageNotice(hostId, host.label, noticeOf(news, plan), key);
    } catch (error) {
      log(NOTIFY_TEXT.notQueued(describeError(error)));
      return;
    }
    if (eventId === null) return;
    if (waiting !== null && waiting.eventId !== eventId)
      this.dependencies.notices.withdrawPackageNotices(hostId, eventId);
    keep({ baseline: baseline!, pending: { eventId, baseline: baselineOf(manager, entries) } });
  }

  // The evidence kept, as stored: its lists whole, whatever a change awaits a check of.
  private observation(hostId: string): Observation | null {
    const row = this.database.select().from(hostPackageChecks).where(eq(hostPackageChecks.hostId, hostId)).get();
    return row === undefined ? null : observationOf(row);
  }

  /**
   * Every checked host's packages in counts, by the same rules as its page: the evidence of all of them read at once.
   * A host never checked has none, so nothing counts it as having no updates.
   */
  summaries(): HostPackageSummaryView[] {
    const hosts = new Map(this.dependencies.inventory.hosts().map((host) => [host.id, host]));
    const settings = this.settings();
    return this.database
      .select()
      .from(hostPackageChecks)
      .all()
      .flatMap((row) => {
        const host = hosts.get(row.hostId);
        const kept = observationOf(row);
        if (host === undefined || kept === null) return [];
        const latest = { checkedAt: kept.checkedAt, check: withoutVerifying(kept.check, kept.verifying) };
        const plan = this.planOf(host, latest, settings);
        const reboot = rebootNeedOf(host, plan);
        return [
          {
            hostId: host.id,
            revision: kept.revision,
            checkedAt: kept.checkedAt,
            coverage: kept.coverage,
            counts: countPackages(plan.packages, plan.keptBack),
            forPerson: plan.forPerson.length,
            rebootNeeded: reboot.asked && reboot.confirmed,
          },
        ];
      });
  }

  // --- reading ----------------------------------------------------------------------------------

  private hostView(hostId: string): HostView {
    const host = this.dependencies.inventory.hosts().find((candidate) => candidate.id === hostId);
    if (host === undefined) {
      throw new DomainError(API_ERRORS.hostNotFound);
    }
    return host;
  }

  // The evidence as a person may act on it: what a change awaits a check of is out of its lists.
  private latestCheck(hostId: string): LatestCheck | null {
    const kept = this.observation(hostId);
    return kept === null ? null : { checkedAt: kept.checkedAt, check: withoutVerifying(kept.check, kept.verifying) };
  }

  // dnf's word that a reboot is needed holds only until the host boots again.
  private planOf(host: HostView, latest: LatestCheck, settings: HostUpdateSettingsView): PackagePlan {
    const sinceBoot = latest.checkedAt >= bootedAt(host);
    const check = sinceBoot ? latest.check : { ...latest.check, rebootRequired: null };
    const names = [...check.upgradable, ...check.keptBack].map(({ name }) => name);
    const known = this.dependencies.kinds.known(names);
    const facts = host.health?.packages ?? null;
    const bootKernel = facts?.kernelWaiting ?? host.health?.kernel ?? null;
    return planFor(check, facts, settings.securityInWindow, (name) => known.get(name) === true, bootKernel);
  }

  /** Who takes care of what is pending on the host; null before its first check. */
  plan(host: HostView): PackagePlan | null {
    const latest = this.latestCheck(host.id);
    return latest === null ? null : this.planOf(host, latest, this.settings());
  }

  /** Whether the host needs a reboot now; null until its next usable reading says. */
  rebootNeeded(host: HostView): boolean | null {
    const { asked, confirmed } = rebootNeedOf(host, this.plan(host));
    return confirmed ? asked : null;
  }

  /**
   * Whether the reboot a reminder asks for would be taken now: the host says it needs one, and is there to do it. One
   * not heard from a moment ago may be down already, whoever rebooted it: the job would wait, and take it down again.
   */
  takesNeededReboot(host: HostView): boolean {
    const seenAt = this.dependencies.lastSeenOf(host.id);
    const isThere = seenAt !== null && this.clock() - seenAt < POWER.silentAfterMilliseconds;
    return isThere && this.rebootNeeded(host) === true;
  }

  private packageJobs(hostId: string): JobView[] {
    const condition = and(eq(jobs.hostId, hostId), inArray(jobs.action, HOST_PACKAGE_ACTIONS));
    return jobViews(this.dependencies.databaseHandle, condition, HOST_PACKAGE_RECENT_JOBS);
  }

  private openJob(hostId: string) {
    const condition = and(
      eq(jobs.hostId, hostId),
      inArray(jobs.action, HOST_PACKAGE_ACTIONS),
      inArray(jobs.status, OPEN_JOB_STATUSES),
    );
    return this.database.select().from(jobs).where(condition).get() ?? null;
  }

  view(hostId: string): HostPackagesView {
    const host = this.hostView(hostId);
    const latest = this.latestCheck(hostId);
    const kept = this.observation(hostId);
    const window = this.settings();
    const plan = latest === null ? null : this.planOf(host, latest, window);
    const recent = this.packageJobs(hostId);
    const facts = host.health?.packages ?? null;
    const reboot = rebootNeedOf(host, plan);
    return {
      hostId,
      facts,
      rebootRequired: reboot.asked,
      rebootReview: markerReview(host),
      rebootUnconfirmed: !reboot.confirmed,
      lifecycle: lifecycleOf(facts, this.clock()),
      checkedAt: latest?.checkedAt ?? null,
      refreshed: latest?.check.refreshed ?? null,
      refreshProblem: latest?.check.refreshProblem ?? null,
      auditUnknown:
        latest?.check.auditUnknown ||
        (facts?.manager === "apt" && !latest?.check.needsRepair && this.unsafe(hostId, JOB_ACTION.reboot)),
      affectedPackages: latest?.check.affectedPackages,
      needsRepair: latest?.check.needsRepair ?? false,
      packages: plan?.packages ?? [],
      keptBack: plan?.keptBack ?? [],
      removable: plan?.removable ?? [],
      automatic: plan?.automatic ?? [],
      unattended: plan?.unattended ?? [],
      forPerson: plan?.forPerson ?? [],
      running: recent.find(({ status }) => OPEN_JOB_STATUSES.some((open) => open === status)) ?? null,
      recent,
      window,
      revision: kept?.revision ?? 0,
      attemptedAt: kept?.attemptedAt ?? null,
      attemptProblem: kept?.attemptProblem ?? null,
      coverage: kept === null ? null : kept.coverage,
      verifying: kept?.verifying?.packages ?? [],
      holds: kept?.check.holds ?? [],
      sourcesRefreshedAt: kept === null ? null : (kept.sourcesRefreshedAt ?? kept.checkedAt),
      nextCheckAt: this.nextCheckAt(hostId, window),
    };
  }

  // --- asking for a package job --------------------------------------------------------------------

  reviewRequired(hostId: string) {
    return markerReview(this.hostView(hostId));
  }

  /** Refused here when the host's runner would refuse it anyway, so the person hears why at once. */
  unsafe(hostId: string, action: string) {
    if (
      action !== JOB_ACTION.reboot &&
      action !== JOB_ACTION.upgradePackages &&
      action !== JOB_ACTION.autoremovePackages
    )
      return false;
    const host = this.hostView(hostId);
    const facts = host.health?.packages;
    if (!facts || facts.manager === "dnf" || facts.unsupported || facts.setting === HOST_PACKAGES.off) return false;
    const latest = this.latestCheck(hostId);
    return (
      latest?.check.needsRepair ||
      latest?.check.auditUnknown ||
      (facts.manager === "apt" &&
        (!latest || (facts.databaseChangedAt ?? 0) > latest.checkedAt + (host.clockOffsetSeconds ?? 0) * 1000))
    );
  }

  request(
    author: TaskAuthor,
    hostId: string,
    action: HostPackageAction,
    packages: readonly string[],
    taskId: string | null = null,
  ): JobView {
    this.requireJob(hostId, action, packages, author.kind === "user");
    const named = action === JOB_ACTION.upgradePackages ? packages : [];
    return this.dependencies.jobs.request(author, hostId, "", action, taskId, { packages: named });
  }

  /**
   * The reboot a reminder asks for, by its button or a yes to its question: refused unless the host needs it now, so
   * one left on a page or answered late reboots nothing. A person's own reboot goes by `request`.
   */
  requestNeededReboot(author: TaskAuthor, hostId: string, taskId: string | null = null): JobView {
    if (this.openJob(hostId)?.status === "pending") throw new DomainError(API_ERRORS.hostPackagesBusy);
    const host = this.hostView(hostId);
    if (!this.takesNeededReboot(host)) {
      throw new DomainError(API_ERRORS.rebootNotConfirmed);
    }
    this.requireJob(hostId, JOB_ACTION.reboot, [], author.kind === "user");
    const details = { packages: [], neededOnBoot: bootKeyOf(host) };
    return this.dependencies.jobs.request(author, hostId, "", JOB_ACTION.reboot, taskId, details);
  }

  /**
   * A person's own reboot, asked for once told that the host's packages are half-installed or unverified: let through
   * here and as its host collects it, where the host still refuses while dpkg is busy. A reminder's, a plan's and
   * Autoheal's own reboots are never let through so.
   */
  requestRebootDespiteHalfInstalled(author: TaskAuthor, hostId: string): JobView {
    if (author.kind !== "user") throw new DomainError(API_ERRORS.packageUnsafe, this.halfInstalled(hostId));
    this.requireJob(hostId, JOB_ACTION.reboot, [], true, true);
    return this.dependencies.jobs.request(author, hostId, "", JOB_ACTION.reboot, null, {
      packages: [],
      despiteHalfInstalled: true,
    });
  }

  /** What a refusal over the host's packages tells: what is half-installed, and which of it is the next boot's kernel's. */
  halfInstalled(hostId: string): HalfInstalledView {
    const host = this.hostView(hostId);
    const latest = this.latestCheck(hostId);
    const affected = latest?.check.affectedPackages ?? [];
    const bootKernel = host.health?.packages?.kernelWaiting ?? host.health?.kernel ?? null;
    return {
      affectedPackages: affected,
      bootKernel,
      ofBootKernel: bootKernelPackages(affected, bootKernel),
      unverified: latest?.check.needsRepair !== true,
    };
  }

  /**
   * Why a reminder's reboot, asked on the boot given, is not handed to its host now; null while that same boot still
   * says it needs one. Asked as the host collects it, which can be minutes after it was queued: it may have been
   * rebooted by hand since, or the need gone. The waiting reboot itself is left out of the answer, or it would always
   * read as already under way.
   */
  neededRebootProblem(hostId: string, askedOnBoot: string): string | null {
    const host = this.hostView(hostId);
    if (bootKeyOf(host) !== askedOnBoot) return HOST_PACKAGE_OUTCOMES.rebootedSince;
    const { power: _waiting, ...asItReads } = host;
    const { asked, confirmed } = rebootNeedOf(asItReads, this.plan(host));
    if (!confirmed) return HOST_PACKAGE_OUTCOMES.rebootNeedUnknown;
    return asked ? null : HOST_PACKAGE_OUTCOMES.rebootNoLongerNeeded;
  }

  /** What `request` checks before Autoheal or Ollama upgrades these packages, without asking for it. */
  requireUpgrade(hostId: string, packages: readonly string[]) {
    this.requireJob(hostId, JOB_ACTION.upgradePackages, packages, false);
  }

  /** What `request` checks before a person's restart of the host, without asking for it. */
  requireRestart(hostId: string) {
    this.requireJob(hostId, JOB_ACTION.reboot, [], true);
  }

  // A person may change a host's packages wherever they are listed (check or apply); Autoheal and Ollama only where
  // the host allows them to on their own (apply).
  private requireJob(
    hostId: string,
    action: HostPackageAction,
    packages: readonly string[],
    byPerson: boolean,
    despiteHalfInstalled = false,
  ) {
    const facts = this.hostView(hostId).health?.packages ?? null;
    // A reboot or a shutdown needs the host's systemd, not a package manager, and any admin may ask for one.
    const powering = isPowerAction(action);
    const reachable =
      facts !== null &&
      (facts.unsupported === null || (powering && facts.unsupported === PACKAGES_UNSUPPORTED.noPackageManager));
    if (facts === null || !reachable) {
      throw new DomainError(API_ERRORS.hostPackagesUnsupported);
    }
    const listed = facts.setting !== HOST_PACKAGES.off;
    const changeAllowed = facts.setting === HOST_PACKAGES.apply || (byPerson && listed);
    const allowed = powering || (action === JOB_ACTION.checkPackages ? listed : changeAllowed);
    if (!allowed) {
      throw new DomainError(API_ERRORS.hostPackagesNotAllowed);
    }
    if (this.openJob(hostId) !== null) {
      throw new DomainError(API_ERRORS.hostPackagesBusy);
    }
    if (!despiteHalfInstalled && this.unsafe(hostId, action)) {
      throw new DomainError(API_ERRORS.packageUnsafe, {
        ...this.halfInstalled(hostId),
        rebootAnyway: byPerson && action === JOB_ACTION.reboot,
      });
    }
    if (action === JOB_ACTION.upgradePackages) {
      this.requireOffered(hostId, packages);
    }
  }

  // An upgrade names only what the last check offered, so it changes exactly what was shown.
  private requireOffered(hostId: string, packages: readonly string[]) {
    const offered = new Set(this.latestCheck(hostId)?.check.upgradable.map(({ name }) => name) ?? []);
    if (packages.length === 0 || packages.some((name) => !offered.has(name))) {
      throw new DomainError(API_ERRORS.packagesNotOffered);
    }
  }

  // --- the nightly window --------------------------------------------------------------------------

  settings(): HostUpdateSettingsView {
    return (
      this.dependencies.settings.read(SETTING_KEYS.hostUpdates, hostUpdateSettingsSchema) ?? {
        ...HOST_UPDATE_DEFAULTS,
      }
    );
  }

  saveSettings(actor: Actor, settings: HostUpdateSettingsView): HostUpdateSettingsView {
    this.dependencies.settings.write(SETTING_KEYS.hostUpdates, settings);
    this.dependencies.auditLog.recordUserAction(
      actor,
      AUDIT_ACTIONS.hostUpdatesSaved,
      { kind: TARGET_HOST, id: "" },
      {
        ...settings,
      },
    );
    return settings;
  }

  /**
   * Each minute: a host's first check as soon as its .env allows it, then in its window its nightly check
   * and the security fixes Autoheal may take. Each happens once per window, and never while another
   * package job is on its way.
   */
  tick() {
    const settings = this.settings();
    for (const host of this.dependencies.inventory.hosts()) {
      try {
        this.firstCheck(host);
        this.afterOwnChange(host);
        this.afterChange(host);
        // Tonight's check refreshes the sources and reads all a check of the lists would: it goes first.
        this.nightly(host, settings);
        this.afterListsChange(host);
        this.routine(host, settings);
      } catch (error) {
        log(describeError(error));
      }
    }
  }

  // Online, and its .env lets Autoheal at least check its packages.
  private checkable(host: HostView): boolean {
    const facts = host.health?.packages ?? null;
    const allowed = facts !== null && facts.unsupported === null && facts.setting !== HOST_PACKAGES.off;
    return allowed && host.state === HOST_STATE.online;
  }

  // Its page lists its updates at once rather than after the night; an hour apart while that check fails.
  private firstCheck(host: HostView) {
    const retryAfter = this.clock() - HOST_PACKAGE_FIRST_CHECK_RETRY_MILLISECONDS;
    const due =
      this.checkable(host) &&
      this.latestCheck(host.id) === null &&
      this.openJob(host.id) === null &&
      !this.askedByAutohealSince(host.id, JOB_ACTION.checkPackages, retryAfter);
    if (due) {
      this.dependencies.jobs.request(AUTOHEAL, host.id, "", JOB_ACTION.checkPackages, null, {
        cause: PACKAGE_CHECK_CAUSE.first,
      });
    }
  }

  // Packages changed on the host since Autoheal last asked for a check, by hand or by another tool: one check, once
  // its package database has been left alone a while, so the lists follow within minutes rather than at night.
  // ponytail: a long upgrade that pauses between its steps longer than that is checked half done; its last step
  // changes the database again, and the check after it has the last word.
  private afterChange(host: HostView) {
    const reported = host.health?.packages?.databaseChangedAt ?? null;
    if (reported === null || !this.checkable(host) || this.openJob(host.id) !== null) {
      return;
    }
    // The host's clock, put on this one's.
    const changedAt = reported - (host.clockOffsetSeconds ?? 0) * MILLISECONDS_PER_SECOND;
    const quiet = this.clock() - changedAt >= HOST_PACKAGE_QUIET_MILLISECONDS;
    // A manual check requested since the local change covers the same package database.
    if (quiet && !this.askedByAutohealSince(host.id, JOB_ACTION.checkPackages, changedAt, true)) {
      this.dependencies.jobs.request(AUTOHEAL, host.id, "", JOB_ACTION.checkPackages, null, {
        cause: PACKAGE_CHECK_CAUSE.afterChange,
      });
    }
  }

  // The check that follows a package job, where it could not be asked for as that job ended: a maintenance window held
  // the host then. Asked once, as soon as nothing holds it. A job that failed after its host took it counts as one
  // that went well does: it may have changed some packages before it stopped. One never taken changed nothing. A
  // check anyone asked for since is that read.
  private afterOwnChange(host: HostView) {
    if (!this.checkable(host) || this.openJob(host.id) !== null) {
      return;
    }
    const changed = this.database
      .select({ completedAt: jobs.completedAt })
      .from(jobs)
      .where(
        and(
          eq(jobs.hostId, host.id),
          inArray(jobs.action, CHANGING_PACKAGE_ACTIONS),
          inArray(jobs.status, [JOB_STATUS.succeeded, JOB_STATUS.failed]),
          isNotNull(jobs.deliveredAt),
        ),
      )
      .orderBy(desc(jobs.completedAt))
      .get();
    const changedAt = changed?.completedAt ?? null;
    if (changedAt === null) return;
    // Autoheal's own may be asked in the very moment the job ends; a person's from that moment could be from before.
    const checkedSince =
      this.askedByAutohealSince(host.id, JOB_ACTION.checkPackages, changedAt) ||
      this.askedByAutohealSince(host.id, JOB_ACTION.checkPackages, changedAt + 1, true);
    if (!checkedSince) this.checkUnlessMaintained(host.id, PACKAGE_CHECK_CAUSE.afterJob);
  }

  /**
   * apt's lists changed since the lists the last check read, by another updater: one check of them as they are, once
   * they have been left alone a while, so what that refresh brought shows within minutes. Autoheal's own refresh is
   * what its check read, so it never asks for another. A runner that cannot check the lists as they are is asked for
   * the check that refreshes them, which reads the same and more.
   */
  private afterListsChange(host: HostView) {
    const facts = host.health?.packages ?? null;
    const changed = facts?.listsChangedAt ?? null;
    const seen = this.observation(host.id)?.check.listsGeneration ?? null;
    if (changed === null || seen === null || changed <= seen) return;
    if (!this.checkable(host) || this.openJob(host.id) !== null) return;
    const changedAt = changed - (host.clockOffsetSeconds ?? 0) * MILLISECONDS_PER_SECOND;
    const quiet = this.clock() - changedAt >= HOST_PACKAGE_QUIET_MILLISECONDS;
    if (!quiet || this.askedByAutohealSince(host.id, JOB_ACTION.checkPackages, changedAt, true)) return;
    // A runner from before dnf named no manager: it only ever knew apt.
    const rescan = facts?.rescans === true && (facts.manager ?? HOST_PACKAGE_MANAGER.apt) === HOST_PACKAGE_MANAGER.apt;
    this.checkUnlessMaintained(host.id, PACKAGE_CHECK_CAUSE.listsChanged, rescan);
  }

  /**
   * The check every online host gets besides its night, at the interval chosen in Settings: what a new release brought
   * shows within it, though nothing on the host changed. A person's checks and those after a change are never held
   * back; these are, while as many are already under way across all hosts as may be at once.
   */
  private routine(host: HostView, settings: HostUpdateSettingsView) {
    if (!this.checkable(host) || this.openJob(host.id) !== null) return;
    const due = this.nextCheckAt(host.id, settings);
    if (due === null || this.clock() < due || this.routineUnderWay() >= PACKAGE_CHECK_SCHEDULE.routineAtOnce) return;
    this.checkUnlessMaintained(host.id, PACKAGE_CHECK_CAUSE.routine);
  }

  // When the host's next routine check is due, by what was asked of it and how the last ones went.
  private nextCheckAt(hostId: string, settings: HostUpdateSettingsView): number | null {
    const asked = this.database
      .select({ createdAt: jobs.createdAt, status: jobs.status, id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.hostId, hostId), eq(jobs.action, JOB_ACTION.checkPackages)))
      .orderBy(desc(jobs.createdAt))
      .limit(PACKAGE_CHECK_SCHEDULE.retryMinutes.length)
      .all();
    const attempt = this.observation(hostId);
    const broughtNothing = (job: (typeof asked)[number]) =>
      ENDED_WITHOUT_ANSWER.has(job.status) || (job.id === attempt?.attemptJobId && attempt.attemptProblem !== null);
    const failures = asked.findIndex((job) => !broughtNothing(job));
    return nextCheckAt({
      hostId,
      every: settings.checkEvery ?? HOST_UPDATE_DEFAULTS.checkEvery,
      lastAskedAt: asked[0]?.createdAt ?? null,
      failures: failures === -1 ? asked.length : failures,
    });
  }

  // Autoheal's own package checks under way across every host.
  private routineUnderWay(): number {
    return this.database
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.action, JOB_ACTION.checkPackages),
          eq(jobs.requestedByAgent, AGENT_AUTOHEAL),
          inArray(jobs.status, OPEN_JOB_STATUSES),
        ),
      )
      .all().length;
  }

  private nightly(host: HostView, settings: HostUpdateSettingsView) {
    const now = this.clock();
    const timeZone = knownTimeZone(host.health?.packages?.timeZone);
    // Tonight's window, known by when it opened: a check asked before then is not tonight's, however recent.
    const windowOpened = windowOpenedAt(settings, timeZone, now);
    // Where a clock change repeats an hour, the span from the window's first opening to its last close holds readings
    // outside it: nothing is asked for unless the host's clock reads inside the window now. The first opening still
    // names the night, so what was asked in one reading of the window is not asked again in the other.
    const closesAt = windowClosesAt(settings, timeZone, now);
    if (!this.checkable(host) || windowOpened === null || closesAt === null) {
      return;
    }
    if (this.openJob(host.id) !== null) {
      return;
    }
    // Only a check that refreshes the sources is tonight's: one of the lists as they were stands for none.
    if (!this.askedByAutohealSince(host.id, JOB_ACTION.checkPackages, windowOpened, false, true)) {
      this.dependencies.jobs.request(AUTOHEAL, host.id, "", JOB_ACTION.checkPackages, null, {
        cause: PACKAGE_CHECK_CAUSE.nightly,
      });
      return;
    }
    const latest = this.latestCheck(host.id);
    const kept = this.observation(host.id);
    // Tonight's check has not refreshed the sources yet: a check of the lists as they were never stands for it.
    const refreshedAt = kept?.sourcesRefreshedAt ?? kept?.checkedAt ?? null;
    if (latest === null || refreshedAt === null || refreshedAt < windowOpened) {
      return;
    }
    const plan = this.planOf(host, latest, settings);
    const due =
      plan.automatic.length > 0 &&
      !this.askedByAutohealSince(host.id, JOB_ACTION.upgradePackages, windowOpened) &&
      this.fitForUpdate(host, latest.check);
    if (due) {
      this.dependencies.jobs.request(AUTOHEAL, host.id, "", JOB_ACTION.upgradePackages, null, {
        packages: plan.automatic,
        startBy: closesAt,
      });
    }
  }

  private askedByAutohealSince(
    hostId: string,
    action: HostPackageAction,
    since: number,
    includeManual = false,
    refreshingOnly = false,
  ): boolean {
    const asked = this.database
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.hostId, hostId),
          eq(jobs.action, action),
          includeManual ? undefined : eq(jobs.requestedByAgent, AGENT_AUTOHEAL),
          refreshingOnly ? isNull(jobs.packageCheckMode) : undefined,
          gte(jobs.createdAt, since),
        ),
      )
      .orderBy(desc(jobs.createdAt))
      .get();
    return asked !== undefined;
  }

  // A host in trouble is left to a person: a container in a crash loop, too little disk, dpkg half-done.
  private fitForUpdate(host: HostView, check: PackageCheck): boolean {
    const freeOn = (path: string) => host.health?.disks.find((disk) => disk.path === path)?.availableBytes ?? null;
    const root = freeOn(ROOT_FILESYSTEM);
    const boot = freeOn(BOOT_FILESYSTEM);
    const troubled = this.dependencies.inventory
      .containers({ hostId: host.id })
      .some(({ problem }) => problem !== null && SEVERE_PROBLEMS.has(problem));
    return (
      check.refreshed &&
      !check.needsRepair &&
      !check.auditUnknown &&
      !troubled &&
      (root === null || root >= AUTOMATIC_UPDATE_MINIMUM_FREE_BYTES.root) &&
      (boot === null || boot >= AUTOMATIC_UPDATE_MINIMUM_FREE_BYTES.boot)
    );
  }
}
