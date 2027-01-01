import type { ContainerJob, RolloutMember, StackAction } from "../../shared/protocol.js";
import { backupJobSchema, type BackupJobDetails } from "../../shared/container-backups.js";
import { stackJobSchema, type StackJobDetails } from "../../shared/stacks.js";
import { newVolumeSchema, volumeRemovalSchema, type NewVolume, type VolumeRemoval } from "../../shared/volumes.js";
import {
  isLocked,
  networkRemovalSchema,
  newNetworkSchema,
  type NetworkRemoval,
  type NewNetwork,
} from "../../shared/networks.js";
import { rolloutJobSchema, type RolloutJob } from "../../shared/rollouts.js";
import type { OwnerCheck } from "../auth/owner-check.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { API_ERRORS, type JobView } from "../../shared/api.js";
import {
  HOST_PACKAGE_OUTCOMES,
  ACTOR_SYSTEM,
  AGENT_AUTOHEAL,
  AGENT_NAMES,
  AUDIT_ACTIONS,
  CLOSED_TASK_STATUSES,
  DIGEST_PATTERN,
  HANDS_OFF,
  HOST_KIND,
  HOST_PACKAGE_ACTIONS,
  HOST_PACKAGE_ANSWER_MILLISECONDS,
  HOST_STATUS_ACTIVE,
  IMAGE_TAG_PATTERN,
  isHostPackageAction,
  isPowerAction,
  POWER,
  POWER_ACTIONS,
  POWER_OUTCOMES,
  JOB_ACTION,
  JOB_ANSWER_MILLISECONDS,
  CONTAINER_BACKUP_ACTIONS,
  CONTAINER_BACKUP_ANSWER_MILLISECONDS,
  JOB_EXPIRED,
  JOB_HOST_REVOKED,
  JOB_EXPIRY_MILLISECONDS,
  JOB_LIST_LIMIT,
  JOB_NO_ANSWER,
  JOB_OUTCOMES,
  JOB_REBOOTED,
  JOB_STATUS,
  KEPT_ASIDE_ACTIONS,
  MILLISECONDS_PER_MINUTE,
  MILLISECONDS_PER_SECOND,
  OPEN_TASK_STATUSES,
  REPORT_LIMITS,
  SYSTEM_ACTOR_LABEL,
  TARGET_CONTAINER,
  TARGET_HOST,
  TASK_ACTIVITY,
  TASK_RESOURCE,
  TASK_STATUS,
  WHOLE_HOST_ACTIONS,
  UPDATE_POLICY,
  type JobAction,
  JOB_OUTPUT_EVENT_MILLISECONDS,
  LIVE_EVENT,
  type PackageCheckCause,
} from "../../shared/constants.js";
import type { Job, JobProgress, JobResult, UpdateProgress } from "../../shared/protocol.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { DatabaseHandle } from "../database/connection.js";
import { beforeReboot, checkRecovery, recoveryNotice } from "../power/service-recovery.js";
import { hosts, jobs } from "../database/schema.js";
import { DomainError } from "../domain-error.js";
import type { HostRow } from "../hosts/hosts-service.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import { awaitsItsBoot, bootedMeanwhile, bootedSince, cutShortByRestart, type HostBoot } from "../power/power-phase.js";
import type { LiveEvents } from "../live/live-events.js";
import type { TaskAuthor, TasksService } from "../tasks/tasks-service.js";
import { jobViews, packagesOf, requestedPackagesOf, type JobRow } from "./job-views.js";

const OPEN_JOBS = [JOB_STATUS.pending, JOB_STATUS.delivered];
const AUTOHEAL: TaskAuthor = { kind: "agent", agent: AGENT_AUTOHEAL };
// Actions whose success means the task's update is done.
const UPDATE_ACTIONS: ReadonlySet<JobAction> = new Set([JOB_ACTION.update, JOB_ACTION.changeTag]);
const storedImages = z.array(z.string().regex(DIGEST_PATTERN)).max(REPORT_LIMITS.unusedImages);
const jsonOfNetwork = (value: NewNetwork | NetworkRemoval | undefined) =>
  value === undefined ? null : JSON.stringify(value);
const imagesOf = (json: string | null): string[] =>
  json === null ? [] : (storedImages.safeParse(JSON.parse(json)).data ?? []);
const jsonOf = (names: readonly string[]) => (names.length === 0 ? null : JSON.stringify(names));
// What a backup or a restore covers. Its key is made anew for every request, so it tells no two requests apart.
const backupCovered = (backup: BackupJobDetails | undefined) =>
  backup === undefined ? null : { ...backup, key: null };
const storedBackupCovered = (json: string | null) =>
  json === null ? null : backupCovered(JSON.parse(json) as BackupJobDetails);
// What a job names besides its container: the packages an upgrade upgrades, the images a removal removes.
// What a job names besides its container, and whether an update is put back at once when it does not hold.
// The one mode a package check is stored with besides the usual: of the lists as they are, no refresh.
const RESCAN_MODE = "rescan";

interface JobDetails {
  rollout?: RolloutJob;
  expectedResourcesFingerprint?: string;
  packages?: readonly string[];
  images?: readonly string[];
  network?: NewNetwork;
  removal?: NetworkRemoval;
  volume?: NewVolume;
  volumeRemoval?: VolumeRemoval;
  stack?: StackJobDetails;
  backup?: BackupJobDetails;
  undoIfUnhealthy?: boolean;
  // The tag a change-tag job moves its container to.
  tag?: string;
  // The registry digest of the image a person said yes to: the update goes to that image or not at all.
  expectedDigest?: string;
  // The boot a reminder's reboot was asked on: handed out only while the host still needs one on that boot.
  neededOnBoot?: string;
  // The latest moment it may be handed to its host and started there: the close of the window it was scheduled in.
  startBy?: number;
  // A person's reboot, asked for though they were told the host's packages are half-installed.
  despiteHalfInstalled?: boolean;
  // A package check of the lists the host already has, without refreshing them.
  rescan?: boolean;
  // Why Autoheal asked a package check; none for a person's.
  cause?: PackageCheckCause;
}

