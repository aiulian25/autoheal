import { RUNNING_VERSION } from "../shared/build-version.js";
import { NOTIFICATION_DELIVERY_INTERVAL_MILLISECONDS } from "../shared/constants.js";
import { PROBE_TICK_MILLISECONDS } from "../shared/probes.js";
import { REBOOT_PLAN } from "../shared/reboot-plans.js";
import { clearRestoreLeftover } from "./backups/restore-service.js";
import { existsSync, statSync } from "node:fs";
import type { Server as TlsServer } from "node:tls";
import { dirname, join } from "node:path";
import type { FastifyInstance } from "fastify";
import { loadControlPlaneConfig } from "../config/control-plane-config.js";
import type { ControlPlaneConfig } from "../config/control-plane-config.js";
import {
  ADMIN_USERNAME,
  BACKUP_PASSPHRASE_MESSAGES,
  SINGLE_OWNER_MESSAGES,
  JOIN_DIRECTORY,
  PLAIN_HTTP_PROTOCOL,
  PLAIN_HTTP_MESSAGES,
  SECRET_SOURCES,
  TLS_DIRECTORY,
  TLS_EXTRA_NAMES,
  TLS_MESSAGES,
  TLS_RENEW_CHECK_MILLISECONDS,
  RUNNER_PORT,
  SELF_UPDATE,
  BACKUP_SCHEDULE_CHECK_MILLISECONDS,
  COMMAND_MESSAGES,
  DETECTOR_FIRST_RUN_MILLISECONDS,
  DETECTOR_INTERVAL_MILLISECONDS,
  DETECTOR_SOON_MILLISECONDS,
  HEALTH_LISTEN_ADDRESS,
  HEALTH_PORT,
  HEALTH_URL,
  LISTEN_ALL_ADDRESSES,
  LISTENER_NAMES,
  LIVE_EVENT,
  NETWORK_REPORT_CHECK_MILLISECONDS,
  NETWORK_WATCH_INTERVAL_MILLISECONDS,
  OLLAMA_STATUS_INTERVAL_MILLISECONDS,
  METRICS_SWEEP_INTERVAL_MILLISECONDS,
  RETENTION_SWEEP_INTERVAL_MILLISECONDS,
  BOARD_CHANGE_CHECK_MILLISECONDS,
  ROLLOUT_TICK_INTERVAL_MILLISECONDS,
  TERMINAL_SWEEP_INTERVAL_MILLISECONDS,
  USER_INTERFACE_PORT,
} from "../shared/constants.js";
import { describeError } from "../shared/errors.js";
import { log } from "../shared/log.js";
import { untilShutdown } from "../shared/shutdown.js";
import { buildRunnerServer } from "./runner-api/runner-server.js";
import { closeWithin } from "./http/fastify.js";
import { AuditLog } from "./audit/audit-log.js";
import { backupIfDue } from "./backups/backup-scheduler.js";
import { ensureFirstAdmin } from "./auth/bootstrap.js";
import { assertOwnerClear, keepOneOwner } from "./auth/single-owner.js";
import { ensureBackupPassphrase, type BackupPassphrase } from "./backups/backup-passphrase.js";
import { DatabaseHandle, databasePathIn } from "./database/connection.js";
import { SelfUpdateOutcomeFile } from "./self-update/self-update-outcome.js";
import { settleSelfUpdateRollback } from "./self-update/self-update-settlement.js";
import { builtWebAssets } from "./http/web-assets.js";
import { buildHealthServer, buildUserInterfaceServer, type StaticSettingsView } from "./server.js";
import type { LiveEvents } from "./live/live-events.js";
import { createControlPlaneServices, type ControlPlaneServices } from "./services.js";
import {
  ownCertificate,
  providedCertificate,
  serveRenewed,
  tlsOptionsOf,
  type ServerCertificate,
} from "./tls/certificate.js";

function isDatabaseReachable(databaseHandle: DatabaseHandle) {
  try {
    if (databaseHandle.restore.busy) return true;
    databaseHandle.sqlite.prepare("select 1").get();
    return true;
  } catch {
    return false;
  }
}

