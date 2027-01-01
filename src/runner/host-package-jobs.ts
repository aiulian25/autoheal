import type { ShutdownJournal } from "./shutdown-journal.js";
import { verbFits } from "../host-helper/package-units.js";
import { join } from "node:path";
import { z } from "zod";
import { helperReportSchema, type HelperReport } from "../host-helper/helper-report.js";
import {
  COMMAND_HOST_HELPER,
  CONTAINER_RETURN_GRACE_MILLISECONDS,
  CONTAINER_STATE_RUNNING,
  ERROR_TEXT_LIMIT,
  HOST_HELPER,
  HOST_HELPER_MESSAGES,
  HOST_HELPER_OUTCOME,
  HOST_PACKAGE_FOLLOW,
  HOST_RUN_FOLLOW_WINDOW_MILLISECONDS,
  HOST_PACKAGE_JOB_VERBS,
  HOST_PACKAGE_LOG_DIRECTORY,
  HOST_PACKAGE_LOG_FILE,
  HOST_PACKAGE_LOG_READ_BYTES,
  HOST_PACKAGE_MANAGER,
  HOST_PACKAGE_OUTCOMES,
  HOST_PACKAGE_RUNNING,
  JOB_OUTCOMES,
  HOST_PACKAGE_RUN_PATTERN,
  HOST_PACKAGE_STATUS_FILE,
  HOST_PACKAGE_STOPPED,
  HOST_PACKAGE_SUCCESS,
  HOST_PACKAGE_TIMEOUT_MICROSECONDS,
  HOST_PACKAGE_VERB,
  PACKAGES_UNSUPPORTED,
  isPowerVerb,
  HOST_PACKAGES,
  JOB_OUTPUT_CHARACTERS,
  MICROSECONDS_PER_MILLISECOND,
  OUTCOME_TEXT_LIMIT,
  RUNNER_BODY_LIMIT_BYTES,
  REBOOT_REFUSED_EXIT,
  type HostPackageManager,
  type HostPackagesSetting,
  type HostPackageVerb,
  RESTART_POLICY_NONE,
  REBOOT_DESPITE_HALF_INSTALLED,
} from "../shared/constants.js";
import { describeError } from "../shared/errors.js";
import { restartPolicyOf } from "./incident-report.js";
import type { HostJob, JobResult } from "../shared/protocol.js";
import { redactSecrets } from "../shared/redaction.js";
import type { DockerClient } from "./docker-client.js";
import { LOCAL_HOST_FILES, type HostFiles } from "./host-files.js";
import { incompleteCheck, parseCheck, problemIn } from "./package-check.js";
import { packageSupport } from "./package-facts.js";
import type { RemedyGuard } from "./remedy-guard.js";

/** Starts one job's transient unit on the host, and says whether systemd took it. */
export type PackageUnitStarter = (
  manager: HostPackageManager,
  verb: HostPackageVerb,
  jobId: string,
  packages: readonly string[],
) => Promise<HelperReport>;

export interface HostPackageJobsDependencies {
  applicationRecoveryPending?: () => boolean;
  journal?: Pick<ShutdownJournal, "run" | "delegate"> & Partial<Pick<ShutdownJournal, "handedOver">>;
  // Absent on a host without Docker: there are no containers to watch come back after an upgrade.
  docker?: Pick<DockerClient, "inspect" | "create" | "start" | "remove" | "logs" | "containerSummaries"> &
    // Where what ran before a run is kept; absent in a caller from before it, which then keeps it in memory alone.
    Partial<Pick<DockerClient, "volumes" | "createVolume" | "removeVolume">>;
  // How the unit is started: by this runner's helper container unless given (over SSH, as root).
  startUnit?: PackageUnitStarter;
  // How the host's files are read; its mount here unless given.
  files?: HostFiles;
  guard: Pick<RemedyGuard, "holdHost" | "releaseHost" | "heldContainers" | "operations" | "recoveries">;
  settings: {
    hostPackages: HostPackagesSetting;
    dryRun: boolean;
    hostRoot: string;
    selfContainerName: string;
    hostDbusDirectory: string;
    protectedContainers: ReadonlySet<string>;
  };
  // The newest part of a run's log while it runs, for the dashboard; one that does not arrive is no loss.
  progress?: (jobId: string, output: string) => Promise<unknown>;
  sleep?: (milliseconds: number) => Promise<void>;
  now?: () => number;
}