// Whether a job on its way was reviewed, or is a rollout's, otherwise than a request for the same action is: such a
// request is refused, neither answered with that job nor sent beside it.
const reviewedOtherwise = (open: JobRow, details: JobDetails): boolean => {
  const reviewed = details.expectedResourcesFingerprint;
  if (reviewed !== undefined && open.expectedResourcesFingerprint !== reviewed) {
    return true;
  }
  const rolledOut = details.rollout !== undefined || open.rolloutJson !== null;
  return rolledOut && open.rolloutJson !== (details.rollout ? JSON.stringify(details.rollout) : null);
};

// Whether an update goes ahead though its data cannot be copied first: a person's own does; Autoheal's does not, nor
// does a rollout's.
const goesAheadUncopied = (action: JobAction, byPerson: boolean, rolledOut: boolean): boolean =>
  action === JOB_ACTION.update && byPerson && !rolledOut;
const goesAheadUncopiedOf = (job: JobRow): boolean =>
  goesAheadUncopied(job.action, job.requestedByUserId !== null, job.rolloutJson !== null);

const UNKNOWN_BOOT: HostBoot = { id: null, startedAt: null, saidAt: null };

/** The boot a host shows in the health it reported last, dated by the uptime it gave with it. */
export const bootOf = (host: HostRow): HostBoot => {
  if (host.healthJson === null) return UNKNOWN_BOOT;
  const health = JSON.parse(host.healthJson) as { bootId?: string | null; uptimeSeconds?: number };
  const id = health.bootId ?? null;
  const saidAt = host.healthAt;
  if (saidAt === null || health.uptimeSeconds === undefined) return { id, startedAt: null, saidAt };
  return { id, startedAt: saidAt - health.uptimeSeconds * MILLISECONDS_PER_SECOND, saidAt };
};

/**
 * Container actions asked for by a person or by Autoheal, delivered to the host's runner, which
 * re-checks them against its own rules. What each did is written into its task.
 */
export class JobsService {
  rolloutDispatchAllowed: (jobId: string) => boolean = () => false;
  // Why a waiting job may not be handed to its host now, asked as the host collects it: null when it may. For what
  // was queued on evidence that does not keep, as a reboot plan's step is. The job then fails, saying why.
  deliveryProblem: (
    jobId: string,
    hostId: string,
    action: string,
    neededOnBoot: string | null,
    despiteHalfInstalled: boolean,
  ) => string | null = () => null;
  private readonly finishedListeners: ((job: JobRow, succeeded: boolean) => void)[] = [];
  // Each update or recreate on its way: what its runner said of it last. Gone with the job's end, or a restart.
  private readonly progressOf = new Map<string, UpdateProgress>();
  // When each running job's output was last told to the dashboards.
  private readonly outputToldAt = new Map<string, number>();

  constructor(
    private readonly databaseHandle: DatabaseHandle,
    private readonly auditLog: AuditLog,
    private readonly tasks: TasksService,
    private readonly inventory: Pick<InventoryService, "containers" | "unusedImages" | "networks" | "volumes">,
    private readonly live: Pick<LiveEvents, "publish">,
    private readonly clock: () => number = Date.now,
    private readonly maintenanceHeld: (hostId: string, name: string, action: JobAction) => boolean = () => false,
    private readonly owner: Pick<OwnerCheck, "is" | "require">,
  ) {}

  resetProgress() {
    this.progressOf.clear();
  }

  private get database() {
    return this.databaseHandle.database;
  }

