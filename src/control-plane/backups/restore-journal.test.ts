import { existsSync, mkdtempSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startTestControlPlane, type TestControlPlane } from "../../../test/support/control-plane.js";
import type { RestorePreviewView } from "../../shared/api.js";
import {
  DATABASE_FILE_NAME,
  RESTORE_JOURNAL_FILE,
  RESTORE_PHASE,
  RESTORE_SUFFIX,
  ROLLBACK_SUFFIX,
} from "../../shared/constants.js";
import { RestoreJournal, type RestoreRecord } from "./restore-journal.js";
import { clearRestoreLeftover } from "./restore-service.js";

const RESTORE_ID = "11111111-1111-4111-8111-111111111111";
const OPERATOR_RECOVERY = "operator recovery";
const NO_ROOM = "no room for the safety backup";
const CANNOT_RESUME = "a service could not resume";
const CANNOT_GO_BACK = "the previous database could not be put back";
const ALL_PHASES = Object.values(RESTORE_PHASE);
const SWAP_PHASES: readonly RestoreRecord["phase"][] = [RESTORE_PHASE.swapping, RESTORE_PHASE.settling];
const actor = { userId: "owner", username: "owner", ip: "127.0.0.1", requestId: "request" };

it.each(ALL_PHASES)("retains recovery paths and refuses another restore at restore phase %s", (phase) => {
  const directory = mkdtempSync(join(tmpdir(), "autoheal-restore-journal-"));
  const record: RestoreRecord = {
    version: 1,
    restoreId: RESTORE_ID,
    phase,
    databasePath: join(directory, "live.sqlite"),
    snapshotPath: join(directory, "incoming.sqlite"),
    rollbackPath: join(directory, "previous.sqlite"),
    safetyBackup: "safety.db.age",
  };
  writeFileSync(record.snapshotPath, "synthetic snapshot");
  writeFileSync(record.rollbackPath, "synthetic previous database");
  new RestoreJournal(directory).save(record);
  expect(statSync(join(directory, RESTORE_JOURNAL_FILE)).mode & 0o777).toBe(0o600);
  expect(() => new RestoreJournal(directory).assertClean()).toThrow(OPERATOR_RECOVERY);
  expect(existsSync(record.snapshotPath)).toBe(true);
  expect(existsSync(record.rollbackPath)).toBe(true);
  new RestoreJournal(directory).discard();
  expect(() => new RestoreJournal(directory).assertClean()).not.toThrow();
});

it("never deletes temporary recovery material when a reconstructed service sees an interrupted restore", async () => {
  const directory = mkdtempSync(join(tmpdir(), "autoheal-pending-restore-"));
  const plane = await startTestControlPlane({ backups: { dataDirectory: directory } });
  try {
    const temporary = plane.services.backupService.temporaryDirectory;
    mkdirSync(temporary, { recursive: true });
    const snapshotPath = join(temporary, "incoming.restore");
    writeFileSync(snapshotPath, "synthetic recovery material");
    new RestoreJournal(directory).save({
      version: 1,
      restoreId: RESTORE_ID,
      phase: RESTORE_PHASE.swapping,
      snapshotPath,
      databasePath: "live",
      rollbackPath: "previous",
      safetyBackup: "safety",
    });
    await expect(plane.services.restoreService.clearPending()).rejects.toThrow(OPERATOR_RECOVERY);
    expect(existsSync(snapshotPath)).toBe(true);
    writeFileSync(join(directory, RESTORE_JOURNAL_FILE), "not valid JSON");
    await expect(plane.services.restoreService.clearPending()).rejects.toThrow();
    expect(existsSync(snapshotPath)).toBe(true);
  } finally {
    await plane.app.close();
    await plane.runnerApp.close();
  }
});

