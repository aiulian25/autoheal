import { RestoreCoordinator } from "./restore-coordinator.js";
import { mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import {
  DATABASE_FILE_NAME,
  IN_MEMORY_DATABASE,
  SQLITE_BUSY_TIMEOUT_MILLISECONDS,
  SQLITE_SIDE_FILES,
} from "../../shared/constants.js";
import { migrate } from "./migrations/index.js";
import * as schema from "./schema.js";

export type AppDatabase = BetterSQLite3Database<typeof schema>;

export const databasePathIn = (dataDirectory: string) => join(dataDirectory, DATABASE_FILE_NAME);

interface Connection {
  sqlite: Database.Database;
  database: AppDatabase;
}

function open(path: string): Connection {
  if (path !== IN_MEMORY_DATABASE) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const sqlite = new Database(path);
  try {
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    // Views and triggers in the file may not call application functions: matters when restoring a backup.
    sqlite.pragma("trusted_schema = OFF");
    sqlite.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MILLISECONDS}`);
    migrate(sqlite);
  } catch (error) {
    sqlite.close();
    throw error;
  }
  return { sqlite, database: drizzle({ client: sqlite, schema }) };
}

// Each in its turn though one before it failed; what failed first is thrown once all have had theirs.
function runEach(steps: readonly (() => void)[]) {
  const failures: unknown[] = [];
  for (const step of steps) {
    try {
      step();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
}

/** A database file that is being read for inspection only: nothing in it may run code. */
export function openReadOnly(path: string): Database.Database {
  const sqlite = new Database(path, { readonly: true, fileMustExist: true });
  sqlite.pragma("trusted_schema = OFF");
  return sqlite;
}

/**
 * The one shared connection. Services read `.database` on every call rather than keeping it,
 * so a restore can swap the file underneath them.
 */
export class DatabaseHandle {
  private connection: Connection;
  readonly restore = new RestoreCoordinator();
  // What waits for the innermost transaction under way to be kept; null outside one.
  private keptThen: (() => void)[] | null = null;

  constructor(readonly path: string) {
    this.connection = this.openHolding(path);
  }

  get database(): AppDatabase {
    this.restore.assertCurrent();
    return this.connection.database;
  }

  get sqlite(): Database.Database {
    this.restore.assertCurrent();
    return this.connection.sqlite;
  }

  close() {
    this.connection.sqlite.close();
  }

  get isOpen(): boolean {
    return this.connection.sqlite.open;
  }

  /**
   * `work` as one transaction: every write it makes is kept, or, when it throws, none. One inside another is part of
   * the outer one.
   */
  atomically<Result>(work: () => Result): Result {
    if (this.keptThen !== null) return work();
    return this.sqlite.transaction(work)();
  }

  private openHolding(path: string): Connection {
    const connection = open(path);
    this.holdWithin(connection.sqlite);
    return connection;
  }

  /**
   * Every transaction the connection opens, `atomically`'s, Drizzle's and a direct one alike, holds back what is handed
   * `afterCommit` until its writes are kept: all of it then, even when part of it throws, and none when they are not.
   * One inside another hands its own to the outer one, only if it is kept itself.
   */
  private holdWithin(sqlite: Database.Database) {
    const native = sqlite.transaction.bind(sqlite);
    sqlite.transaction = ((work: (...args: never[]) => unknown) => {
      const made = native(work);
      const held =
        (run: (...args: never[]) => unknown) =>
        (...args: never[]) =>
          this.holding(() => run(...args));
      return Object.assign(held(made), {
        default: held(made.default),
        deferred: held(made.deferred),
        immediate: held(made.immediate),
        exclusive: held(made.exclusive),
      });
    }) as typeof sqlite.transaction;
  }

  private holding<Result>(run: () => Result): Result {
    const outer = this.keptThen;
    const waiting: (() => void)[] = [];
    this.keptThen = waiting;
    let result: Result;
    try {
      result = run();
    } finally {
      this.keptThen = outer;
    }
    if (outer === null) runEach(waiting);
    else outer.push(...waiting);
    return result;
  }

  /** `then` now, or once the transaction under way is kept. */
  afterCommit(then: () => void) {
    if (this.keptThen === null) then();
    else this.keptThen.push(then);
  }

  /**
   * Replace the database file and reopen it (running any newer migrations). Synchronous from
   * close to reopen, so no request can use the database half-swapped. If the replacement cannot
   * be moved in or will not open, the previous database (kept at `rollbackPath`) is back in place
   * and open, and the error is rethrown. It ends closed only when the previous one cannot go back
   * either: what is in place is then not the database from before.
   */
  swapFile(replacementPath: string, rollbackPath: string) {
    this.restore.assertCurrent();
    this.close();
    try {
      renameSync(replacementPath, this.path);
    } catch (error) {
      // Nothing moved: the original file is untouched.
      this.connection = this.openHolding(this.path);
      throw error;
    }
    // From here the replacement is in place: whatever fails, the previous database goes back.
    try {
      this.dropSideFiles();
      this.connection = this.openHolding(this.path);
      this.restore.replaced();
    } catch (error) {
      this.moveIntoPlace(rollbackPath);
      this.connection = this.openHolding(this.path);
      throw error;
    }
  }

  /** Reopen the retained pre-restore snapshot when settlement or post-swap checks fail. */
  restorePrevious(rollbackPath: string) {
    this.restore.assertCurrent();
    this.close();
    try {
      this.moveIntoPlace(rollbackPath);
    } catch (error) {
      this.connection = this.openHolding(this.path);
      throw error;
    }
    this.connection = this.openHolding(this.path);
    this.restore.replaced();
  }

  private moveIntoPlace(source: string) {
    renameSync(source, this.path);
    this.dropSideFiles();
  }

  // What the file that was here left beside it: SQLite would read it into the file now in its place.
  private dropSideFiles() {
    for (const suffix of SQLITE_SIDE_FILES) {
      rmSync(`${this.path}${suffix}`, { force: true });
    }
  }
}