/** A run this runner follows: started for a job, or found on the host after the runner restarted. */
export interface FollowedRun {
  jobId: string;
  result: Promise<JobResult>;
}

type Permission = { manager: HostPackageManager } | { refusal: string };

const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
const failure = (outcome: string): JobResult => ({ succeeded: false, outcome, output: null });
const APPLICATION_RECOVERY_PENDING =
  "Refused: application backup recovery is incomplete. Resume or resolve that recovery before changing host packages or rebooting.";
const limitOf = (verb: HostPackageVerb) =>
  Number(HOST_PACKAGE_TIMEOUT_MICROSECONDS[verb] / MICROSECONDS_PER_MILLISECOND);
const FINISHED = {
  repair: HOST_PACKAGE_OUTCOMES.repaired,
  autoremove: HOST_PACKAGE_OUTCOMES.autoremoved,
  reboot: HOST_PACKAGE_OUTCOMES.rebooting,
  shutdown: HOST_PACKAGE_OUTCOMES.shuttingDown,
} as const;
// The status file's "$SERVICE_RESULT $EXIT_CODE $EXIT_STATUS": the exit status is the third.
const exitStatusOf = (status: string) => Number(status.trim().split(" ")[2]);

// The helper prints one JSON line; anything else (a usage error, a crash) is its failure.
function reportIn(printed: string): HelperReport {
  const lines = printed.trim().split("\n");
  try {
    const parsed = helperReportSchema.safeParse(JSON.parse(lines.at(-1) ?? ""));
    if (parsed.success) {
      return parsed.data;
    }
  } catch {
    // Not JSON: reported below with what it printed.
  }
  return { outcome: HOST_HELPER_OUTCOME.failed, reason: printed.trim().slice(0, ERROR_TEXT_LIMIT) };
}

// What a result may weigh as it is sent, under what the control plane takes, with room for what wraps it.
const REPORT_ROOM_BYTES = RUNNER_BODY_LIMIT_BYTES - 16 * 1024;
const weighs = (result: JobResult) => Buffer.byteLength(JSON.stringify(result));
const withoutSummaries = (check: NonNullable<JobResult["packages"]>): NonNullable<JobResult["packages"]> => ({
  ...check,
  upgradable: check.upgradable.map(({ summary: _summary, ...rest }) => rest),
  keptBack: check.keptBack.map(({ summary: _summary, ...rest }) => rest),
});
/**
 * A result as it can be delivered: whole where it fits; a check's lists without their one-line descriptions where
 * that makes it fit, every package still named; otherwise a failure saying it was too large, never a list cut short.
 */
export function fitted(result: JobResult): JobResult {
  if (weighs(result) <= REPORT_ROOM_BYTES) return result;
  const lean = result.packages === undefined ? result : { ...result, packages: withoutSummaries(result.packages) };
  if (weighs(lean) <= REPORT_ROOM_BYTES) return lean;
  return { succeeded: false, outcome: HOST_PACKAGE_OUTCOMES.tooLargeToReport, output: null };
}

// The names of the containers that ran before a run, each with the container it named then.
type RunningBefore = ReadonlyMap<string, string>;
const NONE_RUNNING: RunningBefore = new Map();
const rememberedSchema = z.array(z.tuple([z.string(), z.string()])).max(HOST_PACKAGE_RUNNING.containersLimit);
// A reboot takes every container down with the host, and a check changes nothing: neither leaves one missing.
// A check reads the host's packages, with or without refreshing its lists first; it changes nothing.
const isCheckVerb = (verb: HostPackageVerb) => verb === HOST_PACKAGE_VERB.check || verb === HOST_PACKAGE_VERB.rescan;
const watchesContainers = (verb: HostPackageVerb) => !isCheckVerb(verb) && !isPowerVerb(verb);
function safeJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? "");
  } catch {
    return null;
  }
}

/**
 * Package jobs on the host itself. The host's .env decides what may run at all, dry-run still holds,
 * and the job runs as a transient systemd unit, so it outlives this runner and even Docker restarting.
 * The runner follows it through the files the unit leaves on the host.
 */
