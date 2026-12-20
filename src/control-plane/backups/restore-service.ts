import { RestoreJournal, type RestoreRecord } from "./restore-journal.js";
import { settleDispatchedWork } from "./settle-dispatched-work.js";
import { describeError } from "../../shared/errors.js";
import { log } from "../../shared/log.js";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { API_ERRORS, type RestorePreviewView, type RestoreResultView } from "../../shared/api.js";
import {
  ACTOR_SYSTEM,
  AUDIT_ACTIONS,
  BACKUP_ORIGIN,
  HOST_STATUS_ACTIVE,
  IN_MEMORY_DATABASE,
  INTEGRITY_OK,
  JOB_CANCELLED_BY_RESTORE,
  JOB_STATUS,
  RESTORE_JOURNAL_FILE,
  RESTORE_MESSAGES,
  RESTORE_PENDING_MILLISECONDS,
  RESTORE_PHASE,
  RESTORE_REQUIRED_TABLES,
  RESTORE_SOURCE,
  RESTORE_SUFFIX,
  ROLLBACK_SUFFIX,
  SQLITE_SIDE_FILES,
  SYSTEM_ACTOR_LABEL,
  TARGET_BACKUP,
  WORK_ITEM_STATUS,
  UPDATE_RUN_STATUS,
} from "../../shared/constants.js";
import type { Actor, AuditLog } from "../audit/audit-log.js";
import { openReadOnly, type DatabaseHandle } from "../database/connection.js";
import { LATEST_SCHEMA_VERSION } from "../database/migrations/index.js";
import { jobs, sessions, workItems, stackRestarts } from "../database/schema.js";
import { SecretBox } from "../database/secret-box.js";
import { sealStoredSecrets, unreadableSecrets } from "../database/stored-secrets.js";
import { keepOneOwner, ownerOf, ownerOfFile } from "../auth/single-owner.js";
import { DomainError } from "../domain-error.js";
import { decryptToFile } from "./backup-crypto.js";
import { inspectSnapshot, type BackupService } from "./backup-service.js";

type Source = typeof RESTORE_SOURCE.stored | typeof RESTORE_SOURCE.uploaded;

interface PendingRestore {
  preview: RestorePreviewView;
  snapshotPath: string;
  preparedBy: string;
}

/**
 * Decrypt and check a backup, from its file or an upload already in memory, into the snapshot a piece at a time;
 * refuse anything that is not a healthy Autoheal database we can run.
 */
async function validatedSnapshot(
  encrypted: string | Uint8Array,
  passphrase: string,
  secretBox: SecretBox,
  snapshotPath: string,
) {
  await decryptToFile(encrypted, snapshotPath, passphrase).catch(() => {
    throw new DomainError(API_ERRORS.backupUnreadable);
  });
  try {
    const { integrity, schemaVersion } = inspectSnapshot(snapshotPath);
    const tables = readTableNames(snapshotPath);
    const looksLikeAutoheal = integrity === INTEGRITY_OK && RESTORE_REQUIRED_TABLES.every((table) => tables.has(table));
    if (!looksLikeAutoheal) {
      throw new DomainError(API_ERRORS.notAutohealDatabase);
    }
    if (schemaVersion > LATEST_SCHEMA_VERSION) {
      throw new DomainError(API_ERRORS.backupTooNew);
    }
    // Restoring it would bring back sign-in codes nobody can check and tokens nothing can send with.
    if (unreadableSecretsIn(snapshotPath, secretBox) > 0) {
      throw new DomainError(API_ERRORS.backupSecretsUnreadable);
    }
    // Autoheal is one person's: a backup that cannot say whose it is would not know who may sign in.
    if (ownerOfFile(snapshotPath).kind === "unclear") {
      throw new DomainError(API_ERRORS.backupOwnerUnclear);
    }
    return schemaVersion;
  } catch (error) {
    await rm(snapshotPath, { force: true });
    throw error instanceof DomainError ? error : new DomainError(API_ERRORS.notAutohealDatabase);
  }
}