describe("a restore's record found at a start", () => {
  // A data folder with a live database, and the record of a restore of it cut short in this phase.
  function leftAt(phase: RestoreRecord["phase"]) {
    const directory = mkdtempSync(join(tmpdir(), "autoheal-restore-start-"));
    const databasePath = join(directory, DATABASE_FILE_NAME);
    const live = new Database(databasePath);
    live.exec("CREATE TABLE kept (word TEXT); INSERT INTO kept VALUES ('live')");
    live.close();
    const rollbackPath = `${databasePath}${ROLLBACK_SUFFIX}`;
    writeFileSync(rollbackPath, "a copy to go back to, perhaps half written");
    const record: RestoreRecord = {
      version: 1,
      restoreId: RESTORE_ID,
      phase,
      databasePath,
      snapshotPath: join(directory, "incoming.restore"),
      rollbackPath,
      safetyBackup: null,
    };
    new RestoreJournal(directory).save(record);
    return { directory, databasePath, rollbackPath, record, journalPath: join(directory, RESTORE_JOURNAL_FILE) };
  }

  it.each(ALL_PHASES.filter((phase) => !SWAP_PHASES.includes(phase)))(
    "is cleared, with the copy to go back to, when the restore stopped at %s and the live database is sound",
    (phase) => {
      const left = leftAt(phase);

      clearRestoreLeftover(left.directory, left.databasePath);

      expect(existsSync(left.journalPath)).toBe(false);
      expect(existsSync(left.rollbackPath)).toBe(false);
      expect(() => new RestoreJournal(left.directory).assertClean()).not.toThrow();
    },
  );

  it.each(SWAP_PHASES)("stops the start, and keeps everything, when the restore stopped at %s", (phase) => {
    const left = leftAt(phase);

    expect(() => clearRestoreLeftover(left.directory, left.databasePath)).toThrow(OPERATOR_RECOVERY);

    expect(existsSync(left.journalPath)).toBe(true);
    expect(existsSync(left.rollbackPath)).toBe(true);
  });

  it("stops the start when the live database does not read as sound, or is not the one the record names", () => {
    const unsound = leftAt(RESTORE_PHASE.retainingPrevious);
    writeFileSync(unsound.databasePath, "not a database any more");
    expect(() => clearRestoreLeftover(unsound.directory, unsound.databasePath)).toThrow(OPERATOR_RECOVERY);
    expect(existsSync(unsound.rollbackPath)).toBe(true);

    const missing = leftAt(RESTORE_PHASE.safetyBackup);
    rmSync(missing.databasePath);
    expect(() => clearRestoreLeftover(missing.directory, missing.databasePath)).toThrow(OPERATOR_RECOVERY);

    const another = leftAt(RESTORE_PHASE.safetyBackup);
    new RestoreJournal(another.directory).save({ ...another.record, databasePath: "/elsewhere/autoheal.sqlite" });
    expect(() => clearRestoreLeftover(another.directory, another.databasePath)).toThrow(OPERATOR_RECOVERY);
    expect(existsSync(another.journalPath)).toBe(true);
  });

  it("stops the start over a record it cannot read, and starts with none", () => {
    const left = leftAt(RESTORE_PHASE.safetyBackup);
    writeFileSync(left.journalPath, "not valid JSON");
    expect(() => clearRestoreLeftover(left.directory, left.databasePath)).toThrow();
    expect(existsSync(left.journalPath)).toBe(true);

    rmSync(left.journalPath);
    expect(() => clearRestoreLeftover(left.directory, left.databasePath)).not.toThrow();
    expect(existsSync(left.rollbackPath)).toBe(true);
  });
});

