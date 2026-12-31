import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TEST_BACKUP_PASSPHRASE,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { API_ROUTES, apiPath, type BackupView } from "../../shared/api.js";
import { BACKUP_RETENTION_COUNT } from "../../shared/constants.js";
import { auditEvents } from "../database/schema.js";
import { decryptBackup, encryptBackup } from "./backup-crypto.js";
import { backupIfDue } from "./backup-scheduler.js";

// The helpers that take a whole file into memory, watched: a database backup must never go through them.
vi.mock("./backup-crypto.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./backup-crypto.js")>();
  return { ...actual, encryptBackup: vi.fn(actual.encryptBackup), decryptBackup: vi.fn(actual.decryptBackup) };
});

describe("backups", () => {
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let offbox: string;

  beforeEach(async () => {
    offbox = mkdtempSync(join(tmpdir(), "autoheal-offbox-"));
    controlPlane = await startTestControlPlane({ backups: { offboxBackupDirectory: offbox } });
    admin = (await fullySignedInAdmin(controlPlane)).client;
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  const backups = () => controlPlane.services.backupService;
  const create = async () => (await admin.post(API_ROUTES.backups)).json<BackupView>();

  it("writes an age-encrypted copy that decrypts to an identical, healthy database", async () => {
    const backup = await create();
    expect(backup).toMatchObject({ origin: "manual", createdBy: "admin", integrityCheck: "ok", offboxCopied: true });
    const encrypted = readFileSync(join(backups().backupsDirectory, backup.fileName));
    expect(encrypted.subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    expect(encrypted.includes(Buffer.from("SQLite format 3"))).toBe(false);

    const restoredPath = join(mkdtempSync(join(tmpdir(), "autoheal-check-")), "copy.sqlite");
    writeFileSync(restoredPath, await decryptBackup(encrypted, TEST_BACKUP_PASSPHRASE));
    const copy = new Database(restoredPath, { readonly: true });
    const live = controlPlane.services.databaseHandle.sqlite;
    for (const table of ["users", "sessions", "audit_events"]) {
      const count = (database: Database.Database) =>
        (database.prepare(`select count(*) as rows from ${table}`).get() as { rows: number }).rows;
      expect(count(copy), table).toBe(count(live) - (table === "audit_events" ? 1 : 0));
    }
    copy.close();
  });

  it("never holds a backup whole in memory, making it or preparing its restore", async () => {
    vi.mocked(encryptBackup).mockClear();
    vi.mocked(decryptBackup).mockClear();
    const backup = await backups().create("manual", null);
    const actor = { userId: "admin", username: "admin", ip: "127.0.0.1", requestId: "r" };
    await controlPlane.services.restoreService.prepareStored(actor, backup.fileName);

    expect(encryptBackup).not.toHaveBeenCalled();
    expect(decryptBackup).not.toHaveBeenCalled();
  });

  it("cannot be read with the wrong passphrase", async () => {
    const backup = await create();
    const encrypted = readFileSync(join(backups().backupsDirectory, backup.fileName));
    await expect(decryptBackup(encrypted, "not-the-passphrase-at-all-0123456789")).rejects.toThrow();
  });

  it("copies every backup and its manifest off-box", async () => {
    const backup = await create();
    expect(readdirSync(offbox).sort()).toEqual([backup.fileName, `${backup.fileName}.json`]);
  });

  // One more backup than is kept, each of them encrypted: three quarters of a minute's work on a machine busy with
  // other tests, so its limit is longer than every other test's.
  const SLOW_TEST_MILLISECONDS = 120_000;

  it(
    "keeps the newest local backups only, counting no manifest whose file is gone, and never deleting one",
    async () => {
      // The oldest of all: a manifest left with no backup file beside it.
      const orphan = writeOrphan("autoheal-20200101-000000-0badf00d.sqlite.age", 1);
      for (let backup = 0; backup <= BACKUP_RETENTION_COUNT; backup += 1) {
        controlPlane.clock.now += 1_000;
        await backups().create("manual", null);
      }
      const listed = await backups().list();
      expect(listed.filter(({ available }) => available)).toHaveLength(BACKUP_RETENTION_COUNT);
      expect(listed.filter(({ available }) => !available).map(({ fileName }) => fileName)).toEqual([orphan]);
      expect(existsSync(join(backups().backupsDirectory, `${orphan}.json`))).toBe(true);
      expect(readdirSync(offbox).filter((name) => name.endsWith(".age"))).toHaveLength(BACKUP_RETENTION_COUNT + 1);
    },
    SLOW_TEST_MILLISECONDS,
  );

  // A manifest as Autoheal writes one, with no backup file beside it.
  const writeOrphan = (fileName: string, createdAt: number, origin = "scheduled") => {
    mkdirSync(backups().backupsDirectory, { recursive: true });
    writeFileSync(
      join(backups().backupsDirectory, `${fileName}.json`),
      JSON.stringify({
        fileName,
        createdAt,
        createdBy: "system",
        origin,
        schemaVersion: 1,
        appVersion: "1",
        sha256: "0".repeat(64),
        sizeBytes: 1,
        integrityCheck: "ok",
        offboxCopied: false,
      }),
    );
    return fileName;
  };

  it("lists a scheduled backup whose file is gone as not there, keeps it, and makes the backup it does not stand for", async () => {
    expect(await backupIfDue(backups(), controlPlane.clock.now)).toBe(true);
    const [made] = await backups().list();
    rmSync(join(backups().backupsDirectory, made!.fileName));

    expect((await backups().list())[0]).toMatchObject({ fileName: made!.fileName, available: false });
    expect(await backupIfDue(backups(), controlPlane.clock.now + 60_000)).toBe(true);
    const listed = await backups().list();
    expect(listed.filter(({ available }) => available)).toHaveLength(1);
    expect(listed.find(({ fileName }) => fileName === made!.fileName)?.available).toBe(false);
    expect(existsSync(join(backups().backupsDirectory, `${made!.fileName}.json`))).toBe(true);
  });

  it("skips a manifest that does not read as a backup's, or names another file than its own", async () => {
    const good = await create();
    const directory = backups().backupsDirectory;
    writeFileSync(
      join(directory, "autoheal-20260101-000000-deadbeef.sqlite.age.json"),
      JSON.stringify({ fileName: good.fileName, createdAt: 1, origin: "scheduled" }),
    );
    writeFileSync(join(directory, "autoheal-20260101-000001-feedface.sqlite.age.json"), JSON.stringify({ when: 1 }));

    expect((await backups().list()).map(({ fileName }) => fileName)).toEqual([good.fileName]);
    expect(existsSync(join(directory, "autoheal-20260101-000000-deadbeef.sqlite.age.json"))).toBe(true);
  });

  it("makes a scheduled backup when the last one is a day old", async () => {
    expect(await backupIfDue(backups(), controlPlane.clock.now)).toBe(true);
    expect(await backupIfDue(backups(), controlPlane.clock.now + 60_000)).toBe(false);
    controlPlane.clock.now += 24 * 60 * 60 * 1_000;
    expect(await backupIfDue(backups(), controlPlane.clock.now)).toBe(true);
  });

  it("downloads a backup as an attachment, by exact name only", async () => {
    const backup = await create();
    const download = await admin.get(apiPath(API_ROUTES.backupDownload, { fileName: backup.fileName }));
    expect(download.statusCode).toBe(200);
    expect(download.headers["content-disposition"]).toBe(`attachment; filename="${backup.fileName}"`);
    expect(download.rawPayload.length).toBe(backup.sizeBytes);
    const traversal = await admin.get(apiPath(API_ROUTES.backupDownload, { fileName: "../autoheal.sqlite" }));
    expect(traversal.json()).toEqual({ error: "backup_not_found" });
  });

  it("skips a manifest it cannot read instead of failing every backup", async () => {
    const good = await create();
    writeFileSync(join(backups().backupsDirectory, "autoheal-20260101-000000-deadbeef.sqlite.age.json"), "{not json");
    expect((await backups().list()).map((backup) => backup.fileName)).toEqual([good.fileName]);
    expect((await create()).integrityCheck).toBe("ok");
  });

  it("audits who made each backup", async () => {
    await create();
    const event = controlPlane.services.databaseHandle.database
      .select()
      .from(auditEvents)
      .all()
      .find((candidate) => candidate.action === "backup.created");
    expect(event).toMatchObject({ actorLabel: "admin", targetKind: "backup" });
  });
});