function readTableNames(path: string): Set<string> {
  const sqlite = openReadOnly(path);
  try {
    const rows = sqlite.prepare("select name from sqlite_master where type = 'table'").all() as { name: string }[];
    return new Set(rows.map((row) => row.name));
  } finally {
    sqlite.close();
  }
}

function unreadableSecretsIn(path: string, secretBox: SecretBox): number {
  const sqlite = openReadOnly(path);
  try {
    return unreadableSecrets(sqlite, secretBox);
  } finally {
    sqlite.close();
  }
}

/**
 * After any restore: nothing approved or asked for before it may run, a replay or an Autoheal run
 * that was mid-flight in the restored data has no process behind it, and everyone signs in again.
 */
function applicationWorkInFlight(handle: DatabaseHandle) {
  return handle.sqlite
    .prepare(
      "SELECT id,host_id AS hostId,operation,artifact_id AS artifactId,safety_artifact_id AS safetyArtifactId FROM application_backup_runs WHERE status IN ('running','recovery-required')",
    )
    .all();
}

function settleAfterRestore(
  databaseHandle: DatabaseHandle,
  secretBox: SecretBox,
  auditLog: AuditLog,
  now: number,
): number {
  // An older backup brings its secrets back in plain text: they are sealed before anything reads them.
  sealStoredSecrets(databaseHandle.sqlite, secretBox);
  const cancelledIncidents = settleDispatchedWork(databaseHandle, now, JOB_CANCELLED_BY_RESTORE);
  // A backup is from another day: its schedules and everyone's sessions belong to that day, not this one.
  databaseHandle.sqlite
    .prepare(
      "UPDATE application_backup_plans SET enabled=0,next_due_at=NULL,revision=revision+1,updated_at=? WHERE enabled<>0 OR next_due_at IS NOT NULL",
    )
    .run(now);
  databaseHandle.database.delete(sessions).run();
  // An older backup may hold people from before Autoheal was one person's: its owner alone signs in.
  keepOneOwner(databaseHandle, auditLog);
  return cancelledIncidents;
}

/**
 * Restoring is two steps: prepare (decrypt, check, show what would come back) and confirm
 * (safety backup, swap, clean up). Authenticity comes from age's passphrase mode: a file that
 * decrypts was made with this passphrase.
 */
export class RestoreService {
  private get journal() {
    return new RestoreJournal(dirname(this.backups.temporaryDirectory));
  }
  private readonly pending = new Map<string, PendingRestore>();

  constructor(
    private readonly databaseHandle: DatabaseHandle,
    private readonly auditLog: AuditLog,
    private readonly backups: BackupService,
    private readonly passphrase: string,
    private readonly secretBox: SecretBox,
    private readonly clock: () => number = Date.now,
  ) {}

  async prepareStored(actor: Actor, fileName: string): Promise<RestorePreviewView> {
    return this.prepare(actor, await this.backups.pathOf(fileName), RESTORE_SOURCE.stored, fileName);
  }

  prepareUploaded(actor: Actor, encrypted: Uint8Array): Promise<RestorePreviewView> {
    return this.prepare(actor, encrypted, RESTORE_SOURCE.uploaded, null);
  }

  async cancel(actor: Actor, restoreId: string) {
    const pending = this.takePending(actor, restoreId);
    await rm(pending.snapshotPath, { force: true });
  }

