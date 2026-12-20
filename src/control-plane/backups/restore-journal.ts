import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  RESTORE_JOURNAL_FILE,
  RESTORE_MESSAGES,
  RESTORE_PHASES,
  RESTORE_PHASES_WITH_NOTHING_TO_RECOVER,
  ROLLBACK_SUFFIX,
} from "../../shared/constants.js";
import { describeError } from "../../shared/errors.js";
import { log } from "../../shared/log.js";

const schema = z.object({
  version: z.literal(1),
  restoreId: z.uuid(),
  phase: z.enum(RESTORE_PHASES),
  databasePath: z.string(),
  snapshotPath: z.string(),
  rollbackPath: z.string(),
  safetyBackup: z.string().nullable(),
});
export type RestoreRecord = z.infer<typeof schema>;

const PARTIAL_SUFFIX = ".tmp";

/** Lives outside SQLite and the temporary directory, so an interrupted swap cannot erase its recovery identity. */
export class RestoreJournal {
  private readonly path: string;
  constructor(private readonly directory: string) {
    this.path = join(directory, RESTORE_JOURNAL_FILE);
  }

  /** Whether there is a record at all, one that can be read or not. */
  exists(): boolean {
    return existsSync(this.path);
  }

  /** While the control plane runs: any record at all is another restore's, or one a person has yet to look at. */
  assertClean() {
    if (this.read() === null) return;
    throw this.interrupted();
  }

  /**
   * At a start, with no restore running. A record whose phase leaves nothing to recover goes, with the copy kept for
   * going back, once the live database is seen to be sound: kept, it refused every start, though the database it names
   * was never touched or had been restored whole. Any other record stops the start, as does one of another database
   * and one that cannot be read. Returns the phase of the record it cleared, null when there was none.
   */
  clearWhatNeedsNoRecovery(databasePath: string, databaseIsSound: () => boolean): RestoreRecord["phase"] | null {
    const record = this.read();
    if (record === null) return null;
    const rollbackPath = `${databasePath}${ROLLBACK_SUFFIX}`;
    const ofThisDatabase = record.databasePath === databasePath && record.rollbackPath === rollbackPath;
    const nothingToRecover = ofThisDatabase && RESTORE_PHASES_WITH_NOTHING_TO_RECOVER.has(record.phase);
    if (!nothingToRecover || !databaseIsSound()) throw this.interrupted();
    try {
      rmSync(rollbackPath, { force: true });
    } catch (error) {
      log(RESTORE_MESSAGES.leftoverKept(rollbackPath, describeError(error)));
    }
    this.discard();
    return record.phase;
  }

  save(record: RestoreRecord) {
    const descriptor = openSync(`${this.path}${PARTIAL_SUFFIX}`, "w", 0o600);
    try {
      writeFileSync(descriptor, JSON.stringify(schema.parse(record)));
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameSync(`${this.path}${PARTIAL_SUFFIX}`, this.path);
    this.syncDirectory();
  }

  /** Drops the record of a restore with nothing left to recover; there may be none, as when its first save failed. */
  discard() {
    rmSync(this.path, { force: true });
    rmSync(`${this.path}${PARTIAL_SUFFIX}`, { force: true });
    this.syncDirectory();
  }

  private read(): RestoreRecord | null {
    if (!this.exists()) return null;
    // Invalid records also block startup; never delete recovery material based on an untrusted phase.
    return schema.parse(JSON.parse(readFileSync(this.path, "utf8")));
  }

  private interrupted() {
    return new Error(RESTORE_MESSAGES.interrupted(this.path));
  }

  private syncDirectory() {
    const descriptor = openSync(this.directory, "r");
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }
}