export class HostPackageJobs {
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private readonly now: () => number;
  private readonly files: HostFiles;
  private readonly startUnit: PackageUnitStarter;

  constructor(private readonly dependencies: HostPackageJobsDependencies) {
    this.sleep = dependencies.sleep ?? wait;
    this.now = dependencies.now ?? Date.now;
    this.files = dependencies.files ?? LOCAL_HOST_FILES;
    this.startUnit = dependencies.startUnit ?? ((...unit) => this.startHelper(...unit));
  }

  /** Runs the job to its end, which for an upgrade can take many minutes: callers don't wait on it. */
  run(job: HostJob): Promise<JobResult> {
    return (
      this.dependencies.journal?.run(`host:${job.id}`, job.containerName, () => this.runJob(job), {
        reboot: isPowerVerb(HOST_PACKAGE_JOB_VERBS[job.action]),
      }) ?? this.runJob(job)
    );
  }

  private async runJob(job: HostJob): Promise<JobResult> {
    const { guard, progress } = this.dependencies;
    const changing = !isCheckVerb(HOST_PACKAGE_JOB_VERBS[job.action]);
    let queued = false;
    const result = await guard.operations
      .host(
        async () => {
          if (queued) {
            void progress?.(job.id, "Starting the host job.").catch(() => undefined);
          }
          if (changing) {
            guard.holdHost();
          }
          try {
            return await this.carryOut(job);
          } finally {
            if (changing) {
              guard.releaseHost();
            }
          }
        },
        () => {
          queued = true;
          void progress?.(job.id, "Waiting for other work on this host before starting the host job.").catch(
            () => undefined,
          );
        },
      )
      .catch((error: unknown) => failure(HOST_PACKAGE_OUTCOMES.failed(describeError(error))));
    return { ...result, outcome: result.outcome.slice(0, OUTCOME_TEXT_LIMIT) };
  }

  /**
   * After a restart: the runs of the last two hours, still going or just ended, followed to their result.
   * One already reported is reported again, and the control plane turns it away.
   */
  async followable(): Promise<FollowedRun[]> {
    const { hostRoot } = this.dependencies.settings;
    const { manager } = await packageSupport((file) => join(hostRoot, file), this.files);
    const directory = join(hostRoot, HOST_PACKAGE_LOG_DIRECTORY);
    const logs = manager === null ? [] : await this.files.list(directory);
    // A log alone says a run happened, not that it is still owed anything: only one handed over and not yet ended on
    // record may have its containers started again. A caller with no such record keeps to what was written down.
    const outstanding = (await this.dependencies.journal?.handedOver?.()) ?? null;
    const runs: FollowedRun[] = [];
    for (const match of logs.map((file) => HOST_PACKAGE_RUN_PATTERN.exec(file))) {
      // A name that is not a run's log is passed over before its date is asked: over SSH each ask is a round trip.
      if (match === null) continue;
      const [file = "", jobId = "", verb = ""] = match;
      const modifiedAt = (await this.files.modifiedAt(join(directory, file))) ?? 0;
      const recent = this.now() - modifiedAt < HOST_RUN_FOLLOW_WINDOW_MILLISECONDS;
      if (manager !== null && recent) {
        const owed = outstanding === null || outstanding.has(jobId);
        runs.push({ jobId, result: this.follow(jobId, verb as HostPackageVerb, manager, [], true, null, owed) });
      }
    }
    return runs;
  }