// The image has an empty /join of its own, so that a fresh volume there is Autoheal's to write. Only a
// volume mounted there (a device of its own) means a runner on this machine shares it.
// ponytail: storage drivers that keep volumes and the root filesystem on one device (vfs) never
// join the local runner by itself; "Add a host" still works there.
const isMountPoint = (path: string) => existsSync(path) && statSync(path).dev !== statSync(dirname(path)).dev;

const madeBy = (generated: boolean) => (generated ? SECRET_SOURCES.autoheal : SECRET_SOURCES.operator);
const isPlainHttp = (url: string) => new URL(url).protocol === PLAIN_HTTP_PROTOCOL;

const settingsView = (config: ControlPlaneConfig, passphrase: BackupPassphrase): StaticSettingsView => ({
  version: RUNNING_VERSION,
  publicBaseUrl: config.publicBaseUrl,
  offboxBackupsConfigured: config.offboxBackupDirectory !== null,
  certificate: madeBy(config.tls === null),
  backupPassphrase: madeBy(passphrase.generated),
});

/** The operator's own certificate, or the one Autoheal made (made now, or signed again, when due). */
function serverCertificate(
  config: ControlPlaneConfig,
  now: number,
): { certificate: ServerCertificate; issued: boolean } {
  if (config.tls !== null) {
    return { certificate: providedCertificate(config.tls), issued: false };
  }
  const { material, issued } = ownCertificate(
    join(config.dataDirectory, TLS_DIRECTORY),
    [config.publicHostname, ...TLS_EXTRA_NAMES],
    now,
  );
  return { certificate: material, issued };
}

// A new key matters to more than browsers: runners trust the control plane by it.
function renewalMessage(config: ControlPlaneConfig, keyChanged: boolean): string {
  if (keyChanged) return TLS_MESSAGES.newKey;
  return config.tls === null ? TLS_MESSAGES.renewed : TLS_MESSAGES.reread;
}

/**
 * Looked at once a day: Autoheal's own certificate is signed again before it ends, and the operator's files, which a
 * renewal replaces, are read again. Both listeners serve what changed without a restart, and a new key is handed on.
 * What is served afterwards; after a failure, the one from before, so that all of it is tried again the next day.
 */
/**
 * The last of a shutdown: every call drained, then the listeners closed together, each bounded, and the database
 * once, well before the deadline. A pause step that failed is told after that, never instead of it.
 */
export async function drainThenClose(handle: DatabaseHandle, listeners: readonly FastifyInstance[]) {
  const drained = await handle.restore.shutdown().then(
    () => null,
    (error: unknown) => ({ error }),
  );
  await Promise.all(listeners.map((listener) => closeWithin(listener)));
  handle.close();
  if (drained !== null) throw drained.error;
}

export function renewWhenDue(
  config: ControlPlaneConfig,
  servers: readonly FastifyInstance[],
  served: ServerCertificate,
  newKey: (pin: string) => void,
  now: number,
): ServerCertificate {
  try {
    const { certificate } = serverCertificate(config, now);
    const listeners = servers.map((server) => server.server as unknown as TlsServer);
    if (!serveRenewed(listeners, served, certificate)) return served;
    const keyChanged = certificate.pin !== served.pin;
    if (keyChanged) newKey(certificate.pin);
    log(renewalMessage(config, keyChanged));
    return certificate;
  } catch (error) {
    log(TLS_MESSAGES.renewFailed(describeError(error)));
    return served;
  }
}

/** Runs each part in turn: one that throws is told to `failed`, and the parts after it run all the same. */
export function eachApart(parts: readonly (() => unknown)[], failed: (error: unknown) => void) {
  for (const part of parts) {
    try {
      part();
    } catch (error) {
      failed(error);
    }
  }
}

/**
 * Between the detectors' passes, a host's report or a job that changed something has `look` run within seconds; what
 * comes together is looked at once. The function it gives stops it.
 */
export function lookSoonAfterChanges(live: Pick<LiveEvents, "subscribe">, look: () => void): () => void {
  let soonTimer: NodeJS.Timeout | undefined;
  const stopListening = live.subscribe((event) => {
    // What a running job wrote changes nothing tasks are opened from.
    const changed =
      (event.kind === LIVE_EVENT.job && event.output !== true) ||
      (event.kind === LIVE_EVENT.inventory && event.changed);
    if (!changed) return;
    soonTimer ??= setTimeout(() => {
      soonTimer = undefined;
      look();
    }, DETECTOR_SOON_MILLISECONDS);
  });
  return () => {
    stopListening();
    clearTimeout(soonTimer);
  };
}