  async confirm(actor: Actor, restoreId: string): Promise<RestoreResultView> {
    return this.databaseHandle.restore.exclusive(async () => {
      const pending = this.takePending(actor, restoreId);
      const rollbackPath = `${this.databaseHandle.path}${ROLLBACK_SUFFIX}`;
      this.journal.assertClean();
      const record: RestoreRecord = {
        version: 1,
        restoreId,
        phase: RESTORE_PHASE.safetyBackup,
        databasePath: this.databaseHandle.path,
        snapshotPath: pending.snapshotPath,
        rollbackPath,
        safetyBackup: null,
      };
      const { safety, dispatched } = await this.readyToSwap(actor, record).catch(async (error: unknown) => {
        await this.abandon(record);
        throw error;
      });
      let swapped = false;
      let cancelledIncidents: number;
      try {
        record.phase = RESTORE_PHASE.swapping;
        this.journal.save(record);
        this.databaseHandle.swapFile(pending.snapshotPath, rollbackPath);
        swapped = true;
        record.phase = RESTORE_PHASE.settling;
        this.journal.save(record);
        cancelledIncidents = this.databaseHandle.database.transaction(() =>
          settleAfterRestore(this.databaseHandle, this.secretBox, this.auditLog, this.clock()),
        );
        if (this.databaseHandle.sqlite.pragma("integrity_check", { simple: true }) !== INTEGRITY_OK)
          throw new Error(RESTORE_MESSAGES.integrityFailed);
        this.databaseHandle.restore.reconcile();
        this.auditLog.recordUserAction(
          actor,
          AUDIT_ACTIONS.restoreCompleted,
          { kind: TARGET_BACKUP, id: pending.preview.fileName ?? pending.preview.source },
          {
            source: pending.preview.source,
            schemaVersion: pending.preview.schemaVersion,
            safetyBackup: safety.fileName,
            cancelledIncidents,
            ...dispatched,
          },
        );
      } catch (error) {
        if (swapped) this.databaseHandle.restorePrevious(rollbackPath);
        // Closed, the swap failed and the previous database could not go back: its record and its copy are needed yet.
        if (this.databaseHandle.isOpen) await this.abandon(record);
        this.databaseHandle.restore.reconcile();
        throw error;
      } finally {
        await rm(pending.snapshotPath, { force: true }).catch((error: unknown) =>
          log(`Restore snapshot cleanup: ${describeError(error)}`),
        );
      }
      await this.conclude(record);
      await this.clearPending().catch((error: unknown) => log(`Restore preview cleanup: ${describeError(error)}`));
      return { safetyBackup: safety.fileName, cancelledIncidents };
    });
  }

  /**
   * Everything a restore does before it swaps the database: its record, a safety backup, a copy of the live database to
   * go back to, and the names of the work already handed to hosts. None of it changes the live database.
   */
  private async readyToSwap(actor: Actor, record: RestoreRecord) {
    this.journal.save(record);
    const safety = await this.backups.create(BACKUP_ORIGIN.preRestore, actor);
    record.safetyBackup = safety.fileName;
    record.phase = RESTORE_PHASE.retainingPrevious;
    this.journal.save(record);
    await rm(record.rollbackPath, { force: true });
    this.databaseHandle.sqlite.prepare("VACUUM INTO ?").run(record.rollbackPath);
    return { safety, dispatched: this.dispatchedWork() };
  }

  /** The snapshot cannot cancel host processes already dispatched. Retain their identities in the restored audit. */
  private dispatchedWork() {
    const runningJobs = this.databaseHandle.database
      .select({ id: jobs.id, hostId: jobs.hostId })
      .from(jobs)
      .where(eq(jobs.status, JOB_STATUS.delivered))
      .all();
    const runningWork = this.databaseHandle.database
      .select({ id: workItems.id, hostId: workItems.hostId })
      .from(workItems)
      .where(eq(workItems.status, WORK_ITEM_STATUS.delivered))
      .all();
    const runningApplicationBackups = applicationWorkInFlight(this.databaseHandle);
    // Those the restored file does not know of would otherwise leave no trace.
    const runningStackRestarts = this.databaseHandle.database
      .select({ id: stackRestarts.id, hostId: stackRestarts.hostId, stack: stackRestarts.stack })
      .from(stackRestarts)
      .where(eq(stackRestarts.status, UPDATE_RUN_STATUS.running))
      .all();
    return { runningJobs, runningWork, runningApplicationBackups, runningStackRestarts };
  }