  private async carryOut(job: HostJob): Promise<JobResult> {
    if (!isCheckVerb(HOST_PACKAGE_JOB_VERBS[job.action])) {
      if (this.dependencies.applicationRecoveryPending?.()) return failure(APPLICATION_RECOVERY_PENDING);
      const recovery = (await this.dependencies.guard.recoveries())[0];
      if (recovery !== undefined) return failure(JOB_OUTCOMES.rollbackPending(recovery.owner));
    }

    const asked = HOST_PACKAGE_JOB_VERBS[job.action];
    const permission = await this.permission(asked);
    if ("refusal" in permission) {
      return failure(permission.refusal);
    }
    // A check of the lists as they are, where this host's package manager has one; else the check that refreshes them,
    // which reads the same and more.
    const rescanned = job.rescan === true && verbFits(permission.manager, HOST_PACKAGE_VERB.rescan);
    const verb = rescanned ? HOST_PACKAGE_VERB.rescan : asked;
    if (this.dependencies.settings.dryRun && !isCheckVerb(verb)) {
      return failure(this.dryRunOutcome(verb, job.packages));
    }
    if (!isCheckVerb(verb) && this.dependencies.applicationRecoveryPending?.())
      return failure(APPLICATION_RECOVERY_PENDING);
    // Scheduled into a window, and this host waited past its close before it got here: nothing is started. A run
    // already under way is never looked at again by this.
    if (job.startBy !== undefined && this.now() >= job.startBy) {
      return failure(HOST_PACKAGE_OUTCOMES.windowClosed);
    }
    // Looked at and written down before the unit starts: it may stop containers within moments, and a runner that
    // starts again midway finds them down with nothing else to say they ran.
    const before = watchesContainers(verb) ? await this.runningContainers() : NONE_RUNNING;
    // All of them or none: a record cut short would leave the rest down, unnamed, after a restart midway.
    if (before.size > HOST_PACKAGE_RUNNING.containersLimit) {
      return failure(HOST_PACKAGE_OUTCOMES.tooManyRunning(before.size, HOST_PACKAGE_RUNNING.containersLimit));
    }
    if (before.size > 0) await this.remember(job.id, before);
    const unitArguments = job.despiteHalfInstalled === true ? [REBOOT_DESPITE_HALF_INSTALLED] : job.packages;
    const report = await this.startUnit(permission.manager, verb, job.id, unitArguments);
    if (report.outcome === HOST_HELPER_OUTCOME.busy) {
      await this.forget(job.id);
      return failure(HOST_PACKAGE_OUTCOMES.busy);
    }
    if (report.outcome === HOST_HELPER_OUTCOME.failed) {
      await this.forget(job.id);
      return failure(HOST_PACKAGE_OUTCOMES.helperFailed(report.reason ?? ""));
    }
    await this.dependencies.journal?.delegate(job.id);
    return this.follow(job.id, verb, permission.manager, job.packages, false, before, true);
  }

  // Only the host's own .env lets a package job through (any setting but off: the control plane keeps the jobs
  // Autoheal and Ollama start themselves to apply), only on a host whose systemd can be asked, and a reboot or a
  // shutdown, which any admin may ask for, never while a person's container action is still going on.
  private async permission(verb: HostPackageVerb): Promise<Permission> {
    const { hostPackages, hostRoot } = this.dependencies.settings;
    const powering = isPowerVerb(verb);
    const checking = isCheckVerb(verb);
    const allowed = powering || hostPackages !== HOST_PACKAGES.off;
    if (!allowed) {
      return {
        refusal: checking ? HOST_PACKAGE_OUTCOMES.checkNotAllowed : HOST_PACKAGE_OUTCOMES.notAllowed(hostPackages),
      };
    }
    const support = await packageSupport((file) => join(hostRoot, file), this.files);
    // Powering needs systemd alone: every package manager's table runs the same script for it.
    if (powering && support.unsupported === PACKAGES_UNSUPPORTED.noPackageManager) {
      return { manager: HOST_PACKAGE_MANAGER.apt };
    }
    if (support.unsupported !== null) {
      return { refusal: HOST_PACKAGE_OUTCOMES.unsupported[support.unsupported] };
    }
    if (verb === HOST_PACKAGE_VERB.repair && support.manager === HOST_PACKAGE_MANAGER.dnf) {
      return { refusal: HOST_PACKAGE_OUTCOMES.noRepairWithDnf };
    }
    const changing = this.dependencies.guard.heldContainers();
    if (isPowerVerb(verb) && changing.length > 0) {
      return { refusal: HOST_PACKAGE_OUTCOMES.containersChanging(changing) };
    }
    return { manager: support.manager };
  }

  private dryRunOutcome(
    verb: Exclude<HostPackageVerb, typeof HOST_PACKAGE_VERB.check | typeof HOST_PACKAGE_VERB.rescan>,
    packages: readonly string[],
  ) {
    const { dryRun } = HOST_PACKAGE_OUTCOMES;
    return verb === HOST_PACKAGE_VERB.upgrade ? dryRun.upgrade(packages) : dryRun[verb];
  }