/** Whatever the previous process left half-done has no process behind it any more. */
async function recoverFromRestart(
  services: ControlPlaneServices,
  databaseHandle: DatabaseHandle,
  dataDirectory: string,
  auditLog: AuditLog,
  now: number,
) {
  // Before anything else looks at this data: an update that went back took the record of what its hosts were asked
  // with it, so none of that may be handed out again.
  const rollback = await settleSelfUpdateRollback(
    databaseHandle,
    new SelfUpdateOutcomeFile(dataDirectory),
    auditLog,
    now,
  );
  if (rollback !== null && "heldFor" in rollback) {
    services.dispatchHold.hold(rollback.heldFor);
    log(COMMAND_MESSAGES.dispatchHeld(rollback.heldFor));
  }
  if (rollback !== null && "cancelledIncidents" in rollback) {
    log(COMMAND_MESSAGES.selfUpdateRollbackSettled(rollback.cancelledIncidents));
  }
  const cancelled = services.incidentsService.cancelInterrupted();
  const finished = services.replayService.finishInterrupted();
  services.applicationBackups.endInterrupted();
  await services.restoreService.clearPending();
  if (cancelled > 0 || finished > 0) {
    log(COMMAND_MESSAGES.recovered(cancelled, finished));
  }
}

/**
 * The database, opened only once it can say whose it is: a new one gets its one person, and an older one with more
 * people keeps only its owner able to sign in.
 */
export async function openOwnedDatabase(
  databasePath: string,
  log: (line: string) => void,
  clock: () => number,
  auditLogOf: (handle: DatabaseHandle) => AuditLog = (handle) => new AuditLog(handle),
): Promise<{ databaseHandle: DatabaseHandle; auditLog: AuditLog }> {
  assertOwnerClear(databasePath);
  const databaseHandle = new DatabaseHandle(databasePath);
  const auditLog = auditLogOf(databaseHandle);
  await ensureFirstAdmin(databaseHandle, auditLog, ADMIN_USERNAME, log, clock);
  const keptOut = keepOneOwner(databaseHandle, auditLog);
  if (keptOut.length > 0) log(SINGLE_OWNER_MESSAGES.kept(keptOut));
  return { databaseHandle, auditLog };
}