  /**
   * A restore that failed with the live database as it was, never moved or put back: nothing is left to recover. Its
   * record goes first: left behind, it refused every later restore and the next start, over a failure as passing as a
   * full disk. The snapshot goes too, and whatever was copied to go back to, which is as big as the database.
   */
  private async abandon(record: RestoreRecord) {
    this.removeRecord();
    await this.removeFile(record.snapshotPath);
    await this.removeFile(record.rollbackPath);
  }

  /**
   * A restore that is done: its database is settled, checked and in use, and nothing that fails from here on makes it
   * a failed one. Only now is the copy of the previous database no longer needed. Noting that it is done comes first,
   * so that a start after a power cut clears what is left. Where that cannot be noted, for want of room say, the record
   * still speaks of the swap and would refuse the next start: it goes at once, before the copy. That needs no room.
   */
  private async conclude(record: RestoreRecord) {
    try {
      this.journal.save({ ...record, phase: RESTORE_PHASE.committed });
    } catch (error) {
      log(RESTORE_MESSAGES.doneNotNoted(describeError(error)));
      this.removeRecord();
    }
    await this.removeFile(record.rollbackPath);
    this.removeRecord();
  }

  private removeRecord() {
    try {
      this.journal.discard();
    } catch (error) {
      log(RESTORE_MESSAGES.leftoverKept(RESTORE_JOURNAL_FILE, describeError(error)));
    }
  }

  private async removeFile(path: string) {
    await rm(path, { force: true }).catch((error: unknown) =>
      log(RESTORE_MESSAGES.leftoverKept(path, describeError(error))),
    );
  }

  /** Remove every leftover of an unfinished restore, e.g. after the process was restarted. */
  async clearPending() {
    this.journal.assertClean();
    for (const [restoreId, pending] of this.pending) {
      this.pending.delete(restoreId);
      await rm(pending.snapshotPath, { force: true });
    }
    await rm(this.backups.temporaryDirectory, { recursive: true, force: true });
  }

  private async prepare(actor: Actor, encrypted: string | Uint8Array, source: Source, fileName: string | null) {
    await mkdir(this.backups.temporaryDirectory, { recursive: true });
    // One restore in preparation per person: a new one replaces the previous, so nothing piles up.
    await this.forgetExpired((pending) => pending.preparedBy === actor.userId);
    const restoreId = randomUUID();
    const snapshotPath = join(this.backups.temporaryDirectory, `${restoreId}${RESTORE_SUFFIX}`);
    const schemaVersion = await validatedSnapshot(encrypted, this.passphrase, this.secretBox, snapshotPath);
    const preview: RestorePreviewView = {
      restoreId,
      source,
      fileName,
      schemaVersion,
      ...this.compare(snapshotPath),
      expiresAt: this.clock() + RESTORE_PENDING_MILLISECONDS,
    };
    this.pending.set(restoreId, { preview, snapshotPath, preparedBy: actor.userId });
    this.auditLog.recordUserAction(
      actor,
      AUDIT_ACTIONS.restorePrepared,
      { kind: TARGET_BACKUP, id: fileName ?? source },
      {
        schemaVersion,
      },
    );
    return preview;
  }