  /**
   * The same action already on its way is returned instead of sent twice (a double click): one about the same things,
   * to be done the same way.
   */
  request(
    author: TaskAuthor,
    hostId: string,
    containerName: string,
    action: JobAction,
    taskId: string | null,
    details: JobDetails = {},
  ): JobView {
    if (
      details.rollout &&
      (action !== JOB_ACTION.update ||
        author.kind !== "user" ||
        !this.owner.is(author.actor.userId) ||
        !details.expectedResourcesFingerprint)
    )
      throw new DomainError(API_ERRORS.resourceForbidden);
    if (author.kind === "user") this.owner.require(author.actor.userId);
    if ((author.kind === "agent" || details.rollout) && this.maintenanceHeld(hostId, containerName, action))
      throw new DomainError(API_ERRORS.maintenanceActive);
    // Once each, and sorted: the same images ticked in another order are the same removal.
    const images = [...new Set(details.images)].toSorted();
    this.requireActiveHost(hostId);
    // Sorted too: the same networks ticked in another order are the same removal.
    const removal =
      details.removal === undefined
        ? undefined
        : { ...details.removal, names: [...new Set(details.removal.names)].toSorted() };
    const networkJson = jsonOfNetwork(details.network ?? removal);
    this.requireActionable(hostId, containerName, action, images, author.kind === "user");
    // Without what it covers, its runner would have nothing to back up or put back: such a job never goes out.
    const backsUpOrRestores = action === JOB_ACTION.backupContainer || action === JOB_ACTION.restoreContainer;
    if (backsUpOrRestores && details.backup === undefined) throw new DomainError(API_ERRORS.invalidRequest);
    const targetTag =
      action === JOB_ACTION.changeTag ? this.requireTagChange(hostId, containerName, details.tag) : null;
    this.requireNetworkChange(hostId, action, details.network, removal);
    const volumeRemoval =
      details.volumeRemoval === undefined
        ? undefined
        : { ...details.volumeRemoval, names: [...new Set(details.volumeRemoval.names)].toSorted() };
    const volumeChange = details.volume ?? volumeRemoval;
    const volumeJson = volumeChange === undefined ? null : JSON.stringify(volumeChange);
    this.requireVolumeChange(hostId, action, details.volume, volumeRemoval);
    const stackJson = details.stack === undefined ? null : JSON.stringify(details.stack);
    this.requireStack(hostId, details.stack);
    if (taskId !== null) this.requireSameContainer(taskId, hostId, containerName);
    const imagesJson = jsonOf(images);
    const packagesJson = jsonOf(details.packages ?? []);
    const undoIfUnhealthy = details.undoIfUnhealthy ?? false;
    const expectedDigest = details.expectedDigest ?? null;
    const covered = backupCovered(details.backup);
    const packageCheckMode = action === JOB_ACTION.checkPackages && details.rescan === true ? RESCAN_MODE : null;
    // Every open job that acts on the same things, however it is to be done.
    const open = this.database
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.hostId, hostId),
          eq(jobs.containerName, containerName),
          eq(jobs.action, action),
          packagesJson === null ? isNull(jobs.packagesJson) : eq(jobs.packagesJson, packagesJson),
          imagesJson === null ? isNull(jobs.imagesJson) : eq(jobs.imagesJson, imagesJson),
          networkJson === null ? isNull(jobs.networkJson) : eq(jobs.networkJson, networkJson),
          volumeJson === null ? isNull(jobs.volumeJson) : eq(jobs.volumeJson, volumeJson),
          stackJson === null ? isNull(jobs.stackJson) : eq(jobs.stackJson, stackJson),
          targetTag === null ? isNull(jobs.targetTag) : eq(jobs.targetTag, targetTag),
          // A check that refreshes the sources and one that does not are two checks; only the same kind is joined.
          packageCheckMode === null ? isNull(jobs.packageCheckMode) : eq(jobs.packageCheckMode, packageCheckMode),
          inArray(jobs.status, OPEN_JOBS),
        ),
      )
      .all()
      .filter((job) => isDeepStrictEqual(storedBackupCovered(job.backupJson), covered));
    if (open.some((job) => reviewedOtherwise(job, details))) {
      throw new DomainError(API_ERRORS.topologyPreviewExpired);
    }
    const uncopied = goesAheadUncopied(action, author.kind === "user", details.rollout !== undefined);
    // The same action is also to be done the same way: put back or not when it does not hold, to the same image, and
    // ahead or not without a copy of its data, which tells a person's own update from Autoheal's. One asked for another
    // way is an action of its own: its runner does the two one at a time.
    const doneTheSameWay = (job: JobRow) =>
      job.undoIfUnhealthy === undoIfUnhealthy &&
      job.expectedDigest === expectedDigest &&
      goesAheadUncopiedOf(job) === uncopied;
    const waiting = open.find(doneTheSameWay);
    if (waiting !== undefined) {
      return this.view(waiting.id);
    }
    const now = this.clock();
    const packageSequence = action === JOB_ACTION.checkPackages ? this.nextPackageSequence(hostId) : null;
    const job = this.database
      .insert(jobs)
      .values({
        id: randomUUID(),
        hostId,
        taskId,
        packageSequence,
        packageCheckMode,
        packageCheckCause: action === JOB_ACTION.checkPackages ? (details.cause ?? null) : null,
        containerName,
        action,
        requestedByUserId: author.kind === "user" ? author.actor.userId : null,
        requestedByAgent: author.kind === "agent" ? author.agent : null,
        status: JOB_STATUS.pending,
        createdAt: now,
        expiresAt: now + JOB_EXPIRY_MILLISECONDS,
        packagesJson,
        imagesJson,
        networkJson,
        volumeJson,
        stackJson,
        backupJson: details.backup === undefined ? null : JSON.stringify(details.backup),
        undoIfUnhealthy,
        targetTag,
        expectedDigest,
        expectedResourcesFingerprint: details.expectedResourcesFingerprint ?? null,
        neededOnBoot: details.neededOnBoot ?? null,
        despiteHalfInstalled: details.despiteHalfInstalled === true,
        startBy: details.startBy ?? null,
        rolloutJson: details.rollout ? JSON.stringify(rolloutJobSchema.parse(details.rollout)) : null,
      })
      .returning()
      .get();
    this.audit(author, job);
    this.live.publish({ kind: LIVE_EVENT.job, hostId, jobId: job.id });
    if (taskId !== null) {
      this.tasks.addActivity(taskId, TASK_ACTIVITY.jobRequested, author, { action, jobId: job.id });
      this.startWork(taskId, author);
    }
    return this.view(job.id);
  }

  // The host's next package check number, taken as the check is asked for: one asked later is always newer. A job
  // already on its way that a request joins keeps the number it has.
  private nextPackageSequence(hostId: string): number {
    const reserved = this.database
      .update(hosts)
      .set({ packageSequence: sql`${hosts.packageSequence} + 1` })
      .where(eq(hosts.id, hostId))
      .returning({ sequence: hosts.packageSequence })
      .get();
    return reserved!.sequence;
  }

  /** This host's waiting actions, each delivered once; ones nobody collected in time expire. */
  take(host: HostRow): Job[] {
    this.expireStale();
    const now = this.clock();
    const pending = this.database
      .select()
      .from(jobs)
      .where(and(eq(jobs.hostId, host.id), eq(jobs.status, JOB_STATUS.pending)))
      .all();
    const available = pending.filter((job) => {
      const problem = this.deliveryProblem(job.id, host.id, job.action, job.neededOnBoot, job.despiteHalfInstalled);
      if (problem !== null) {
        this.failBeforeDelivery(job, now, problem);
        return false;
      }
      // Scheduled into a window that has closed since: asked in time, collected too late.
      if (job.startBy !== null && now >= job.startBy) {
        this.failBeforeDelivery(job, now, HOST_PACKAGE_OUTCOMES.windowClosed);
        return false;
      }
      if (
        job.rolloutJson !== null &&
        (!host.rollouts ||
          !this.rolloutDispatchAllowed(job.id) ||
          this.maintenanceHeld(host.id, job.containerName, job.action))
      )
        return false;
      if (job.expectedResourcesFingerprint !== null && !host.operationPreviews) {
        this.failBeforeDelivery(job, now, JOB_OUTCOMES.reviewedScopeUnsupported);
        return false;
      }
      if (job.requestedByAgent !== null) return !this.maintenanceHeld(host.id, job.containerName, job.action);
      try {
        if (!job.requestedByUserId) throw new DomainError(API_ERRORS.resourceForbidden);
        this.owner.require(job.requestedByUserId);
        return true;
      } catch {
        this.failBeforeDelivery(job, now, JOB_OUTCOMES.permissionRevoked, JOB_OUTCOMES.permissionRevokedBeforeDelivery);
        return false;
      }
    });
    if (available.length === 0) {
      return [];
    }
    const views = new Map(
      jobViews(
        this.databaseHandle,
        inArray(
          jobs.id,
          available.map(({ id }) => id),
        ),
        available.length + 1,
      ).map((view) => [view.id, view]),
    );
    // Every message first: one this version cannot read fails alone and is never counted as delivered.
    const readable = available.flatMap((job) => {
      try {
        return [{ job, message: this.messageOf(job, views.get(job.id)?.requestedBy) }];
      } catch {
        this.failBeforeDelivery(job, now, JOB_OUTCOMES.unreadable);
        return [];
      }
    });
    const bootId = bootOf(host).id;
    this.database.transaction(() => {
      for (const { job } of readable) {
        const deliveredBootId = isPowerAction(job.action) ? bootId : null;
        this.database
          .update(jobs)
          .set({
            status: JOB_STATUS.delivered,
            deliveredAt: now,
            deliveredBootId,
            rebootServices: job.action === JOB_ACTION.reboot ? beforeReboot(host) : null,
          })
          .where(eq(jobs.id, job.id))
          .run();
      }
    });
    for (const { job } of readable) this.live.publish({ kind: LIVE_EVENT.job, hostId: host.id, jobId: job.id });
    return readable.map(({ message }) => message);
  }

  // What the runner is sent for one job, from its row; throws when the row's details do not read.
  private messageOf(job: JobRow, requestedBy: string | undefined): Job {
    const delivered = {
      id: job.id,
      ...(job.expectedResourcesFingerprint ? { expectedResourcesFingerprint: job.expectedResourcesFingerprint } : {}),
      containerName: job.containerName,
      ...(job.requestedByAgent !== null || job.rolloutJson !== null ? { automatic: true } : {}),
      ...(job.rolloutJson ? { rollout: rolloutJobSchema.parse(JSON.parse(job.rolloutJson)) } : {}),
      requestedBy: requestedBy ?? AGENT_NAMES[AGENT_AUTOHEAL],
      expiresAt: job.expiresAt,
    };
    if (isHostPackageAction(job.action)) {
      const startBy = job.startBy === null ? {} : { startBy: job.startBy };
      const despite = job.despiteHalfInstalled ? { despiteHalfInstalled: true as const } : {};
      const rescan = job.packageCheckMode === RESCAN_MODE ? { rescan: true as const } : {};
      return {
        ...delivered,
        ...startBy,
        ...despite,
        ...rescan,
        action: job.action,
        packages: requestedPackagesOf(job.packagesJson),
      };
    }
    if (job.action === JOB_ACTION.removeImages) {
      return { ...delivered, action: job.action, images: imagesOf(job.imagesJson) };
    }
    if (job.backupJson !== null) {
      return {
        ...delivered,
        action: job.action as typeof JOB_ACTION.backupContainer,
        backup: backupJobSchema.parse(JSON.parse(job.backupJson)),
      };
    }
    if (job.stackJson !== null) {
      return {
        ...delivered,
        action: job.action as StackAction,
        stack: stackJobSchema.parse(JSON.parse(job.stackJson)),
      };
    }
    if (job.action === JOB_ACTION.changeTag && job.targetTag !== null) {
      return { ...delivered, action: job.action, tag: job.targetTag };
    }
    if (job.action === JOB_ACTION.createVolume) {
      return {
        ...delivered,
        action: job.action,
        volume: newVolumeSchema.parse(JSON.parse(job.volumeJson ?? "null")),
      };
    }
    if (job.action === JOB_ACTION.removeVolumes) {
      return {
        ...delivered,
        action: job.action,
        removal: volumeRemovalSchema.parse(JSON.parse(job.volumeJson ?? "null")),
      };
    }
    if (job.action === JOB_ACTION.createNetwork) {
      return {
        ...delivered,
        action: job.action,
        network: newNetworkSchema.parse(JSON.parse(job.networkJson ?? "null")),
      };
    }
    if (job.action === JOB_ACTION.removeNetworks) {
      return {
        ...delivered,
        action: job.action,
        removal: networkRemovalSchema.parse(JSON.parse(job.networkJson ?? "null")),
      };
    }
    return {
      ...delivered,
      action: job.action as ContainerJob["action"],
      ...(job.undoIfUnhealthy ? { undoIfUnhealthy: true } : {}),
      ...(job.expectedDigest === null ? {} : { expectedDigest: job.expectedDigest }),
      ...(goesAheadUncopiedOf(job) ? { allowWithoutCheckpoint: true } : {}),
    };
  }

  /**
   * A job nobody has collected, taken back by what asked for it, with why. False where its host already has it, or it
   * has ended: that one is followed to its end instead.
   */
  withdraw(jobId: string, outcome: string): boolean {
    const job = this.database.select().from(jobs).where(eq(jobs.id, jobId)).get();
    if (job?.status !== JOB_STATUS.pending) return false;
    this.failBeforeDelivery(job, this.clock(), outcome);
    return true;
  }

  private failBeforeDelivery(job: JobRow, now: number, outcome: string, workOutcome: string = outcome) {
    this.database
      .update(jobs)
      .set({ status: JOB_STATUS.failed, completedAt: now, outcome })
      .where(eq(jobs.id, job.id))
      .run();
    if (job.taskId !== null) this.finishWork(job, false, workOutcome);
    this.announce(job, false);
  }

  /** A rollout's canary, asked again once its runner holds the operation lock: still its owner's, and still let go. */
  authorizeRollout(host: HostRow, jobId: string, members: readonly RolloutMember[]): boolean {
    const job = this.database.select().from(jobs).where(eq(jobs.id, jobId)).get();
    if (!job?.requestedByUserId) return false;
    const live =
      job.hostId === host.id &&
      job.status === JOB_STATUS.delivered &&
      this.clock() < job.expiresAt &&
      members.some((member) => member.name === job.containerName);
    return (
      live &&
      host.rollouts &&
      this.owner.is(job.requestedByUserId) &&
      this.rolloutDispatchAllowed(job.id) &&
      !members.some((member) => this.maintenanceHeld(host.id, member.name, job.action))
    );
  }

  complete(host: HostRow, jobId: string, reported: JobResult) {
    const job = this.database.select().from(jobs).where(eq(jobs.id, jobId)).get();
    const awaitingLateResult =
      job?.deliveredAt != null && job.status === JOB_STATUS.failed && job.outcome === JOB_NO_ANSWER;
    if (job === undefined || job.hostId !== host.id || (job.status !== JOB_STATUS.delivered && !awaitingLateResult)) {
      throw new DomainError(API_ERRORS.jobNotFound);
    }
    const boot = bootOf(host);
    // A host that came back from a new boot did what its reboot or shutdown asked, whatever its runner could say:
    // one that restarted with it may only know that it was interrupted.
    const back = this.cameBack(job, boot);
    // A successful systemctl request is an acknowledgement, not evidence of a boot.
    if (job.action === JOB_ACTION.reboot && reported.succeeded && !back && job.deliveredBootId) return;
    if (back && this.waitingForServices(job, host)) return;
    const result = back ? this.poweredOff(job) : reported;
    const finished = this.settle(job, result, awaitingLateResult);
    // What became of it is its host's to say, at its next report: nobody is told of an end before that (`noteBoot`).
    if (this.awaitsItsHost(finished, boot)) {
      this.showEnd(finished);
      return;
    }
    this.announce(finished, result.succeeded);
  }

  // A job's end, written into it and into its task. Whoever listens for one is told by the one that settles it.
  private settle(job: JobRow, result: JobResult, settledBefore: boolean): JobRow {
    // Its listeners hear of it as it now is, with the runner's outcome.
    const finished = this.database
      .update(jobs)
      .set({
        status: result.succeeded ? JOB_STATUS.succeeded : JOB_STATUS.failed,
        completedAt: this.clock(),
        outcome: result.outcome,
        output: result.output,
        recoveryBackupId: job.action === JOB_ACTION.restoreContainer ? (result.recoveryBackupId ?? null) : null,
        tagEnding: job.action === JOB_ACTION.changeTag ? (result.tagEnding ?? null) : null,
      })
      .where(eq(jobs.id, job.id))
      .returning()
      .get()!;
    if (job.taskId !== null) {
      this.recordEnd(finished, result.succeeded, result.outcome);
    }
    // Settled before, as given up on or as cut short, its work on the task ended then: the task was handed back and
    // let go, and may be someone's work again since. What is known after all changes it only by what it shows done.
    if (job.taskId !== null && !settledBefore) {
      this.endWork(job, result.succeeded);
    }
    return finished;
  }

  /**
   * Told of each job's end: done, failed, never answered, or never collected in time. Of a reboot or a shutdown its
   * runner could only call cut short, once its host has reported: as done or as failed, by the boot it is on.
   */
  onFinished(listener: (job: JobRow, succeeded: boolean) => void) {
    this.finishedListeners.push(listener);
  }

  /** A running job's live output (a package job's), or its progress (an update's), kept in memory and passed on. */
  progress(host: HostRow, jobId: string, progress: JobProgress) {
    const running = and(eq(jobs.id, jobId), eq(jobs.hostId, host.id), eq(jobs.status, JOB_STATUS.delivered));
    if (this.database.select({ id: jobs.id }).from(jobs).where(running).get() === undefined) {
      throw new DomainError(API_ERRORS.jobNotFound);
    }
    if (progress.output !== undefined) {
      this.database.update(jobs).set({ output: progress.output }).where(eq(jobs.id, jobId)).run();
      this.tellOutput(host.id, jobId);
    }
    if (progress.update !== undefined) {
      this.progressOf.set(jobId, progress.update);
      this.live.publish({ kind: LIVE_EVENT.progress, hostId: host.id, jobId, progress: progress.update });
    }
  }

  // A package job's output reaches the pages that show it as it runs, at most once a second however often it grows.
  private tellOutput(hostId: string, jobId: string) {
    const now = this.clock();
    if (now - (this.outputToldAt.get(jobId) ?? 0) < JOB_OUTPUT_EVENT_MILLISECONDS) return;
    this.outputToldAt.set(jobId, now);
    this.live.publish({ kind: LIVE_EVENT.job, hostId, jobId, output: true });
  }

  /**
   * A reboot's runner may go down before its answer gets out: the host coming back from a new boot
   * is the answer, then. It still is where that runner, up again first, could only say a restart cut the job short:
   * the host's first report since says what became of the job, and only then is anyone told of its end. Called once
   * a report is recorded, with the host as it was before it.
   */
  private waitingForServices(job: JobRow, host: HostRow) {
    if (!job.rebootServices) return false;
    const snapshot = checkRecovery(job.rebootServices, host, this.clock());
    const raw = JSON.stringify(snapshot);
    if (raw !== job.rebootServices) {
      this.database.update(jobs).set({ rebootServices: raw }).where(eq(jobs.id, job.id)).run();
      job.rebootServices = raw;
    }
    return recoveryNotice(raw, this.clock())?.overdue === false;
  }

  noteBoot(asItWas: HostRow) {
    const host = this.database.select().from(hosts).where(eq(hosts.id, asItWas.id)).get();
    if (host === undefined) {
      return;
    }
    const boot = bootOf(host);
    const powerJobs = this.database
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.hostId, host.id),
          inArray(jobs.action, [...POWER_ACTIONS]),
          inArray(jobs.status, [JOB_STATUS.delivered, JOB_STATUS.failed]),
        ),
      )
      .all();
    for (const job of powerJobs) {
      if (
        job.status === JOB_STATUS.failed &&
        job.rebootServices &&
        recoveryNotice(job.rebootServices, this.clock()) &&
        this.cameBack(job, boot)
      )
        this.waitingForServices(job, host);
    }
    const poweredOff = powerJobs.filter((job) => job.status === JOB_STATUS.delivered && this.cameBack(job, boot));
    for (const job of poweredOff) {
      this.complete(host, job.id, this.poweredOff(job));
    }
    const before = bootOf(asItWas);
    // This report is the host's first word on its boot since its runner called the job cut short.
    const decidedNow = (job: JobRow) => awaitsItsBoot(job, before) && !awaitsItsBoot(job, boot);
    // Another boot, begun since the job was handed over: the restart was the host's own, and the job did what it
    // asked after all. So it did where that first report was never noted here, by a boot begun before its runner's
    // word.
    const shownDone = (job: JobRow) => decidedNow(job) && this.cameBack(job, boot);
    const knownDone = (job: JobRow) => cutShortByRestart(job) && bootedMeanwhile(job, boot);
    const doneAfterAll = powerJobs.filter(
      (job) =>
        (shownDone(job) ||
          knownDone(job) ||
          (cutShortByRestart(job) &&
            this.cameBack(job, boot) &&
            job.rebootServices &&
            JSON.parse(job.rebootServices).checkedAt)) &&
        !this.waitingForServices(job, host),
    );
    for (const job of doneAfterAll) {
      const done = this.poweredOff(job);
      this.announce(this.settle(job, done, true), done.succeeded);
    }
    // The boot it had: only its runner restarted. The job's end stands as its runner worded it, and is told now.
    const failedAfterAll = powerJobs.filter((job) => decidedNow(job) && !this.cameBack(job, boot));
    for (const job of failedAfterAll) {
      this.announce(job, false);
    }
  }

  /**
   * A shutdown is done once its host has gone quiet: no runner is left on it to say so, and nothing else will until
   * someone powers it on.
   */
  finishShutdowns(lastSeenOf: (hostId: string) => number | null) {
    const now = this.clock();
    const quietSince = now - POWER.silentAfterMilliseconds;
    const delivered = this.database
      .select()
      .from(jobs)
      .where(
        and(
          eq(jobs.action, JOB_ACTION.shutdown),
          eq(jobs.status, JOB_STATUS.delivered),
          lte(jobs.deliveredAt, quietSince),
        ),
      )
      .all()
      .filter((job) => (lastSeenOf(job.hostId) ?? 0) <= quietSince);
    for (const job of delivered) {
      const host = this.database.select().from(hosts).where(eq(hosts.id, job.hostId)).get();
      if (host !== undefined)
        this.complete(host, job.id, { succeeded: true, outcome: POWER_OUTCOMES.shutDown, output: null });
    }
  }

  // The host shows a boot begun since its reboot or shutdown was delivered.
  private cameBack(job: JobRow, boot: HostBoot): boolean {
    return isPowerAction(job.action as JobAction) && bootedSince(job, boot);
  }

  // A reboot or a shutdown cut short by a restart, whose host has yet to say which boot it is on.
  private awaitsItsHost(job: JobRow, boot: HostBoot): boolean {
    return isPowerAction(job.action as JobAction) && awaitsItsBoot(job, boot);
  }

  private poweredOff(job: JobRow): JobResult {
    if (job.action === JOB_ACTION.shutdown) {
      return { succeeded: true, outcome: POWER_OUTCOMES.shutDown, output: null };
    }
    const notice = recoveryNotice(job.rebootServices, this.clock());
    if (notice) return { succeeded: false, outcome: notice.message, output: null };
    const minutes = Math.round((this.clock() - (job.deliveredAt ?? this.clock())) / MILLISECONDS_PER_MINUTE);
    return { succeeded: true, outcome: JOB_REBOOTED(minutes), output: null };
  }

  list(hostId: string, containerName: string | undefined): JobView[] {
    // A host whose runner is gone collects nothing: what it would have expired must not read as still at work.
    this.expireStale();
    const forContainer = containerName === undefined ? undefined : eq(jobs.containerName, containerName);
    return jobViews(this.databaseHandle, and(eq(jobs.hostId, hostId), forContainer), JOB_LIST_LIMIT).map((view) =>
      this.withProgress(view),
    );
  }

  /** These jobs of a host, whatever their age: what a bulk action asked for, followed past the latest the list shows. */
  byIds(hostId: string, ids: readonly string[]): JobView[] {
    this.expireStale();
    const these = and(eq(jobs.hostId, hostId), inArray(jobs.id, [...ids]));
    return jobViews(this.databaseHandle, these, ids.length).map((view) => this.withProgress(view));
  }

  view(jobId: string): JobView {
    const [view] = jobViews(this.databaseHandle, eq(jobs.id, jobId), 1);
    if (view === undefined) {
      throw new DomainError(API_ERRORS.jobNotFound);
    }
    return this.withProgress(view);
  }

  private withProgress(view: JobView): JobView {
    return { ...view, progress: this.progressOf.get(view.id) ?? null };
  }

  // An action on the task's subject means someone (or Autoheal) is working on it now.
  private startWork(taskId: string, author: TaskAuthor) {
    const task = this.tasks.find(taskId);
    const idle = OPEN_TASK_STATUSES.includes(task.status) && task.status !== TASK_STATUS.inProgress;
    if (!idle) {
      return;
    }
    if (author.kind === "user") {
      this.tasks.change(author.actor, taskId, { status: TASK_STATUS.inProgress });
      return;
    }
    this.tasks.setByAutoheal(taskId, { status: TASK_STATUS.inProgress });
  }

  private finishWork(job: JobRow, succeeded: boolean, outcome: string) {
    this.recordEnd(job, succeeded, outcome);
    this.endWork(job, succeeded);
  }

  // What a job's end shows, written into its task: an update that went through leaves the task done.
  private recordEnd(job: JobRow, succeeded: boolean, outcome: string) {
    const taskId = job.taskId!;
    this.tasks.addActivity(taskId, TASK_ACTIVITY.jobFinished, AUTOHEAL, {
      action: job.action,
      succeeded,
      outcome,
      jobId: job.id,
      // A change of tag: the version asked for and how it ended, so its line says which kind of end it was.
      ...(job.action === JOB_ACTION.changeTag ? { tag: job.targetTag, ending: job.tagEnding } : {}),
    });
    if (UPDATE_ACTIONS.has(job.action) && succeeded) {
      this.tasks.setByAutoheal(taskId, { status: TASK_STATUS.done });
    }
  }

  // The work a job did on its task is over: the task goes back to whom it now waits for, and is let go.
  private endWork(job: JobRow, succeeded: boolean) {
    const taskId = job.taskId!;
    const task = this.tasks.find(taskId);
    const heldByAutoheal = task.assigneeAgent !== null;
    // Closed since, by another job's end or by a person: nothing of it is left to hand back.
    const closed = CLOSED_TASK_STATUSES.includes(task.status);
    // Autoheal could not finish it, or installed a host's packages: the task goes to a person, with the reason in
    // its activity. What packages are left is the next check's to say; with none, the task closes by itself.
    const handBack = !succeeded || isHostPackageAction(job.action);
    if (handBack && heldByAutoheal && !closed) {
      this.tasks.setByAutoheal(taskId, { status: TASK_STATUS.todo, assignee: this.tasks.owner() });
    }
    // A person's job that failed ends the work it began: the task waits for them again, and closes by itself once
    // its problem is gone.
    if (!succeeded && !heldByAutoheal && task.status === TASK_STATUS.inProgress) {
      this.tasks.setByAutoheal(taskId, { status: TASK_STATUS.todo });
    }
    this.tasks.release(taskId);
  }

  // A job about the host itself names no container: the audit entry is about the host.
  private audit(author: TaskAuthor, job: JobRow) {
    const aboutHost = job.containerName === "";
    const target = aboutHost
      ? { kind: TARGET_HOST, id: job.hostId }
      : { kind: TARGET_CONTAINER, id: `${job.hostId}/${job.containerName}` };
    const action = aboutHost ? AUDIT_ACTIONS.hostActionRequested : AUDIT_ACTIONS.containerActionRequested;
    const details = {
      action: job.action,
      taskId: job.taskId,
      packages: packagesOf(job.packagesJson),
      images: imagesOf(job.imagesJson),
    };
    if (author.kind === "user") {
      this.auditLog.recordUserAction(author.actor, action, target, details);
      return;
    }
    this.auditLog.record({
      actorKind: ACTOR_SYSTEM,
      actorLabel: SYSTEM_ACTOR_LABEL,
      action,
      targetKind: target.kind,
      targetId: target.id,
      details,
    });
  }

  // A task about one container can't be worked by acting on another.
  private requireSameContainer(taskId: string, hostId: string, containerName: string) {
    const task = this.tasks.find(taskId);
    const aboutContainer = task.resourceKind === TASK_RESOURCE.container;
    if (aboutContainer && (task.hostId !== hostId || task.resourceId !== containerName)) {
      throw new DomainError(API_ERRORS.invalidTarget);
    }
  }

  private reportsNoDocker(hostId: string): boolean {
    return (
      this.database.select({ docker: hosts.docker }).from(hosts).where(eq(hosts.id, hostId)).get()?.docker === false
    );
  }

  private requireActiveHost(hostId: string) {
    const host = this.database.select({ status: hosts.status }).from(hosts).where(eq(hosts.id, hostId)).get();
    if (host === undefined) {
      throw new DomainError(API_ERRORS.hostNotFound);
    }
    if (host.status !== HOST_STATUS_ACTIVE) {
      throw new DomainError(API_ERRORS.hostRevoked);
    }
  }

  // A container action needs the container to exist; an update, a container that allows one; a removal, images
  // the host's runner reported unused.
  // Only a sidecar runner has a container of its own to replace: the control plane's own machine updates with the
  // control plane, and a host reached over SSH runs the control plane's code already.
  private requireSidecar(hostId: string) {
    const kind = this.database.select({ kind: hosts.kind }).from(hosts).where(eq(hosts.id, hostId)).get()?.kind;
    if (kind !== HOST_KIND.runner) throw new DomainError(API_ERRORS.runnerUpdateNotHere);
  }

  private requireActionable(
    hostId: string,
    containerName: string,
    action: JobAction,
    images: readonly string[],
    byPerson: boolean,
  ) {
    if (action === JOB_ACTION.updateRunner) {
      this.requireSidecar(hostId);
      return;
    }
    // A host that reports no Docker has only its own packages to act on, until Docker is there.
    if (!isHostPackageAction(action) && this.reportsNoDocker(hostId)) {
      throw new DomainError(API_ERRORS.hostHasNoDocker);
    }
    if (action === JOB_ACTION.removeImages) {
      this.requireUnused(hostId, images);
      return;
    }
    if (WHOLE_HOST_ACTIONS.has(action) || isHostPackageAction(action)) {
      return;
    }
    const container = this.inventory.containers({ hostId }).find((candidate) => candidate.name === containerName);
    if (container === undefined) {
      throw new DomainError(API_ERRORS.containerNotFound);
    }
    // The runner would refuse it: say so now instead of sending it. The old container an update kept aside is a
    // person's to start, stop or remove, though Autoheal keeps its own hands off it.
    const keptAsideForPerson = byPerson && container.handsOff === HANDS_OFF.parked && KEPT_ASIDE_ACTIONS.has(action);
    if (action !== JOB_ACTION.logs && container.handsOff !== null && !keptAsideForPerson) {
      throw new DomainError(API_ERRORS.handsOff);
    }
    if (action === JOB_ACTION.update && container.update.policy === UPDATE_POLICY.off) {
      throw new DomainError(API_ERRORS.jobUnavailable);
    }
  }

  /**
   * A tag change goes only to a runner that can make one, for a container started by Compose, to a tag of the image it
   * runs: what is moved to is the tag as asked.
   */
  private requireTagChange(hostId: string, containerName: string, tag: string | undefined): string {
    const host = this.database.select({ tagChanges: hosts.tagChanges }).from(hosts).where(eq(hosts.id, hostId)).get();
    if (host?.tagChanges !== true) throw new DomainError(API_ERRORS.runnerCannotChangeTags);
    const container = this.inventory.containers({ hostId }).find((candidate) => candidate.name === containerName);
    if (container?.composeProject == null) throw new DomainError(API_ERRORS.notFromCompose);
    if (tag === undefined || !IMAGE_TAG_PATTERN.test(tag)) throw new DomainError(API_ERRORS.jobUnavailable);
    return tag;
  }

  // Only what the host's runner reported: one from before networks were reported is never sent these.
  private requireNetworkChange(hostId: string, action: JobAction, network?: NewNetwork, removal?: NetworkRemoval) {
    if (action !== JOB_ACTION.createNetwork && action !== JOB_ACTION.removeNetworks) return;
    const reported = this.inventory.networks(hostId);
    if (reported === null) throw new DomainError(API_ERRORS.jobUnavailable);
    if (action === JOB_ACTION.createNetwork) {
      if (network === undefined) throw new DomainError(API_ERRORS.jobUnavailable);
      if (reported.some((each) => each.name === network.name)) throw new DomainError(API_ERRORS.networkNameTaken);
      return;
    }
    const chosen = removal?.names.map((name) => reported.find((each) => each.name === name)) ?? [];
    if (chosen.length === 0 || chosen.some((each) => each === undefined || isLocked(each))) {
      throw new DomainError(API_ERRORS.networkNotFound);
    }
  }

  // Only a project on this host, and none with a container the host keeps to itself.
  private requireStack(hostId: string, stack?: StackJobDetails) {
    if (stack === undefined) return;
    const members = this.inventory
      .containers({ hostId })
      .filter(({ composeProject }) => composeProject === stack.project);
    if (members.length === 0) throw new DomainError(API_ERRORS.stackNotFound);
    if (members.some(({ handsOff }) => handsOff !== null)) throw new DomainError(API_ERRORS.handsOff);
  }

  private requireVolumeChange(hostId: string, action: JobAction, volume?: NewVolume, removal?: VolumeRemoval) {
    if (action !== JOB_ACTION.createVolume && action !== JOB_ACTION.removeVolumes) return;
    const reported = this.inventory.volumes(hostId);
    if (reported === null) throw new DomainError(API_ERRORS.jobUnavailable);
    if (action === JOB_ACTION.createVolume) {
      if (volume === undefined) throw new DomainError(API_ERRORS.jobUnavailable);
      if (reported.some((each) => each.name === volume.name)) throw new DomainError(API_ERRORS.volumeNameTaken);
      return;
    }
    const chosen = removal?.names.map((name) => reported.find((each) => each.name === name)) ?? [];
    if (chosen.length === 0 || chosen.some((each) => each === undefined || each.own)) {
      throw new DomainError(API_ERRORS.volumeNotFound);
    }
  }

  private requireUnused(hostId: string, images: readonly string[]) {
    const unused = new Set((this.inventory.unusedImages(hostId) ?? []).map((image) => image.id));
    if (images.length === 0 || images.some((id) => !unused.has(id))) {
      throw new DomainError(API_ERRORS.imageNotFound);
    }
  }

  /**
   * Ends what nobody collected in time and what its runner never answered, handing their tasks back. Each poll and each
   * list does it first, and the detectors' tick too, so the jobs of a host that has gone quiet end all the same.
   */
  expireStale() {
    const now = this.clock();
    const expired = this.database
      .update(jobs)
      .set({ status: JOB_STATUS.expired, completedAt: now })
      .where(and(eq(jobs.status, JOB_STATUS.pending), lte(jobs.expiresAt, now)))
      .returning()
      .all();
    const deliveredBefore = (milliseconds: number) =>
      and(eq(jobs.status, JOB_STATUS.delivered), lte(jobs.deliveredAt, now - milliseconds));
    const unanswered = this.database
      .update(jobs)
      .set({ status: JOB_STATUS.failed, completedAt: now, outcome: JOB_NO_ANSWER })
      .where(
        or(
          and(
            deliveredBefore(JOB_ANSWER_MILLISECONDS),
            notInArray(jobs.action, [...HOST_PACKAGE_ACTIONS, ...CONTAINER_BACKUP_ACTIONS]),
          ),
          and(deliveredBefore(CONTAINER_BACKUP_ANSWER_MILLISECONDS), inArray(jobs.action, CONTAINER_BACKUP_ACTIONS)),
          and(deliveredBefore(HOST_PACKAGE_ANSWER_MILLISECONDS), inArray(jobs.action, HOST_PACKAGE_ACTIONS)),
        ),
      )
      .returning()
      .all();
    for (const job of [...expired, ...unanswered].filter((candidate) => candidate.taskId !== null)) {
      this.finishWork(job, false, job.outcome ?? JOB_EXPIRED);
    }
    for (const job of [...expired, ...unanswered]) {
      this.announce(job, false);
    }
  }

  /**
   * A revoked host's actions not yet handed to its runner end with it, saying why, their tasks back with a person:
   * should the host be let back, none of them is handed over then. What it was handed already keeps its own end.
   */
  endForRevokedHost(hostId: string) {
    const ended = this.database
      .update(jobs)
      .set({ status: JOB_STATUS.expired, completedAt: this.clock(), outcome: JOB_HOST_REVOKED })
      .where(and(eq(jobs.hostId, hostId), eq(jobs.status, JOB_STATUS.pending)))
      .returning()
      .all();
    for (const job of ended.filter((candidate) => candidate.taskId !== null)) {
      this.finishWork(job, false, JOB_HOST_REVOKED);
    }
    for (const job of ended) this.announce(job, false);
  }

  private announce(job: JobRow, succeeded: boolean) {
    this.showEnd(job);
    for (const listener of this.finishedListeners) {
      listener(job, succeeded);
    }
  }

  // A job as it ended, on the pages that show it: nothing of it is in progress any more.
  private showEnd(job: JobRow) {
    this.progressOf.delete(job.id);
    this.outputToldAt.delete(job.id);
    this.live.publish({ kind: LIVE_EVENT.job, hostId: job.hostId, jobId: job.id });
  }
}