  /** The helper: this runner's own image, as root, with nothing but the host's D-Bus socket. */
  private async startHelper(
    manager: HostPackageManager,
    verb: HostPackageVerb,
    jobId: string,
    packages: readonly string[],
  ): Promise<HelperReport> {
    const { docker, settings } = this.dependencies;
    if (docker === undefined) {
      throw new Error(HOST_HELPER_MESSAGES.noDocker);
    }
    const self = await docker.inspect(settings.selfContainerName);
    if (self?.Image === undefined) {
      throw new Error(`the runner cannot find its own container, ${settings.selfContainerName}`);
    }
    const name = `${HOST_HELPER.containerPrefix}${jobId}`;
    await docker.create(name, {
      Image: self.Image,
      Cmd: [COMMAND_HOST_HELPER, manager, verb, jobId, ...packages],
      User: HOST_HELPER.user,
      Labels: { [HOST_HELPER.label]: HOST_HELPER.labelValue },
      NetworkDisabled: true,
      Healthcheck: { Test: [HOST_HELPER.noHealthcheck] },
      HostConfig: {
        Binds: [`${settings.hostDbusDirectory}:${HOST_HELPER.dbusTarget}`],
        ReadonlyRootfs: true,
        CapDrop: [HOST_HELPER.allCapabilities],
        SecurityOpt: [HOST_HELPER.noNewPrivileges, HOST_HELPER.noSelinuxLabel, HOST_HELPER.noAppArmorProfile],
        NetworkMode: HOST_HELPER.network,
        Memory: HOST_HELPER.memoryBytes,
        PidsLimit: HOST_HELPER.pidsLimit,
      },
    });
    try {
      await docker.start(name);
      await this.untilExited(name);
      return reportIn(await docker.logs(name, false));
    } finally {
      await docker.remove(name).catch(() => undefined);
    }
  }

  private async untilExited(name: string) {
    const deadline = this.now() + HOST_HELPER.exitDeadlineMilliseconds;
    while (this.now() < deadline) {
      const helper = await this.dependencies.docker?.inspect(name);
      if (helper === null || helper === undefined || !helper.State.Running) {
        return;
      }
      await this.sleep(HOST_HELPER.exitPollMilliseconds);
    }
    throw new Error(HOST_HELPER_MESSAGES.didNotFinish);
  }