  /** What would come back that is gone or switched off now: people should know before confirming. */
  private compare(snapshotPath: string) {
    const backup = openReadOnly(snapshotPath);
    try {
      const live = this.databaseHandle.sqlite;
      const rows = <Row>(database: Database.Database, sql: string) => database.prepare(sql).all() as Row[];
      const count = (sql: string) => (backup.prepare(sql).get() as { total: number }).total;
      const tables = readTableNames(snapshotPath);
      const countIfPresent = (table: string) =>
        tables.has(table) ? count(`select count(*) as total from ${table}`) : 0;
      const backupOwner = ownerOf(backup);
      const liveOwner = ownerOf(live);
      const sameOwner =
        backupOwner.kind === "owner" && liveOwner.kind === "owner" && backupOwner.person.id === liveOwner.person.id;
      const liveHosts = new Map(
        rows<{ label: string; status: string }>(live, "select label, status from hosts").map((host) => [
          host.label,
          host.status,
        ]),
      );
      const backupHosts = tables.has("hosts")
        ? rows<{ label: string; status: string }>(backup, "select label, status from hosts")
        : [];
      const dataAsOf = tables.has("audit_events")
        ? (backup.prepare("select max(occurred_at) as latest from audit_events").get() as { latest: number | null })
            .latest
        : null;
      return {
        dataAsOf,
        counts: {
          hosts: backupHosts.length,
          incidents: countIfPresent("incidents"),
          runbooks: countIfPresent("runbooks"),
        },
        owner: backupOwner.kind === "owner" ? backupOwner.person.username : null,
        ownerChanges: !sameOwner,
        hostsRestored: backupHosts
          .filter((host) => host.status === HOST_STATUS_ACTIVE && liveHosts.get(host.label) !== HOST_STATUS_ACTIVE)
          .map((host) => host.label),
      };
    } finally {
      backup.close();
    }
  }

  private takePending(actor: Actor, restoreId: string): PendingRestore {
    const pending = this.pending.get(restoreId);
    const usable =
      pending !== undefined && pending.preparedBy === actor.userId && pending.preview.expiresAt > this.clock();
    if (!usable) {
      throw new DomainError(API_ERRORS.restoreNotFound);
    }
    this.pending.delete(restoreId);
    return pending;
  }

  private async forgetExpired(alsoDrop: (pending: PendingRestore) => boolean = () => false) {
    const now = this.clock();
    for (const [restoreId, pending] of this.pending) {
      if (pending.preview.expiresAt <= now || alsoDrop(pending)) {
        this.pending.delete(restoreId);
        await rm(pending.snapshotPath, { force: true });
      }
    }
  }
}

/**
 * At a start, before the database is opened for use. A restore cut short where it leaves nothing to recover, before
 * its swap began or after all of it was done, has only its record left: that goes, once the live database reads as
 * sound. A record from the swap itself stops the start, as it always did.
 */
export function clearRestoreLeftover(dataDirectory: string, databasePath: string) {
  const databaseIsSound = () => {
    try {
      return inspectSnapshot(databasePath).integrity === INTEGRITY_OK;
    } catch {
      return false;
    }
  };
  const phase = new RestoreJournal(dataDirectory).clearWhatNeedsNoRecovery(databasePath, databaseIsSound);
  if (phase !== null) log(RESTORE_MESSAGES.leftoverCleared(phase));
}

// What an offline restore names the database it set aside, before the time it did so.
const setAsidePrefix = (database: string) => `${database}${ROLLBACK_SUFFIX}-`;
const DIGITS = /^\d+$/;

/** When an offline restore set this file aside, the database or one of its side files, or null if it did not. */
function setAsideAt(name: string, prefix: string): number | null {
  if (!name.startsWith(prefix)) return null;
  const rest = name.slice(prefix.length);
  const sideFile = SQLITE_SIDE_FILES.find((suffix) => rest.endsWith(suffix)) ?? "";
  const time = rest.slice(0, rest.length - sideFile.length);
  return DIGITS.test(time) ? Number(time) : null;
}

/**
 * Deletes the databases offline restores set aside before the cutoff, side files and all, and says how many. An online
 * restore's own copy has no time in its name: its journal looks after it.
 */
export function forgetSetAsideDatabases(databasePath: string, cutoff: number): number {
  if (databasePath === IN_MEMORY_DATABASE) return 0;
  const folder = dirname(databasePath);
  const prefix = setAsidePrefix(basename(databasePath));
  const forgotten = new Set<number>();
  try {
    for (const name of readdirSync(folder)) {
      const at = setAsideAt(name, prefix);
      if (at === null || at >= cutoff) continue;
      rmSync(join(folder, name), { force: true });
      forgotten.add(at);
    }
  } catch (error) {
    log(RESTORE_MESSAGES.setAsideCleanupFailed(describeError(error)));
  }
  return forgotten.size;
}