export async function runControlPlane(): Promise<number> {
  // The one clock this process runs on: everything below reads the time from it.
  const clock = Date.now;
  const config = loadControlPlaneConfig(process.env);
  const passphrase = ensureBackupPassphrase(config);
  if (passphrase.madeNow) {
    log(BACKUP_PASSPHRASE_MESSAGES.made);
  }
  const { certificate, issued } = serverCertificate(config, clock());
  if (issued) {
    log(TLS_MESSAGES.created);
  }
  if (isPlainHttp(config.ollama.url)) {
    log(PLAIN_HTTP_MESSAGES.ollama);
  }
  clearRestoreLeftover(config.dataDirectory, databasePathIn(config.dataDirectory));
  const { databaseHandle, auditLog } = await openOwnedDatabase(databasePathIn(config.dataDirectory), log, clock);
  const services = createControlPlaneServices(databaseHandle, auditLog, {
    ollama: config.ollama,
    backups: { ...config, backupPassphrase: passphrase.passphrase },
    generatedBackupPassphrase: passphrase.generated ? passphrase.passphrase : null,
    integrations: { gotify: config.gotify, ntfy: config.ntfy, homeAssistant: config.homeAssistant },
    trustedProxyAddresses: config.trustedProxyAddresses,
    publicBaseUrl: config.publicBaseUrl,
    runners: { pin: certificate.pin, image: config.autohealImage },
    environment: process.env,
    clock,
  });
  await recoverFromRestart(services, databaseHandle, config.dataDirectory, auditLog, clock());
  // With the Docker socket mounted, this machine is looked after from this container: no runner container joins. One
  // that does finds its join code, naming the control plane's key as it is now, in the volume both mount.
  const joinLocalRunner = () => {
    if (isMountPoint(JOIN_DIRECTORY) && !services.localHostRunner.inPlace()) {
      services.hostsService.ensureLocalRunner(JOIN_DIRECTORY);
    }
  };
  joinLocalRunner();
  services.homeAssistant.start();

  const tls = tlsOptionsOf(certificate);
  const userInterface = await buildUserInterfaceServer({
    publicHost: config.publicHost,
    publicOrigin: config.publicOrigin,
    tls,
    services,
    settings: settingsView(config, passphrase),
    webAssetsDirectory: builtWebAssets(),
  });
  const runnerServer = await buildRunnerServer(tls, services);
  const healthServer = buildHealthServer(
    () => isDatabaseReachable(databaseHandle),
    () => services.inventoryService.sshSessions(),
  );
  await userInterface.listen({ host: LISTEN_ALL_ADDRESSES, port: USER_INTERFACE_PORT });
  await runnerServer.listen({ host: LISTEN_ALL_ADDRESSES, port: RUNNER_PORT });
  await healthServer.listen({ host: HEALTH_LISTEN_ADDRESS, port: HEALTH_PORT });
  // Once the runner API listens: their first reports go to it.
  services.embeddedRunners.begin();
  services.localHostRunner.begin();
  log(COMMAND_MESSAGES.listening(LISTENER_NAMES.dashboard, `https://${LISTEN_ALL_ADDRESSES}:${USER_INTERFACE_PORT}`));
  log(COMMAND_MESSAGES.listening(LISTENER_NAMES.runners, `https://${LISTEN_ALL_ADDRESSES}:${RUNNER_PORT}`));
  log(COMMAND_MESSAGES.listening(LISTENER_NAMES.health, HEALTH_URL));

  const logFailure = (error: unknown) => log(describeError(error));
  const scheduled = (work: () => unknown) => {
    if (databaseHandle.restore.busy) return;
    void Promise.resolve()
      .then(() => databaseHandle.restore.run(work))
      .catch(logFailure);
  };

  // Detectors open and close tasks, escalations nothing is left to decide about settle; then Autoheal works its own.
  const detectAndWork = async () => {
    // Jobs a quiet host never answered end first: the tasks they held are handed back before the detectors look.
    services.jobsService.expireStale();
    await services.detectorService.run();
    await services.incidentReconciler.run();
    // Ollama may take its time over a repair: the other work never waits for it.
    void services.repairWorker.run().catch(logFailure);
    await services.autohealWorker.run();
    // Ollama says why work handed to it failed, in its own time.
    void services.failureReporter.run().catch(logFailure);
    // Ollama may take its time over the updates people hold: the problem checks never wait for it.
    void services.autohealWorker.adviseUpdates().catch(logFailure);
    // Each looks after a part of its own: one that fails says so, and stops none of the others.
    eachApart(
      [
        () => services.hostPackages.tick(),
        () => services.hostControl.tick(),
        () => services.embeddedRunners.tick(),
        () => services.localHostRunner.tick(),
        () => services.power.tick(),
        () => void services.jarvis.tick().catch(logFailure),
      ],
      logFailure,
    );
  };
  // Between passes, tasks follow what changed within seconds: the detectors alone, which are quick, so that a slow
  // answer from Ollama in a pass never holds them back.
  const lookAgain = async () => {
    services.jobsService.expireStale();
    await services.detectorService.run();
  };
  let detectorTimer: NodeJS.Timeout | null = null;
  let stopLooking: (() => void) | null = null;
  const detectorStart = setTimeout(() => {
    scheduled(detectAndWork);
    detectorTimer = setInterval(() => scheduled(detectAndWork), DETECTOR_INTERVAL_MILLISECONDS);
    stopLooking = lookSoonAfterChanges(services.live, () => scheduled(lookAgain));
  }, DETECTOR_FIRST_RUN_MILLISECONDS);
  scheduled(() => services.ollamaPool.checkAll());
  const ollamaTimer = setInterval(
    () => scheduled(() => services.ollamaPool.checkAll()),
    OLLAMA_STATUS_INTERVAL_MILLISECONDS,
  );

  services.networkWatch.startLogReceiver();
  scheduled(() => services.networkWatch.tick());
  const networkTimer = setInterval(
    () => scheduled(() => services.networkWatch.tick()),
    NETWORK_WATCH_INTERVAL_MILLISECONDS,
  );
  const probeTimer = setInterval(() => scheduled(() => services.probes.tick()), PROBE_TICK_MILLISECONDS);
  const rebootPlanTimer = setInterval(() => scheduled(() => services.rebootPlans.tick()), REBOOT_PLAN.tickMilliseconds);
  const networkReportTimer = setInterval(
    () => scheduled(() => services.networkReview.weekly()),
    NETWORK_REPORT_CHECK_MILLISECONDS,
  );

  scheduled(() => backupIfDue(services.backupService, clock()));
  const backupTimer = setInterval(
    () => scheduled(() => backupIfDue(services.backupService, clock())),
    BACKUP_SCHEDULE_CHECK_MILLISECONDS,
  );
  const metricsTimer = setInterval(
    () => scheduled(() => services.metricsStore.sweep()),
    METRICS_SWEEP_INTERVAL_MILLISECONDS,
  );
  scheduled(() => services.rollouts.tick());
  const rolloutTimer = setInterval(() => scheduled(() => services.rollouts.tick()), ROLLOUT_TICK_INTERVAL_MILLISECONDS);
  scheduled(() => services.applicationBackups.schedule());
  const applicationBackupTimer = setInterval(
    () => scheduled(() => services.applicationBackups.schedule()),
    BACKUP_SCHEDULE_CHECK_MILLISECONDS,
  );
  scheduled(() => services.notificationDeliveries.tick());
  const notificationTimer = setInterval(
    () => scheduled(() => services.notificationDeliveries.tick()),
    NOTIFICATION_DELIVERY_INTERVAL_MILLISECONDS,
  );
  const terminalTimer = setInterval(
    () => scheduled(() => services.terminals.sweep()),
    TERMINAL_SWEEP_INTERVAL_MILLISECONDS,
  );
  scheduled(() => services.retentionSweep.sweep());
  scheduled(() => services.boardChanges.check());
  const boardTimer = setInterval(() => scheduled(() => services.boardChanges.check()), BOARD_CHANGE_CHECK_MILLISECONDS);
  const retentionTimer = setInterval(
    () => scheduled(() => services.retentionSweep.sweep()),
    RETENTION_SWEEP_INTERVAL_MILLISECONDS,
  );
  let served = certificate;
  // A renewed certificate with a new key: what is handed out from now on names it, as after a restart.
  const newKey = (pin: string) => {
    services.keyChanged(pin);
    joinLocalRunner();
  };
  // Looked at again while nothing is handed out for want of a readable record of the last update.
  const holdTimer = setInterval(() => {
    if (!services.dispatchHold.held) return;
    const looked = services.dispatchHold.recheck(databaseHandle, new SelfUpdateOutcomeFile(config.dataDirectory));
    if (looked.released) log(COMMAND_MESSAGES.dispatchReleased);
    if (looked.restart) log(COMMAND_MESSAGES.dispatchHeldForRestart);
  }, SELF_UPDATE.dispatchHoldCheckMilliseconds);
  const renewTimer = setInterval(
    () =>
      scheduled(() => {
        served = renewWhenDue(config, [userInterface, runnerServer], served, newKey, clock());
      }),
    TLS_RENEW_CHECK_MILLISECONDS,
  );

  return untilShutdown(async () => {
    // First: the services stopped below refuse every call while a restore holds the database.
    await databaseHandle.restore.endRestores();
    clearTimeout(detectorStart);
    clearInterval(detectorTimer ?? undefined);
    stopLooking?.();
    clearInterval(ollamaTimer);
    clearInterval(networkTimer);
    clearInterval(probeTimer);
    clearInterval(rebootPlanTimer);
    services.probes.stop();
    clearInterval(networkReportTimer);
    services.networkWatch.stopLogReceiver();
    clearInterval(backupTimer);
    clearInterval(terminalTimer);
    clearInterval(notificationTimer);
    clearInterval(rolloutTimer);
    clearInterval(applicationBackupTimer);
    clearInterval(metricsTimer);
    clearInterval(retentionTimer);
    clearInterval(boardTimer);
    clearInterval(renewTimer);
    clearInterval(holdTimer);
    // Their last reports still reach the runner API, which closes below.
    await services.embeddedRunners.stop();
    await services.localHostRunner.stop();
    // This also closes streams/interactive relays, cancels model work and blocks both APIs.
    // The same coordinator already owns every service method and admitted request.
    await drainThenClose(databaseHandle, [userInterface, runnerServer, healthServer]);
  });
}