  // Each running container's names, with the container they name.
  private async runningContainers(): Promise<RunningBefore> {
    const containers = (await this.dependencies.docker?.containerSummaries()) ?? [];
    const running = containers.filter(({ State }) => State === CONTAINER_STATE_RUNNING);
    return new Map(running.flatMap(({ Id, Names }) => Names.map((name) => [name.replace(/^\//, ""), Id] as const)));
  }

  private volumeOf = (jobId: string) => `${HOST_PACKAGE_RUNNING.volumePrefix}${jobId}`;

  // Written before the run starts, where a later runner can read it. One that cannot be written stops the run before
  // it begins: without it a restart midway would leave what the run stopped down, unnamed.
  private async remember(jobId: string, before: RunningBefore) {
    await this.dependencies.docker?.createVolume?.(this.volumeOf(jobId), {
      [HOST_PACKAGE_RUNNING.label]: JSON.stringify([...before]),
    });
  }

  // What was written down for this run; null where nothing was, as for a run a runner from before this started.
  private async remembered(jobId: string): Promise<RunningBefore | null> {
    const volumes = (await this.dependencies.docker?.volumes?.(HOST_PACKAGE_RUNNING.label)) ?? [];
    const label = volumes.find(({ Name }) => Name === this.volumeOf(jobId))?.Labels?.[HOST_PACKAGE_RUNNING.label];
    const parsed = rememberedSchema.safeParse(safeJson(label));
    return parsed.success ? new Map(parsed.data) : null;
  }

  private async forget(jobId: string) {
    await this.dependencies.docker?.removeVolume?.(this.volumeOf(jobId)).catch(() => undefined);
  }

  // What ran before and isn't running now, after Docker's restart policies had their chance.
  private async notBack(before: RunningBefore): Promise<string[]> {
    const missing = async () => {
      const running = await this.runningContainers();
      return [...before.keys()].filter((name) => !running.has(name));
    };
    if ((await missing()).length === 0) {
      return [];
    }
    await this.sleep(CONTAINER_RETURN_GRACE_MILLISECONDS);
    return missing();
  }

  /**
   * What ran before the run and is still down once Docker's restart policies had their chance: Docker restarting under
   * an update of Docker stops every container, and a policy on failure brings back none that stopped cleanly. Started
   * again, as the host was; never one set never to restart, a protected one, or the runner itself.
   */
  private async startAgain(names: readonly string[], before: RunningBefore): Promise<string[]> {
    const { docker, settings } = this.dependencies;
    if (docker === undefined) return [];
    const startedAgain: string[] = [];
    for (const name of names) {
      if (name === settings.selfContainerName || settings.protectedContainers.has(name)) continue;
      const details = await docker.inspect(name).catch(() => null);
      if (details === null || restartPolicyOf(details) === RESTART_POLICY_NONE) continue;
      // The very container that ran before: one made since under its name is someone's own doing.
      if (details.Id !== undefined && details.Id !== before.get(name)) continue;
      const startedNow = await docker.start(name).then(
        () => true,
        () => false,
      );
      if (startedNow) startedAgain.push(name);
    }
    return startedAgain;
  }

  /** The newest part of the log, sent on whenever it grew; returns what was last sent. */
  private async sendProgress(jobId: string, logPath: string, sent: string): Promise<string> {
    const { progress } = this.dependencies;
    const output = redactSecrets((await this.files.readEnd(logPath, HOST_PACKAGE_FOLLOW.progressBytes)) ?? "", []);
    if (progress === undefined || output === sent) {
      return sent;
    }
    await progress(jobId, output).catch(() => undefined);
    return output;
  }

  private async untilStatus(jobId: string, verb: HostPackageVerb, deadline: number): Promise<string | null> {
    const host = (file: string) => join(this.dependencies.settings.hostRoot, file);
    const statusPath = host(HOST_PACKAGE_STATUS_FILE(jobId, verb));
    let sent = "";
    while (this.now() < deadline) {
      if (await this.files.exists(statusPath)) {
        return (await this.files.readEnd(statusPath, ERROR_TEXT_LIMIT)) ?? "";
      }
      sent = await this.sendProgress(jobId, host(HOST_PACKAGE_LOG_FILE(jobId, verb)), sent);
      await this.sleep(HOST_PACKAGE_FOLLOW.pollMilliseconds);
    }
    return null;
  }

  /** Waits for the run's status file, healing standing aside on this host while packages change. */
  private async follow(
    jobId: string,
    verb: HostPackageVerb,
    manager: HostPackageManager,
    packages: readonly string[],
    resumed: boolean,
    // What ran before the run began; null for a run taken up again, which reads what was written down for it.
    before: RunningBefore | null,
    // Whether this run is still owed its containers back: false for one found by its log alone, already ended.
    owed: boolean,
  ): Promise<JobResult> {
    const work = async () => {
      const result = fitted(await this.followRun(jobId, verb, manager, packages, resumed, before, owed));
      await this.forget(jobId);
      return result;
    };
    return resumed ? this.dependencies.guard.operations.host(work) : work();
  }

  private async followRun(
    jobId: string,
    verb: HostPackageVerb,
    manager: HostPackageManager,
    packages: readonly string[],
    resumed: boolean,
    seenBefore: RunningBefore | null,
    owed: boolean,
  ): Promise<JobResult> {
    const { guard, settings } = this.dependencies;
    const started = this.now();
    const changing = !isCheckVerb(verb);
    const watching = watchesContainers(verb);
    // A run taken up again reads what was written down before it began. Where nothing was, as for one a runner from
    // before this started, only what runs now is known to have been running: nothing else is started on a guess.
    const before = watching
      ? (seenBefore ?? (await this.remembered(jobId)) ?? (await this.runningContainers()))
      : NONE_RUNNING;
    if (changing) {
      guard.holdHost();
    }
    const deadline = started + limitOf(verb) + HOST_PACKAGE_FOLLOW.marginMilliseconds;
    // A host that can no longer be read once its reboot or shutdown started has gone down, as asked: over SSH the
    // session goes with it.
    const powering = isPowerVerb(verb);
    const wentAway =
      <Value>(fallback: Value) =>
      (error: unknown) => {
        if (powering) return fallback;
        throw error;
      };
    const status = await this.untilStatus(jobId, verb, deadline)
      .catch(wentAway(HOST_PACKAGE_STOPPED))
      .finally(() => {
        if (changing) {
          guard.releaseHost();
        }
      });
    const log =
      (await this.files
        .readEnd(join(settings.hostRoot, HOST_PACKAGE_LOG_FILE(jobId, verb)), HOST_PACKAGE_LOG_READ_BYTES)
        .catch(wentAway(null))) ?? "";
    const output = redactSecrets(log, []).slice(-JOB_OUTPUT_CHARACTERS) || null;
    const missing = watching ? await this.notBack(before) : [];
    // Never for a run that already ended on record, where what is down since is someone's own doing, and never in
    // dry-run: both only say what is not running.
    const mayStart = owed && !settings.dryRun;
    const startedAgain = mayStart ? await this.startAgain(missing, before) : [];
    const stillDown = missing.filter((name) => !startedAgain.includes(name));
    const suffix =
      (startedAgain.length > 0 ? HOST_PACKAGE_OUTCOMES.startedAgain(startedAgain) : "") +
      (stillDown.length > 0 ? HOST_PACKAGE_OUTCOMES.notBack(stillDown) : "") +
      (resumed ? HOST_PACKAGE_OUTCOMES.resumed : "");
    // What came back and what did not are said whole, after as much of the rest as there is room for: a run taken up
    // again is bounded here as a new one is, or its result could never be kept or sent.
    const said = (main: string) => main.slice(0, Math.max(0, OUTCOME_TEXT_LIMIT - suffix.length)) + suffix;
    if (status === null) {
      return { succeeded: false, outcome: said(HOST_PACKAGE_OUTCOMES.noResult(this.now() - started)), output };
    }
    // The reboot's own refusal (a Proxmox backup running) says why in its last line. Once it asked for
    // the reboot, the shutdown may stop the unit before it ends by itself.
    if (powering && exitStatusOf(status) === REBOOT_REFUSED_EXIT) {
      return { succeeded: false, outcome: said(problemIn(log)), output };
    }
    const wentDown = powering && status.startsWith(HOST_PACKAGE_STOPPED);
    if (!status.startsWith(HOST_PACKAGE_SUCCESS) && !wentDown) {
      return {
        succeeded: false,
        outcome: said(HOST_PACKAGE_OUTCOMES.failed(problemIn(redactSecrets(log, [])))),
        output,
      };
    }
    const done = this.success(verb, manager, packages, log, resumed);
    // A check that went well is all in its result; the package manager's own words are kept for the rest.
    const checked = isCheckVerb(verb) && done.succeeded;
    return { ...done, outcome: said(done.outcome), output: checked ? null : output };
  }

  private success(
    verb: HostPackageVerb,
    manager: HostPackageManager,
    packages: readonly string[],
    log: string,
    resumed: boolean,
  ): Omit<JobResult, "output"> {
    if (isCheckVerb(verb)) {
      // Its unit ended well, but a list it needs did not answer in full: no packages are said, so the last check stands.
      const incomplete = incompleteCheck(manager, log);
      if (incomplete !== null) return { succeeded: false, outcome: incomplete };
      const check = parseCheck(manager, log);
      const notes = [
        check.refreshProblem === null ? "" : HOST_PACKAGE_OUTCOMES.notRefreshed(check.refreshProblem),
        check.auditUnknown
          ? " Package health unverified. Check dpkg again."
          : check.needsRepair
            ? HOST_PACKAGE_OUTCOMES.needsRepair
            : "",
      ];
      const counts = [check.upgradable.length, check.keptBack.length, check.removable.length] as const;
      return { succeeded: true, outcome: HOST_PACKAGE_OUTCOMES.checked(...counts) + notes.join(""), packages: check };
    }
    if (verb === HOST_PACKAGE_VERB.upgrade) {
      // After a restart the runner no longer knows which packages the job named.
      const outcome = resumed ? HOST_PACKAGE_OUTCOMES.upgradeFinished : HOST_PACKAGE_OUTCOMES.upgraded(packages);
      return { succeeded: true, outcome };
    }
    return { succeeded: true, outcome: FINISHED[verb] };
  }
}