/** Where a database set aside now goes: under this moment, or the next one that no other took. */
function setAsideName(databasePath: string, now: number): string {
  const prefix = setAsidePrefix(databasePath);
  let at = now;
  while (existsSync(`${prefix}${at}`)) at += 1;
  return `${prefix}${at}`;
}

// With its write-ahead log, or SQLite would replay that into the file that takes its place.
const moveDatabase = (from: string, to: string) =>
  Promise.all(
    ["", ...SQLITE_SIDE_FILES].map((suffix) => rename(`${from}${suffix}`, `${to}${suffix}`).catch(() => undefined)),
  );

/**
 * After a command-line restore: the record an online one left when it was cut short. Whatever it says is about a
 * database that is no longer in place, and it would refuse the very start this restore was run for. The copy that one
 * made of the database from before it may still be wanted, so it is set aside like the database just replaced.
 */
async function clearInterruptedRestore(dataDirectory: string, databasePath: string, now: number) {
  const journal = new RestoreJournal(dataDirectory);
  if (!journal.exists()) return;
  journal.discard();
  const copyKeptAt = setAsideName(databasePath, now);
  await moveDatabase(`${databasePath}${ROLLBACK_SUFFIX}`, copyKeptAt);
  log(RESTORE_MESSAGES.interruptedCleared(existsSync(copyKeptAt) ? copyKeptAt : null));
}

/** The command-line path, for when the dashboard cannot start: no live database is needed. */
export async function restoreOffline(
  databaseHandleFactory: () => DatabaseHandle,
  auditLogFactory: (handle: DatabaseHandle) => AuditLog,
  settings: { databasePath: string; temporaryDirectory: string; passphrase: string },
  backupPath: string,
  now: number,
): Promise<{ schemaVersion: number; cancelledIncidents: number; previousKeptAt: string }> {
  await mkdir(settings.temporaryDirectory, { recursive: true });
  const secretBox = SecretBox.fromPassphrase(settings.passphrase);
  const snapshotPath = join(settings.temporaryDirectory, `${randomUUID()}${RESTORE_SUFFIX}`);
  const schemaVersion = await validatedSnapshot(backupPath, settings.passphrase, secretBox, snapshotPath);
  const previousKeptAt = setAsideName(settings.databasePath, now);
  await moveDatabase(settings.databasePath, previousKeptAt);
  await rename(snapshotPath, settings.databasePath);
  let handle: DatabaseHandle;
  try {
    handle = databaseHandleFactory();
  } catch (error) {
    // The restored file would not open: put the previous database back exactly as it was.
    await rm(settings.databasePath, { force: true });
    await moveDatabase(previousKeptAt, settings.databasePath);
    throw error;
  }
  let cancelledIncidents: number;
  try {
    const snapshotApplicationBackups = applicationWorkInFlight(handle);
    const auditLog = auditLogFactory(handle);
    cancelledIncidents = handle.database.transaction(() => settleAfterRestore(handle, secretBox, auditLog, now));
    auditLog.record({
      actorKind: ACTOR_SYSTEM,
      actorLabel: SYSTEM_ACTOR_LABEL,
      action: AUDIT_ACTIONS.restoreCompleted,
      targetKind: TARGET_BACKUP,
      targetId: RESTORE_SOURCE.commandLine,
      details: { source: RESTORE_SOURCE.commandLine, schemaVersion, cancelledIncidents, snapshotApplicationBackups },
    });
  } finally {
    handle.close();
  }
  // Closing it put all of it on the disk: until then that record is what keeps a half-settled database from a start.
  await clearInterruptedRestore(dirname(settings.temporaryDirectory), settings.databasePath, now);
  return { schemaVersion, cancelledIncidents, previousKeptAt };
}