describe("an online restore", () => {
  let directory: string;
  let plane: TestControlPlane;
  let preview: RestorePreviewView;
  let backupFileName: string;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), "autoheal-restore-before-swap-"));
    plane = await startTestControlPlane({
      databasePath: join(directory, DATABASE_FILE_NAME),
      backups: { dataDirectory: directory },
    });
    backupFileName = (await plane.services.backupService.create("manual", null)).fileName;
    preview = await plane.services.restoreService.prepareStored(actor, backupFileName);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await plane.app.close();
    await plane.runnerApp.close();
  });

  const leftBehind = () => ({
    record: existsSync(join(directory, RESTORE_JOURNAL_FILE)),
    snapshot: existsSync(
      join(plane.services.backupService.temporaryDirectory, `${preview.restoreId}${RESTORE_SUFFIX}`),
    ),
  });
  const copyToGoBackTo = () => existsSync(`${plane.services.databaseHandle.path}${ROLLBACK_SUFFIX}`);
  // Whether the copy was still there at the moment the record went: null until it has gone.
  const watchTheRecordGo = () => {
    const discard = RestoreJournal.prototype.discard;
    const seen: { copyThere: boolean | null } = { copyThere: null };
    vi.spyOn(RestoreJournal.prototype, "discard").mockImplementation(function (this: RestoreJournal) {
      seen.copyThere ??= copyToGoBackTo();
      discard.call(this);
    });
    return seen;
  };
  const restoredAgain = async () => {
    const again = await plane.services.restoreService.prepareStored(actor, backupFileName);
    return plane.services.restoreService.confirm(actor, again.restoreId);
  };

  it("leaves no record and no snapshot when its safety backup cannot be made, so the next one goes through", async () => {
    const { backupService, restoreService } = plane.services;
    const create = backupService.create.bind(backupService);
    backupService.create = async () => {
      throw new Error(NO_ROOM);
    };

    await expect(restoreService.confirm(actor, preview.restoreId)).rejects.toThrow(NO_ROOM);

    expect(leftBehind()).toEqual({ record: false, snapshot: false });
    backupService.create = create;
    await expect(restoredAgain()).resolves.toMatchObject({ cancelledIncidents: 0 });
  });

  it("leaves no record and no snapshot when the copy to go back to cannot be made, so the next one goes through", async () => {
    const { restoreService, databaseHandle } = plane.services;
    // Something else holds the copy's place, as a full disk would refuse it. It is not the restore's to remove.
    const rollbackPath = `${databaseHandle.path}${ROLLBACK_SUFFIX}`;
    mkdirSync(rollbackPath);

    await expect(restoreService.confirm(actor, preview.restoreId)).rejects.toThrow();

    expect(leftBehind()).toEqual({ record: false, snapshot: false });
    expect(existsSync(rollbackPath)).toBe(true);
    expect(databaseHandle.restore.busy).toBe(false);
    rmSync(rollbackPath, { recursive: true });
    await expect(restoredAgain()).resolves.toMatchObject({ cancelledIncidents: 0 });
  });

  it("tells why it failed, and not that its record could not be removed either", async () => {
    const { backupService, restoreService } = plane.services;
    vi.spyOn(backupService, "create").mockRejectedValue(new Error(NO_ROOM));
    vi.spyOn(RestoreJournal.prototype, "discard").mockImplementation(() => {
      throw new Error("EIO: i/o error, unlink");
    });

    await expect(restoreService.confirm(actor, preview.restoreId)).rejects.toThrow(NO_ROOM);

    expect(leftBehind()).toEqual({ record: true, snapshot: false });
    // The next start finds nothing to recover in it.
    vi.restoreAllMocks();
    const { path } = plane.services.databaseHandle;
    expect(() => clearRestoreLeftover(directory, path)).not.toThrow();
    expect(leftBehind().record).toBe(false);
  });

  describe("as it swaps the database", () => {
    const save = RestoreJournal.prototype.save;
    const refusesTheNextOne = () => {
      try {
        new RestoreJournal(directory).assertClean();
        return plane.services.databaseHandle.restore.busy;
      } catch {
        return true;
      }
    };
    // Something else happens as the restore notes that its swap begins.
    const asTheSwapBegins = (meanwhile: (note: () => void) => void) =>
      vi.spyOn(RestoreJournal.prototype, "save").mockImplementation(function (this: RestoreJournal, record) {
        const note = () => save.call(this, record);
        if (record.phase === RESTORE_PHASE.swapping) meanwhile(note);
        else note();
      });
    const noRoomToNoteIt = () => {
      throw new Error(NO_ROOM);
    };
    const theNewFileIsGone = (note: () => void) => {
      note();
      rmSync(join(plane.services.backupService.temporaryDirectory, `${preview.restoreId}${RESTORE_SUFFIX}`));
    };
    const servicesThatCannotResume = () =>
      plane.services.databaseHandle.restore.onResume(() => {
        throw new Error(CANNOT_RESUME);
      });

    it.each([
      ["it cannot even note that the swap begins", noRoomToNoteIt],
      ["the new file cannot be moved into place", theNewFileIsGone],
    ])("leaves nothing behind when %s", async (_when, meanwhile) => {
      asTheSwapBegins(meanwhile);
      const asTheRecordWent = watchTheRecordGo();

      await expect(plane.services.restoreService.confirm(actor, preview.restoreId)).rejects.toThrow();

      // A record of the swap with its copy gone is what a power cut between the two must never leave.
      expect(asTheRecordWent.copyThere).toBe(true);
      expect(leftBehind()).toEqual({ record: false, snapshot: false });
      // As big as the database: kept, it would go on filling the disk that was full.
      expect(copyToGoBackTo()).toBe(false);
      expect(refusesTheNextOne()).toBe(false);
    });

    it.each([
      ["nothing was moved", theNewFileIsGone],
      ["the previous database was put back", (note: () => void) => note()],
    ])("leaves no record when %s and the services then cannot be resumed", async (_when, meanwhile) => {
      asTheSwapBegins(meanwhile);
      servicesThatCannotResume();

      await expect(plane.services.restoreService.confirm(actor, preview.restoreId)).rejects.toThrow(CANNOT_RESUME);

      expect(leftBehind()).toEqual({ record: false, snapshot: false });
      const { path } = plane.services.databaseHandle;
      expect(() => clearRestoreLeftover(directory, path)).not.toThrow();
      expect(refusesTheNextOne()).toBe(false);
    });

    it("keeps its record and the copy to go back to when the previous database could not be put back", async () => {
      const { databaseHandle, restoreService } = plane.services;
      vi.spyOn(databaseHandle, "swapFile").mockImplementation(() => {
        databaseHandle.close();
        throw new Error(CANNOT_GO_BACK);
      });

      await expect(restoreService.confirm(actor, preview.restoreId)).rejects.toThrow();

      expect(leftBehind().record).toBe(true);
      expect(copyToGoBackTo()).toBe(true);
      expect(refusesTheNextOne()).toBe(true);
      expect(() => clearRestoreLeftover(directory, databaseHandle.path)).toThrow(OPERATOR_RECOVERY);
    });
  });

  describe("once it is done", () => {
    const save = RestoreJournal.prototype.save;
    const MARKER = "written_after_the_backup";
    const isTheRestoredOne = () =>
      plane.services.databaseHandle.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(MARKER) ===
      undefined;

    beforeEach(() => {
      plane.services.databaseHandle.sqlite.exec(`CREATE TABLE ${MARKER} (word TEXT)`);
    });

    it.each([
      // The record then still speaks of the swap, so it may not outlive the copy.
      { when: "it has no room to note that", room: false, copyThere: true },
      // A start clears both by this note, so a power cut between the two leaves no copy of the database behind.
      { when: "it could note that", room: true, copyThere: false },
    ])("answers so and leaves nothing behind when $when", async ({ room, copyThere }) => {
      vi.spyOn(RestoreJournal.prototype, "save").mockImplementation(function (this: RestoreJournal, record) {
        if (!room && record.phase === RESTORE_PHASE.committed) throw new Error(NO_ROOM);
        save.call(this, record);
      });
      const asTheRecordWent = watchTheRecordGo();

      const answer = await plane.services.restoreService.confirm(actor, preview.restoreId);

      expect(answer).toMatchObject({ cancelledIncidents: 0 });
      expect(isTheRestoredOne()).toBe(true);
      expect(leftBehind()).toEqual({ record: false, snapshot: false });
      expect(copyToGoBackTo()).toBe(false);
      expect(asTheRecordWent.copyThere).toBe(copyThere);
      expect(() => clearRestoreLeftover(directory, plane.services.databaseHandle.path)).not.toThrow();
    });

    it("answers so though its record cannot be removed, and the next start clears that", async () => {
      vi.spyOn(RestoreJournal.prototype, "discard").mockImplementation(() => {
        throw new Error("EIO: i/o error, unlink");
      });

      await expect(plane.services.restoreService.confirm(actor, preview.restoreId)).resolves.toBeDefined();

      expect(isTheRestoredOne()).toBe(true);
      expect(leftBehind().record).toBe(true);
      vi.restoreAllMocks();
      expect(() => clearRestoreLeftover(directory, plane.services.databaseHandle.path)).not.toThrow();
      expect(leftBehind().record).toBe(false);
    });
  });
});
