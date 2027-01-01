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
  FILE_ABSENT,
  HOST_STATUS_ACTIVE,
  HOST_STATUS_REVOKED,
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
  SQLITE_WAL_SUFFIX,
  SYSTEM_ACTOR_LABEL,
  TARGET_BACKUP,
  WORK_ITEM_STATUS,
  UPDATE_RUN_STATUS,
} from "../../shared/constants.js";
import type { Actor, AuditLog } from "../audit/audit-log.js";
import { DatabaseHandle, openReadOnly } from "../database/connection.js";
import { LATEST_SCHEMA_VERSION } from "../database/migrations/index.js";
import { hosts, jobs, sessions, users, widgetKeys, workItems, stackRestarts } from "../database/schema.js";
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
    const unreadable = await unreadableSecretsIn(snapshotPath, secretBox, passphrase);
    if (unreadable.length > 0) {
      throw new DomainError(API_ERRORS.backupSecretsUnreadable, { kinds: unreadable });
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

async function unreadableSecretsIn(path: string, secretBox: SecretBox, passphrase: string) {
  const sqlite = openReadOnly(path);
  try {
    return await unreadableSecrets(sqlite, secretBox, passphrase);
  } finally {
    sqlite.close();
  }
}

/**
 * What lets a runner in as its host: a restore keeps these as they are now, not as the backup has them. With the
 * token's hash goes the sealed token the control plane itself runs a host's runner with, over SSH or in place.
 */
type RunnerCredentials = Pick<
  typeof hosts.$inferSelect,
  | "id"
  | "label"
  | "tokenHash"
  | "tokenHint"
  | "sshRunnerToken"
  | "joinCodeHash"
  | "joinCodeExpiresAt"
  | "status"
  | "revokedAt"
>;

type ReadOnlyKey = typeof widgetKeys.$inferSelect;

/** Who may get in without signing in, as the replaced database has them: each host's runner, and each read-only key. */
interface KeptAccess {
  runners: RunnerCredentials[];
  keys: ReadOnlyKey[];
}

function accessIn(sqlite: Database.Database): KeptAccess {
  const runners = sqlite
    .prepare(
      "SELECT id,label,token_hash AS tokenHash,token_hint AS tokenHint,ssh_runner_token AS sshRunnerToken,join_code_hash AS joinCodeHash,join_code_expires_at AS joinCodeExpiresAt,status,revoked_at AS revokedAt FROM hosts",
    )
    .all() as RunnerCredentials[];
  const keys = sqlite
    .prepare(
      "SELECT id,name,key_hash AS keyHash,key_hint AS keyHint,created_by AS createdBy,created_at AS createdAt,last_used_at AS lastUsedAt,revoked_at AS revokedAt,scope FROM widget_keys",
    )
    .all() as ReadOnlyKey[];
  return { runners, keys };
}

/**
 * Every read-only key the replaced database knows comes back as it has it, of every scope, Jarvis's included: one
 * revoked since the backup stays revoked, and one made since still works. One only the backup has, as from another
 * installation, stays as the backup says. Its maker is kept where the backup has them.
 */
function keepCurrentKeys(databaseHandle: DatabaseHandle, current: readonly ReadOnlyKey[]) {
  const people = new Set(
    databaseHandle.database
      .select({ id: users.id })
      .from(users)
      .all()
      .map(({ id }) => id),
  );
  for (const key of current) {
    const createdBy = key.createdBy !== null && people.has(key.createdBy) ? key.createdBy : null;
    const kept = { ...key, createdBy };
    databaseHandle.database
      .insert(widgetKeys)
      .values(kept)
      .onConflictDoUpdate({ target: widgetKeys.id, set: kept })
      .run();
  }
}

/**
 * The backup's hosts come back, but not who may act as one: each host the replaced database knows keeps its runner's
 * token, its join code and whether it is revoked as that has them, so a token taken back since stays taken back. One
 * it does not know, as when moving to another machine, keeps what the backup says.
 */
function keepCurrentCredentials(databaseHandle: DatabaseHandle, current: readonly RunnerCredentials[]) {
  for (const { id, label, ...credentials } of current) {
    // Its name freed, as revoking frees it, so a new host can take it.
    const freedName = credentials.status === HOST_STATUS_REVOKED ? { label } : {};
    databaseHandle.database
      .update(hosts)
      .set({ ...credentials, ...freedName })
      .where(eq(hosts.id, id))
      .run();
  }
}

/**
 * After any restore: nothing approved or asked for before it may run, a replay or an Autoheal run
 * that was mid-flight in the restored data has no process behind it, everyone signs in again, and a
 * runner gets in only as it may now.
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
  current: KeptAccess,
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
  keepCurrentCredentials(databaseHandle, current.runners);
  keepCurrentKeys(databaseHandle, current.keys);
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
  // Each person's latest restore review asked for: one asked before it, ready after it, is not kept.
  private readonly turns = new Map<string, number>();
  // The stored backup a confirmed restore is from, while it is carried out.
  private restoringFrom: string | null = null;

  constructor(
    private readonly databaseHandle: DatabaseHandle,
    private readonly auditLog: AuditLog,
    private readonly backups: BackupService,
    private readonly passphrase: string,
    private readonly secretBox: SecretBox,
    private readonly clock: () => number = Date.now,
  ) {
    // A backup under review, or being restored, stays: its own safety backup must not prune the file it restores.
    backups.keepWhileUsed(() => [
      ...[...this.pending.values()].flatMap(({ preview }) => (preview.fileName === null ? [] : [preview.fileName])),
      ...(this.restoringFrom === null ? [] : [this.restoringFrom]),
    ]);
  }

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
      this.restoringFrom = pending.preview.fileName;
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
      const { safety, dispatched, credentials } = await this.readyToSwap(actor, record)
        .catch(async (error: unknown) => {
          await this.abandon(record);
          throw error;
        })
        // Its safety backup is the one backup made meanwhile: only that pruning had to pass the file over.
        .finally(() => {
          this.restoringFrom = null;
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
          settleAfterRestore(this.databaseHandle, this.secretBox, this.auditLog, this.clock(), credentials),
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
   * go back to, the names of the work already handed to hosts, and who may act as each host now. None of it changes
   * the live database.
   */
  private async readyToSwap(actor: Actor, record: RestoreRecord) {
    this.journal.save(record);
    const safety = await this.backups.create(BACKUP_ORIGIN.preRestore, actor);
    record.safetyBackup = safety.fileName;
    record.phase = RESTORE_PHASE.retainingPrevious;
    this.journal.save(record);
    await rm(record.rollbackPath, { force: true });
    this.databaseHandle.sqlite.prepare("VACUUM INTO ?").run(record.rollbackPath);
    return { safety, dispatched: this.dispatchedWork(), credentials: accessIn(this.databaseHandle.sqlite) };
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
    await this.forgetExpired();
    const turn = (this.turns.get(actor.userId) ?? 0) + 1;
    this.turns.set(actor.userId, turn);
    const restoreId = randomUUID();
    const snapshotPath = join(this.backups.temporaryDirectory, `${restoreId}${RESTORE_SUFFIX}`);
    const schemaVersion = await validatedSnapshot(encrypted, this.passphrase, this.secretBox, snapshotPath);
    if (this.turns.get(actor.userId) !== turn) {
      await rm(snapshotPath, { force: true });
      throw new DomainError(API_ERRORS.restoreSuperseded);
    }
    // One restore in preparation per person: this one, ready, replaces the one before; one that could not be read
    // leaves it as it was.
    await this.forgetExpired((pending) => pending.preparedBy === actor.userId);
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
      const liveHostIds = new Set(rows<{ id: string }>(live, "select id from hosts").map(({ id }) => id));
      const backupHosts = tables.has("hosts")
        ? rows<{ id: string; label: string; status: string }>(backup, "select id, label, status from hosts")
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
        // A host this installation knows keeps who may act as it now: only the others' runners get in with the backup's.
        hostsRestored: backupHosts
          .filter((host) => host.status === HOST_STATUS_ACTIVE && !liveHostIds.has(host.id))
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

const DATABASE_FILES = ["", ...SQLITE_SIDE_FILES] as const;

/** Where a database set aside now goes: under this moment, or the next one that no other took, side files and all. */
function setAsideName(databasePath: string, now: number): string {
  const prefix = setAsidePrefix(databasePath);
  const taken = (at: number) => DATABASE_FILES.some((suffix) => existsSync(`${prefix}${at}${suffix}`));
  let at = now;
  while (taken(at)) at += 1;
  return `${prefix}${at}`;
}

/** Moves one file and says whether there was one: only a file that is not there may be passed over. */
async function movedIfThere(from: string, to: string): Promise<boolean> {
  try {
    await rename(from, to);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === FILE_ABSENT) return false;
    throw error;
  }
}

/**
 * Moves a database and says whether there was one. With its write-ahead log, or SQLite would replay that into the file
 * that takes its place. All of it or none: where one file will not move, those already moved go back and it fails.
 */
async function moveDatabase(from: string, to: string): Promise<boolean> {
  const moved: string[] = [];
  try {
    for (const suffix of DATABASE_FILES) {
      if (await movedIfThere(`${from}${suffix}`, `${to}${suffix}`)) moved.push(suffix);
    }
  } catch (error) {
    await putBack(moved, to, from, error);
    throw new Error(RESTORE_MESSAGES.notMoved(from, to, describeError(error)), { cause: error });
  }
  return moved.includes("");
}

/** Undoes the moves made before one failed. Failing itself, it says where the files wait, over the first failure. */
async function putBack(moved: readonly string[], from: string, to: string, because: unknown) {
  try {
    for (const suffix of moved) await rename(`${from}${suffix}`, `${to}${suffix}`);
  } catch (error) {
    throw new Error(RESTORE_MESSAGES.notPutBack(from, to, describeError(error)), { cause: because });
  }
}

/**
 * Puts the snapshot in the database's place, the one there set aside whole first, and says where that is kept: null
 * when there was none, as on a new machine. A move that fails puts the database back as it was, and fails the restore.
 */
async function replaceDatabase(databasePath: string, snapshotPath: string, now: number): Promise<string | null> {
  const setAside = setAsideName(databasePath, now);
  const hadDatabase = await moveDatabase(databasePath, setAside);
  try {
    await rename(snapshotPath, databasePath);
  } catch (error) {
    await moveDatabase(setAside, databasePath);
    throw new Error(RESTORE_MESSAGES.notReplaced(describeError(error)), { cause: error });
  }
  return hadDatabase ? setAside : null;
}

const removeDatabase = (path: string) =>
  Promise.all(["", ...SQLITE_SIDE_FILES].map((suffix) => rm(`${path}${suffix}`, { force: true })));

/**
 * After a command-line restore: the record an online one left when it was cut short. Whatever it says is about a
 * database that is no longer in place, and it would refuse the very start this restore was run for. The copy that one
 * made of the database from before it may still be wanted, so it is set aside like the database just replaced. The record
 * goes last: until that copy is kept, it is what says that there is one.
 */
async function clearInterruptedRestore(dataDirectory: string, databasePath: string, now: number) {
  const journal = new RestoreJournal(dataDirectory);
  if (!journal.exists()) return;
  const copyKeptAt = setAsideName(databasePath, now);
  const hadCopy = await moveDatabase(`${databasePath}${ROLLBACK_SUFFIX}`, copyKeptAt);
  journal.discard();
  log(RESTORE_MESSAGES.interruptedCleared(hadCopy ? copyKeptAt : null));
}

/**
 * Who may act as each host in the database a command-line restore replaces, read before that goes: none on a new
 * machine. Null where it cannot be told: a database that does not read, or one an online restore was cut short over,
 * which may hold another backup's hosts rather than those in use.
 */
function credentialsBeingReplaced(databasePath: string, dataDirectory: string): KeptAccess | null {
  if (new RestoreJournal(dataDirectory).exists()) return null;
  if (!existsSync(databasePath)) return { runners: [], keys: [] };
  let sqlite: Database.Database | null = null;
  try {
    sqlite = openReadOnly(databasePath);
    return accessIn(sqlite);
  } catch {
    return null;
  } finally {
    sqlite?.close();
  }
}

/** A command-line restore's snapshot, brought up to date and settled where it was decrypted, then closed. */
function settleSnapshot(
  snapshotPath: string,
  auditLogFactory: (handle: DatabaseHandle) => AuditLog,
  secretBox: SecretBox,
  schemaVersion: number,
  now: number,
  current: KeptAccess,
): number {
  const handle = new DatabaseHandle(snapshotPath);
  try {
    const snapshotApplicationBackups = applicationWorkInFlight(handle);
    const auditLog = auditLogFactory(handle);
    const cancelledIncidents = handle.database.transaction(() =>
      settleAfterRestore(handle, secretBox, auditLog, now, current),
    );
    auditLog.record({
      actorKind: ACTOR_SYSTEM,
      actorLabel: SYSTEM_ACTOR_LABEL,
      action: AUDIT_ACTIONS.restoreCompleted,
      targetKind: TARGET_BACKUP,
      targetId: RESTORE_SOURCE.commandLine,
      details: { source: RESTORE_SOURCE.commandLine, schemaVersion, cancelledIncidents, snapshotApplicationBackups },
    });
    return cancelledIncidents;
  } finally {
    handle.close();
  }
}

/** The command-line path, for when the dashboard cannot start: no live database is needed. */
export async function restoreOffline(
  auditLogFactory: (handle: DatabaseHandle) => AuditLog,
  settings: { databasePath: string; temporaryDirectory: string; passphrase: string },
  backupPath: string,
  now: number,
): Promise<{ schemaVersion: number; cancelledIncidents: number; previousKeptAt: string | null }> {
  await mkdir(settings.temporaryDirectory, { recursive: true });
  const secretBox = SecretBox.fromPassphrase(settings.passphrase);
  const snapshotPath = join(settings.temporaryDirectory, `${randomUUID()}${RESTORE_SUFFIX}`);
  const schemaVersion = await validatedSnapshot(backupPath, settings.passphrase, secretBox, snapshotPath);
  const dataDirectory = dirname(settings.temporaryDirectory);
  const current = credentialsBeingReplaced(settings.databasePath, dataDirectory);
  // Settled before it takes the database's place, never after: a restore cut short in between would hand the next
  // start the backup's sessions, approvals and schedules, live again. Cut short before, the database is as it was.
  let cancelledIncidents: number;
  try {
    cancelledIncidents = settleSnapshot(
      snapshotPath,
      auditLogFactory,
      secretBox,
      schemaVersion,
      now,
      current ?? { runners: [], keys: [] },
    );
    // SQLite folds its write-ahead log into the file as it closes. One it could not holds what settling changed, and
    // would not go with the file.
    if (existsSync(`${snapshotPath}${SQLITE_WAL_SUFFIX}`)) throw new Error(RESTORE_MESSAGES.notWhole);
  } catch (error) {
    await removeDatabase(snapshotPath);
    throw error;
  }
  const previousKeptAt = await replaceDatabase(settings.databasePath, snapshotPath, now).catch(
    async (error: unknown) => {
      await removeDatabase(snapshotPath);
      throw error;
    },
  );
  // Only with the settled database in place: until then, that record speaks of the one that was there.
  await clearInterruptedRestore(dataDirectory, settings.databasePath, now).catch((error: unknown) => {
    const record = join(dataDirectory, RESTORE_JOURNAL_FILE);
    throw new Error(RESTORE_MESSAGES.copyNotSetAside(previousKeptAt, record, describeError(error)), { cause: error });
  });
  if (current === null) log(RESTORE_MESSAGES.credentialsNotKept);
  return { schemaVersion, cancelledIncidents, previousKeptAt };
}
