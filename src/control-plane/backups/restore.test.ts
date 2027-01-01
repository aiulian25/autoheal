import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TEST_BACKUP_PASSPHRASE,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
  runnerTokenOf,
} from "../../../test/support/control-plane.js";
import { addLegacyPeople } from "../../../test/support/legacy-people.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import {
  API_ROUTES,
  apiPath,
  type BackupView,
  type CreatedWidgetKeyView,
  type EnrolledHostView,
  type HostView,
  type RestorePreviewView,
  type RestoreResultView,
  STORED_SECRET_KIND,
} from "../../shared/api.js";
import { APPLICATION_BACKUP_FAILURE } from "../../shared/application-backups.js";
import {
  BACKUP_ORIGIN,
  BACKUP_RETENTION_COUNT,
  type BackupOrigin,
  JARVIS_KEY_SCOPE,
  RESTORE_JOURNAL_FILE,
  RESTORE_MESSAGES,
  RESTORE_PHASE,
  RESTORE_SUFFIX,
  RESTORE_UPLOAD_LIMIT_BYTES,
  ROLLBACK_SUFFIX,
  SET_ASIDE_KEPT_MILLISECONDS,
  SQLITE_WAL_SUFFIX,
  WIDGET_KEY_SCOPE,
} from "../../shared/constants.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";
import { AuditLog } from "../audit/audit-log.js";
import { SessionStore } from "../auth/sessions.js";
import { DatabaseHandle } from "../database/connection.js";
import { identityMigration } from "../database/migrations/0001-identity.js";
import { RetentionSweep } from "../database/retention-sweep.js";
import { hosts, incidents, jobs, users, widgetKeys, workItems } from "../database/schema.js";
import { SecretBox } from "../database/secret-box.js";
import { encryptBackup } from "./backup-crypto.js";
import { RestoreJournal } from "./restore-journal.js";
import { clearRestoreLeftover, forgetSetAsideDatabases, restoreOffline } from "./restore-service.js";

// A file the system will not move for now, as one held open elsewhere: none, until a test names one.
const moves = vi.hoisted(() => ({ refused: (from: string): boolean => from === "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const files = await importOriginal<typeof import("node:fs/promises")>();
  const rename: typeof files.rename = async (from, to) => {
    if (moves.refused(String(from)))
      throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
    return files.rename(from, to);
  };
  return { ...files, rename };
});

const databaseFile = () => join(mkdtempSync(join(tmpdir(), "autoheal-restore-")), "autoheal.sqlite");
const SEED = "JBSWY3DPEHPK3PXP";
const ADD_ENROLLED_ADMIN =
  "INSERT INTO users (id, username, password_hash, role, created_at, totp_secret, totp_enabled) VALUES (?, ?, 'hash', 'admin', 0, ?, 1)";

// An application backup's key as Autoheal keeps it: a restore refuses a backup whose keys its passphrase cannot open.
const SEALED_BACKUP_KEY = Buffer.from(
  await encryptBackup(Buffer.from("AGE-SECRET-KEY-1"), TEST_BACKUP_PASSPHRASE),
).toString("base64");

function sqliteBytes(build: (database: Database.Database) => void): Buffer {
  const path = join(mkdtempSync(join(tmpdir(), "autoheal-crafted-")), "crafted.sqlite");
  const database = new Database(path);
  build(database);
  database.close();
  return readFileSync(path);
}

describe("restore", () => {
  let controlPlane: TestControlPlane;
  let admin: TestClient;

  beforeEach(async () => {
    controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
    admin = (await fullySignedInAdmin(controlPlane)).client;
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  const database = () => controlPlane.services.databaseHandle.database;
  const upload = (bytes: Uint8Array) =>
    admin.request({
      method: "POST",
      url: API_ROUTES.restoreUpload,
      payload: Buffer.from(bytes),
      headers: { "content-type": "application/octet-stream" },
    });
  const confirm = (preview: RestorePreviewView) =>
    admin.post(apiPath(API_ROUTES.restoreConfirm, { restoreId: preview.restoreId }));
  const hostLabels = () =>
    database()
      .select()
      .from(hosts)
      .all()
      .map((host) => host.label);
  const usernames = () =>
    database()
      .select()
      .from(users)
      .all()
      .map((user) => user.username)
      .sort();

  async function seedFleet() {
    const token = runnerTokenOf((await admin.post(API_ROUTES.hosts, { label: "HP" })).json<EnrolledHostView>());
    const host = database().select().from(hosts).get()!;
    const now = controlPlane.clock.now;
    database()
      .insert(incidents)
      .values({
        id: "11111111-1111-4111-8111-111111111111",
        hostId: host.id,
        containerName: "paperless",
        image: "paperless:2",
        triggerEvent: "die",
        detectedAt: now,
        status: "awaiting_approval",
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return { token, host };
  }

  it("rejects overlapping confirmations before a second safety backup starts", async () => {
    const backups = controlPlane.services.backupService;
    const backup = await backups.create("manual", null);
    const restores = controlPlane.services.restoreService;
    const actor = (id: string) => ({ userId: id, username: id, ip: "127.0.0.1", requestId: id });
    const first = await restores.prepareStored(actor("first"), backup.fileName);
    const second = await restores.prepareStored(actor("second"), backup.fileName);
    let release!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const create = backups.create.bind(backups);
    let calls = 0;
    backups.create = async (origin, requestedBy) => {
      calls += 1;
      if (calls > 1) throw new Error("second restore reached backup creation");
      entered();
      await paused;
      return create(origin, requestedBy);
    };
    const one = restores.confirm(actor("first"), first.restoreId);
    await waiting;
    const two = restores.confirm(actor("second"), second.restoreId);
    const rejected = two.catch((error: unknown) => error);
    try {
      expect(calls).toBe(1);
    } finally {
      release();
      await Promise.allSettled([one, rejected]);
    }
    expect(await rejected).toMatchObject({ code: "restore_busy" });
  });

  it("drains model-like work before swapping and rejects late callbacks against the restored database", async () => {
    const lifecycle = controlPlane.services.databaseHandle.restore;
    const backups = controlPlane.services.backupService;
    const restores = controlPlane.services.restoreService;
    const actor = { userId: "first", username: "first", ip: "127.0.0.1", requestId: "first" };
    const backup = await backups.create("manual", null);
    const preview = await restores.prepareStored(actor, backup.fileName);
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late!: () => void;
    let modelFinished = false;
    const worker = lifecycle.wrap({
      async run() {
        late = AsyncLocalStorage.bind(() => {
          database()
            .insert(users)
            .values({ id: "late-user", username: "late", passwordHash: "synthetic", role: "viewer", createdAt: 1 })
            .run();
        });
        await paused;
        modelFinished = true;
      },
    });
    const work = worker.run();
    const create = backups.create.bind(backups);
    let backupStarted = false;
    backups.create = async (origin, requestedBy) => {
      expect(modelFinished).toBe(true);
      backupStarted = true;
      return create(origin, requestedBy);
    };
    const restoring = restores.confirm(actor, preview.restoreId);
    expect(lifecycle.busy).toBe(true);
    expect(backupStarted).toBe(false);
    const maintenance = await admin.get(API_ROUTES.tasks);
    expect(maintenance.statusCode).toBe(503);
    expect(maintenance.json()).toMatchObject({ error: "restore_maintenance" });
    release();
    await work;
    await restoring;
    expect(late).toThrow("restore_maintenance");
    expect(usernames()).not.toContain("late");
  });

  it("stops the control plane's own runners before the swap and rebuilds them after it", async () => {
    const { backupService, restoreService, embeddedRunners, localHostRunner, databaseHandle } = controlPlane.services;
    const actor = { userId: "first", username: "first", ip: "127.0.0.1", requestId: "first" };
    const backup = await backupService.create("manual", null);
    const preview = await restoreService.prepareStored(actor, backup.fileName);
    const order: string[] = [];
    const swapFile = databaseHandle.swapFile.bind(databaseHandle);
    vi.spyOn(databaseHandle, "swapFile").mockImplementation((...swap: Parameters<typeof swapFile>) => {
      order.push("swap");
      swapFile(...swap);
    });
    for (const [name, runners] of [
      ["ssh", embeddedRunners],
      ["local", localHostRunner],
    ] as const) {
      vi.spyOn(runners, "pause").mockImplementation(() => order.push(`${name} pause`));
      vi.spyOn(runners, "resume").mockImplementation(() => order.push(`${name} resume`));
    }
    await restoreService.confirm(actor, preview.restoreId);
    expect(order).toEqual(["ssh pause", "local pause", "swap", "ssh resume", "local resume"]);
  });

  it("reopens the retained previous database if post-swap reconciliation fails", async () => {
    const backups = controlPlane.services.backupService;
    const restores = controlPlane.services.restoreService;
    const actor = { userId: "first", username: "first", ip: "127.0.0.1", requestId: "first" };
    const backup = await backups.create("manual", null);
    await admin.post(API_ROUTES.hosts, { label: "Keep" });
    const preview = await restores.prepareStored(actor, backup.fileName);
    const lifecycle = controlPlane.services.databaseHandle.restore;
    let first = true;
    lifecycle.onResume(() => {
      if (first) {
        first = false;
        throw new Error("post-swap failure");
      }
    });
    await expect(restores.confirm(actor, preview.restoreId)).rejects.toThrow("post-swap failure");
    expect(hostLabels()).toContain("Keep");
    expect(controlPlane.services.databaseHandle.sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(lifecycle.busy).toBe(false);
    expect((await backups.list()).some(({ origin }) => origin === "pre_restore")).toBe(true);
  });

  it("keeps only the newest of two reviews asked at once, and the last one when a newer cannot be read", async () => {
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const ask = () => admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }));
    const cancel = (restoreId: string) =>
      admin.request({ method: "DELETE", url: apiPath(API_ROUTES.restore, { restoreId }) });

    const answers = await Promise.all([ask(), ask()]);
    const kept = answers
      .filter((answer) => answer.statusCode === 200)
      .map((answer) => answer.json<RestorePreviewView>());
    const dropped = answers.filter((answer) => answer.statusCode !== 200);
    expect(kept).toHaveLength(1);
    expect(dropped.map((answer) => answer.json())).toEqual([{ error: "restore_superseded" }]);

    // A newer review that cannot be read leaves the one before it standing.
    expect((await upload(new Uint8Array([1, 2, 3]))).json()).toEqual({ error: "backup_unreadable" });
    expect((await cancel(kept[0]!.restoreId)).statusCode).toBe(204);
    expect((await cancel(kept[0]!.restoreId)).json()).toEqual({ error: "restore_not_found" });
  });

  it("brings the data back, cancels what was waiting, and signs everyone out", async () => {
    await seedFleet();
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();

    database().update(hosts).set({ status: "revoked" }).run();

    const preview = (
      await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))
    ).json<RestorePreviewView>();
    expect(preview).toMatchObject({
      source: "stored",
      fileName: backup.fileName,
      owner: "admin",
      ownerChanges: false,
      // Revoked since the backup, and it stays so: nothing comes back that would let its runner in.
      hostsRestored: [],
      counts: { hosts: 1, incidents: 1 },
    });

    const result = (await confirm(preview)).json<RestoreResultView>();
    expect(result.cancelledIncidents).toBe(1);
    expect(usernames()).toEqual(["admin"]);
    expect(database().select().from(incidents).get()!.status).toBe("cancelled");
    expect(database().select().from(hosts).get()!.status).toBe("revoked");
    expect((await admin.get(API_ROUTES.session)).statusCode).toBe(401);
    const backups = await controlPlane.services.backupService.list();
    expect(backups.map((entry) => entry.origin)).toContain("pre_restore");
    expect(controlPlane.stdout.join("")).toContain('"action":"backup.restore_completed"');
  });

  describe("who may act as each host, kept as it is now", () => {
    const authenticated = (token: string) => controlPlane.services.hostsService.authenticate(token)?.label ?? null;
    const enroll = async (label: string) => (await admin.post(API_ROUTES.hosts, { label })).json<EnrolledHostView>();
    const restore = async (backup: BackupView) => {
      const preview = (
        await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))
      ).json<RestorePreviewView>();
      expect((await confirm(preview)).statusCode).toBe(200);
      return preview;
    };

    it("keeps out a runner revoked since the backup, and lets in one given a new token since, with it alone", async () => {
      const { token: revokedToken, host: revoked } = await seedFleet();
      const rejoining = await enroll("Rowan");
      const oldToken = runnerTokenOf(rejoining);
      const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
      const { label: freedName } = (
        await admin.post(apiPath(API_ROUTES.hostRevoke, { hostId: revoked.id }))
      ).json<HostView>();
      const rejoined = (
        await admin.post(apiPath(API_ROUTES.hostJoinCode, { hostId: rejoining.host.id }))
      ).json<EnrolledHostView>();
      const newToken = runnerTokenOf(rejoined);

      expect((await restore(backup)).hostsRestored).toEqual([]);
      expect(authenticated(revokedToken)).toBeNull();
      expect(authenticated(oldToken)).toBeNull();
      expect(authenticated(newToken)).toBe("Rowan");
      // Its name stays free for a new host, as revoking left it.
      expect(database().select().from(hosts).where(eq(hosts.id, revoked.id)).get()!.label).toBe(freedName);
    });

    // FIX-249: read-only keys, of every scope, stay as they are now, as runners do.
    const newKey = async (name: string) =>
      (await admin.post(API_ROUTES.widgetKeys, { name, scope: WIDGET_KEY_SCOPE.widget })).json<CreatedWidgetKeyView>();
    const jarvisKey = () => controlPlane.services.widgetKeysService.create(keyActor(), "Jarvis", JARVIS_KEY_SCOPE);
    const keyActor = () => ({
      userId: database().select().from(users).get()!.id,
      username: "admin",
      ip: "127.0.0.1",
      requestId: "test",
    });
    const opens = (secret: string, scope: typeof WIDGET_KEY_SCOPE.widget | typeof JARVIS_KEY_SCOPE) =>
      controlPlane.services.widgetKeysService.authenticate(secret, scope);

    it("keeps a read-only key revoked since the backup revoked, and one made since working, Jarvis's too", async () => {
      const revoked = await newKey("Homepage");
      const jarvis = jarvisKey();
      const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
      await admin.delete(apiPath(API_ROUTES.widgetKey, { keyId: revoked.key.id }));
      controlPlane.services.widgetKeysService.revoke(keyActor(), jarvis.key.id);
      const made = await newKey("Dashboard");

      await restore(backup);

      expect(opens(revoked.secret, WIDGET_KEY_SCOPE.widget)).toBe(false);
      expect(opens(jarvis.secret, JARVIS_KEY_SCOPE)).toBe(false);
      expect(opens(made.secret, WIDGET_KEY_SCOPE.widget)).toBe(true);
      const listed = controlPlane.services.widgetKeysService.list().map(({ name }) => name);
      expect(listed).toEqual(["Dashboard"]);
    });

    it("lets a read-only key only another installation's backup has work as that backup says", async () => {
      const elsewhere = await newKey("Homepage");
      const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
      // As if the backup came from another installation: this one has never known the key.
      database().delete(widgetKeys).where(eq(widgetKeys.id, elsewhere.key.id)).run();

      await restore(backup);

      expect(opens(elsewhere.secret, WIDGET_KEY_SCOPE.widget)).toBe(true);
    });

    it("lets a host this installation does not know in with the backup's token, and says so first", async () => {
      const elsewhere = await enroll("Cedar");
      const token = runnerTokenOf(elsewhere);
      const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
      // As if the backup came from another installation: this one has never known the host.
      database().delete(hosts).where(eq(hosts.id, elsewhere.host.id)).run();

      expect((await restore(backup)).hostsRestored).toEqual(["Cedar"]);
      expect(authenticated(token)).toBe("Cedar");
    });
  });

  function seedApplicationWork(hostId: string) {
    const sqlite = controlPlane.services.databaseHandle.sqlite,
      now = controlPlane.clock.now,
      plan = randomUUID();
    sqlite
      .prepare(
        "INSERT INTO application_backup_plans(id,host_id,revision,definition_json,enabled,next_due_at,created_at,updated_at) VALUES(?,?,1,'{}',1,?,?,?)",
      )
      .run(plan, hostId, now, now, now);
    const queued = randomUUID(),
      running = randomUUID(),
      artifact = randomUUID(),
      rollout = randomUUID();
    for (const [id, status] of [
      [queued, "queued"],
      [running, "running"],
    ])
      sqlite
        .prepare(
          "INSERT INTO application_backup_runs(id,plan_id,host_id,operation,status,task_json,request_key,created_at) VALUES(?,?,?,'restore',?,'{}',?,?)",
        )
        .run(id, plan, hostId, status, id, now);
    sqlite
      .prepare(
        "INSERT INTO application_backup_artifacts(id,plan_id,host_id,capture_run_id,key_ciphertext,recipient,status,created_at) VALUES(?,?,?,?,?,'public-recipient','ready',?)",
      )
      .run(artifact, plan, hostId, running, SEALED_BACKUP_KEY, now);
    sqlite
      .prepare("INSERT INTO rollouts VALUES(?,?,?,?)")
      .run(
        rollout,
        now,
        now,
        JSON.stringify({ id: rollout, status: "ready", updatedAt: now, reason: null, targets: [], current: 0 }),
      );
    return { plan, queued, running, artifact, rollout };
  }
  function assertApplicationSettled(sqlite: Database.Database, ids: ReturnType<typeof seedApplicationWork>) {
    expect(sqlite.prepare("SELECT status,failure FROM application_backup_runs WHERE id=?").get(ids.queued)).toEqual({
      status: "failed",
      failure: APPLICATION_BACKUP_FAILURE.databaseRestored,
    });
    expect(sqlite.prepare("SELECT status FROM application_backup_runs WHERE id=?").get(ids.running)).toEqual({
      status: "recovery-required",
    });
    expect(sqlite.prepare("SELECT enabled,next_due_at FROM application_backup_plans WHERE id=?").get(ids.plan)).toEqual(
      { enabled: 0, next_due_at: null },
    );
    expect(
      sqlite.prepare("SELECT key_ciphertext FROM application_backup_artifacts WHERE id=?").get(ids.artifact),
    ).toEqual({ key_ciphertext: SEALED_BACKUP_KEY });
    const rollout = sqlite.prepare("SELECT state_json FROM rollouts WHERE id=?").get(ids.rollout) as {
      state_json: string;
    };
    expect(JSON.parse(rollout.state_json)).toMatchObject({ status: "held" });
  }
  it("settles stale application approvals and holds schedules/rollouts on online restore", async () => {
    const { host } = await seedFleet();
    const ids = seedApplicationWork(host.id);
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const preview = (
      await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))
    ).json<RestorePreviewView>();
    expect((await confirm(preview)).statusCode).toBe(200);
    assertApplicationSettled(controlPlane.services.databaseHandle.sqlite, ids);
    await controlPlane.services.applicationBackups.schedule();
    assertApplicationSettled(controlPlane.services.databaseHandle.sqlite, ids);
    expect(controlPlane.stdout.join(" ")).toContain(ids.running);
  });
  it("applies the same application settlement during offline restore", async () => {
    const { host } = await seedFleet();
    const ids = seedApplicationWork(host.id);
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const backupPath = join(controlPlane.services.backupService.backupsDirectory, backup.fileName),
      databasePath = controlPlane.services.databaseHandle.path;
    await controlPlane.app.close();
    controlPlane.services.databaseHandle.close();
    await restoreOffline(
      (handle) => new AuditLog(handle, () => {}),
      { databasePath, temporaryDirectory: join(databasePath, "..", "tmp"), passphrase: TEST_BACKUP_PASSPHRASE },
      backupPath,
      Date.now(),
    );
    const restored = new DatabaseHandle(databasePath);
    try {
      assertApplicationSettled(restored.sqlite, ids);
    } finally {
      restored.close();
    }
    controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
  });

  it("cancels an approved action the host had not run yet", async () => {
    const { host } = await seedFleet();
    const backupWithWork = async () => {
      const now = controlPlane.clock.now;
      const adminRow = database().select().from(users).get()!;
      controlPlane.services.databaseHandle.sqlite
        .prepare(
          "insert into approvals (id, incident_id, decided_by, choice, decided_at) values (?, ?, ?, 'restart', ?)",
        )
        .run("22222222-2222-4222-8222-222222222222", "11111111-1111-4111-8111-111111111111", adminRow.id, now);
      database()
        .insert(workItems)
        .values({
          id: "33333333-3333-4333-8333-333333333333",
          hostId: host.id,
          incidentId: "11111111-1111-4111-8111-111111111111",
          approvalId: "22222222-2222-4222-8222-222222222222",
          action: "restart",
          target: "paperless",
          status: "pending",
          createdAt: now,
          expiresAt: now + 60_000,
        })
        .run();
      return (await admin.post(API_ROUTES.backups)).json<BackupView>();
    };
    const backup = await backupWithWork();
    const preview = (
      await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))
    ).json<RestorePreviewView>();
    await confirm(preview);
    expect(database().select().from(workItems).get()!.status).toBe("cancelled");
  });

  it("never lets a container action asked for before the backup reach the runner after a restore", async () => {
    const { host, token } = await seedFleet();
    database()
      .insert(jobs)
      .values({
        id: "44444444-4444-4444-8444-444444444444",
        hostId: host.id,
        containerName: "paperless",
        action: "stop",
        status: "pending",
        createdAt: controlPlane.clock.now,
        expiresAt: controlPlane.clock.now + 60_000,
      })
      .run();
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const preview = (
      await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))
    ).json<RestorePreviewView>();
    await confirm(preview);
    expect(database().select().from(jobs).get()).toMatchObject({
      status: "expired",
      outcome: "Cancelled by a restore: an action asked for before it never runs.",
    });
    const work = await controlPlane.runnerApp.inject({
      method: "GET",
      url: RUNNER_ROUTES.work,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(work.json()).toMatchObject({ jobs: [] });
  });

  it("leaves the live database untouched when the restored file fails halfway", async () => {
    await seedFleet();
    const crafted = sqliteBytes((sqlite) => {
      sqlite.exec(identityMigration.sql);
      // Migration 2 will try to create this table again, after the file is already in place.
      sqlite.exec("CREATE TABLE incidents (id TEXT PRIMARY KEY)");
      sqlite.pragma("user_version = 1");
    });
    const preview = (await upload(await encryptBackup(crafted, TEST_BACKUP_PASSPHRASE))).json<RestorePreviewView>();
    expect(preview.schemaVersion).toBe(1);
    const failed = await confirm(preview);
    expect(failed.statusCode).toBe(500);
    expect(usernames()).toEqual(["admin"]);
    expect(
      database()
        .select()
        .from(hosts)
        .all()
        .map((host) => host.label),
    ).toEqual(["HP"]);
    expect((await admin.get(API_ROUTES.hosts)).statusCode).toBe(200);
  });

  // FIX-260: each kind of backup is kept by its own count, and a restore never prunes the file it restores from.
  describe("the backups kept", () => {
    const backupsHere = async () => controlPlane.services.backupService.list();
    const make = async (origin: BackupOrigin, count: number) => {
      const made: string[] = [];
      for (let index = 0; index < count; index += 1) {
        controlPlane.clock.now += 60_000;
        made.push((await controlPlane.services.backupService.create(origin, null)).fileName);
      }
      return made;
    };
    const restoreOf = async (fileName: string) => {
      const owner = database().select().from(users).get()!;
      const actor = { userId: owner.id, username: owner.username, ip: "127.0.0.1", requestId: "test" };
      const { restoreService } = controlPlane.services;
      controlPlane.clock.now += 60_000;
      const preview = await restoreService.prepareStored(actor, fileName);
      return restoreService.confirm(actor, preview.restoreId);
    };

    it("restores the oldest of fourteen nightly backups twice, keeping it and both safety backups", async () => {
      const nightly = await make(BACKUP_ORIGIN.scheduled, BACKUP_RETENTION_COUNT);
      const oldest = nightly[0]!;

      const first = await restoreOf(oldest);
      const second = await restoreOf(oldest);

      const kept = (await backupsHere()).map(({ fileName }) => fileName);
      expect(kept).toContain(oldest);
      expect(kept).toEqual(expect.arrayContaining([first.safetyBackup, second.safetyBackup, ...nightly]));
    });

    it("lets a person's own backups beyond the count push out only their own oldest", async () => {
      const nightly = await make(BACKUP_ORIGIN.scheduled, 3);
      const { safetyBackup } = await restoreOf(nightly[0]!);
      const manual = await make(BACKUP_ORIGIN.manual, BACKUP_RETENTION_COUNT + 2);

      const kept = (await backupsHere()).map(({ fileName }) => fileName);
      expect(kept).toEqual(expect.arrayContaining([...nightly, safetyBackup, ...manual.slice(2)]));
      expect(kept).not.toContain(manual[0]);
      expect(kept).not.toContain(manual[1]);
    });

    it("never prunes a backup under review, though it is the oldest of its kind", async () => {
      const nightly = await make(BACKUP_ORIGIN.scheduled, BACKUP_RETENTION_COUNT);
      const owner = database().select().from(users).get()!;
      const actor = { userId: owner.id, username: owner.username, ip: "127.0.0.1", requestId: "test" };
      await controlPlane.services.restoreService.prepareStored(actor, nightly[0]!);

      await make(BACKUP_ORIGIN.scheduled, 1);

      const kept = (await backupsHere()).map(({ fileName }) => fileName);
      // Kept beside the fourteen newest while it is under review.
      expect(kept).toContain(nightly[0]);
      expect(kept).toHaveLength(BACKUP_RETENTION_COUNT + 1);
    });
  });

  it("keeps one restore in preparation per person", async () => {
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const prepare = async () =>
      (await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))).json<RestorePreviewView>();
    const first = await prepare();
    const second = await prepare();
    const waiting = readdirSync(controlPlane.services.backupService.temporaryDirectory).filter((name) =>
      name.endsWith(".restore"),
    );
    expect(waiting).toHaveLength(1);
    expect((await confirm(first)).json()).toEqual({ error: "restore_not_found" });
    expect((await confirm(second)).statusCode).toBe(200);
  });

  it("forgets restores in preparation when the process starts again", async () => {
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const preview = (
      await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))
    ).json<RestorePreviewView>();
    await controlPlane.services.restoreService.clearPending();
    expect(existsSync(controlPlane.services.backupService.temporaryDirectory)).toBe(false);
    expect((await confirm(preview)).json()).toEqual({ error: "restore_not_found" });
  });

  it("confirms nothing once the restore it prepared is cancelled", async () => {
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const preview = (
      await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))
    ).json<RestorePreviewView>();
    const cancelled = await admin.request({
      method: "DELETE",
      url: apiPath(API_ROUTES.restore, { restoreId: preview.restoreId }),
    });
    expect(cancelled.statusCode).toBe(204);
    expect((await confirm(preview)).json()).toEqual({ error: "restore_not_found" });
  });

  describe("an uploaded file", () => {
    const validAutohealBytes = () =>
      sqliteBytes((sqlite) => {
        sqlite.exec(identityMigration.sql);
        sqlite.pragma("user_version = 1");
      });

    it.each([
      [
        "truncated",
        async () => (await encryptBackup(validAutohealBytes(), TEST_BACKUP_PASSPHRASE)).subarray(0, 200),
        "backup_unreadable",
      ],
      [
        "tampered with (one bit flipped)",
        async () => {
          const bytes = await encryptBackup(validAutohealBytes(), TEST_BACKUP_PASSPHRASE);
          bytes[bytes.length - 40]! ^= 1;
          return bytes;
        },
        "backup_unreadable",
      ],
      [
        "encrypted with another passphrase (a forgery)",
        async () => encryptBackup(validAutohealBytes(), "someone-elses-passphrase-0123456789"),
        "backup_unreadable",
      ],
      ["not encrypted at all", async () => validAutohealBytes(), "backup_unreadable"],
      [
        "not a database",
        async () => encryptBackup(Buffer.from("hello, not sqlite"), TEST_BACKUP_PASSPHRASE),
        "not_an_autoheal_database",
      ],
      [
        "some other application's database",
        async () =>
          encryptBackup(
            sqliteBytes((sqlite) => sqlite.exec("CREATE TABLE notes (body TEXT)")),
            TEST_BACKUP_PASSPHRASE,
          ),
        "not_an_autoheal_database",
      ],
      [
        "from a newer Autoheal",
        async () =>
          encryptBackup(
            sqliteBytes((sqlite) => {
              sqlite.exec(identityMigration.sql);
              sqlite.pragma("user_version = 99");
            }),
            TEST_BACKUP_PASSPHRASE,
          ),
        "backup_too_new",
      ],
    ])("is refused when %s, and nothing changes", async (_case, bytes, error) => {
      const response = await upload(await bytes());
      expect(response.statusCode).toBe(422);
      expect(response.json()).toEqual({ error });
      expect(usernames()).toEqual(["admin"]);
    });

    it("is refused when too large, before it is read", async () => {
      const response = await upload(Buffer.alloc(RESTORE_UPLOAD_LIMIT_BYTES + 1));
      expect(response.statusCode).toBe(413);
      expect(response.json()).toEqual({ error: "payload_too_large" });
    });

    it("is refused when another backup passphrase sealed its sign-in codes", async () => {
      const crafted = sqliteBytes((sqlite) => {
        sqlite.exec(identityMigration.sql);
        sqlite.pragma("user_version = 1");
        const foreign = SecretBox.fromPassphrase("another-backup-passphrase-0123456789abcdef").seal(SEED);
        sqlite.prepare(ADD_ENROLLED_ADMIN).run(randomUUID(), "elsewhere", foreign);
      });
      const refused = await upload(await encryptBackup(crafted, TEST_BACKUP_PASSPHRASE));
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toEqual({
        error: "backup_secrets_unreadable",
        kinds: [{ kind: STORED_SECRET_KIND.authenticator, count: 1 }],
      });
      expect(usernames()).toEqual(["admin"]);
    });

    // FIX-247: a backup whose sign-in codes open, but whose registry passwords and backup keys do not.
    it("is refused, saying which kinds, when another passphrase sealed only its other values", async () => {
      const otherPassphrase = "another-backup-passphrase-0123456789abcdef";
      const foreignKey = Buffer.from(await encryptBackup(Buffer.from("AGE-SECRET-KEY-1"), otherPassphrase));
      const crafted = sqliteBytes((sqlite) => {
        sqlite.exec(identityMigration.sql);
        sqlite.pragma("user_version = 1");
        sqlite.exec("CREATE TABLE registry_credentials (id TEXT, sealed_password TEXT NOT NULL)");
        sqlite.exec("CREATE TABLE application_backup_artifacts (id TEXT, key_ciphertext TEXT, status TEXT)");
        const foreign = SecretBox.fromPassphrase(otherPassphrase).seal("registry-password");
        sqlite.prepare("INSERT INTO registry_credentials VALUES ('r1', ?)").run(foreign);
        sqlite
          .prepare("INSERT INTO application_backup_artifacts VALUES ('a1', ?, 'ready')")
          .run(foreignKey.toString("base64"));
      });
      const refused = await upload(await encryptBackup(crafted, TEST_BACKUP_PASSPHRASE));
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toEqual({
        error: "backup_secrets_unreadable",
        kinds: [
          { kind: STORED_SECRET_KIND.registry, count: 1 },
          { kind: STORED_SECRET_KIND.applicationBackupKey, count: 1 },
        ],
      });
      expect(usernames()).toEqual(["admin"]);
    });

    it("restores a backup made by another instance with the same passphrase, and its owner with it", async () => {
      const other = await startTestControlPlane({ databasePath: databaseFile() });
      const otherAdmin = (await fullySignedInAdmin(other)).client;
      other.services.databaseHandle.database.update(users).set({ username: "from-elsewhere" }).run();
      const otherBackup = (await otherAdmin.post(API_ROUTES.backups)).json<BackupView>();
      const bytes = readFileSync(join(other.services.backupService.backupsDirectory, otherBackup.fileName));
      await other.app.close();
      await other.runnerApp.close();

      const preview = (await upload(bytes)).json<RestorePreviewView>();
      expect(preview).toMatchObject({ source: "uploaded", owner: "from-elsewhere", ownerChanges: true });
      expect((await confirm(preview)).statusCode).toBe(200);
      expect(usernames()).toEqual(["from-elsewhere"]);
    });

    it("keeps one owner when a backup from before Autoheal was one person's comes back", async () => {
      await addLegacyPeople(controlPlane.services.databaseHandle, [
        { username: "cedar", role: "admin" },
        { username: "rowan" },
      ]);
      const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
      const preview = (
        await admin.post(apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))
      ).json<RestorePreviewView>();
      expect(preview).toMatchObject({ owner: "admin", ownerChanges: false });
      expect((await confirm(preview)).statusCode).toBe(200);
      const people = database().select({ username: users.username, status: users.status }).from(users).all();
      expect(people.sort((one, other) => one.username.localeCompare(other.username))).toEqual([
        { username: "admin", status: "active" },
        { username: "cedar", status: "deactivated" },
        { username: "rowan", status: "deactivated" },
      ]);
      expect(controlPlane.stdout.join("")).toContain('"action":"user.one_owner_kept"');
    });

    it("is refused when it cannot say whose it is, and nothing changes", async () => {
      const crafted = sqliteBytes((sqlite) => {
        sqlite.exec(identityMigration.sql);
        sqlite.pragma("user_version = 1");
        sqlite.prepare(ADD_ENROLLED_ADMIN).run(randomUUID(), "cedar", SEED);
        sqlite.prepare(ADD_ENROLLED_ADMIN).run(randomUUID(), "rowan", SEED);
      });
      const refused = await upload(await encryptBackup(crafted, TEST_BACKUP_PASSPHRASE));
      expect(refused.statusCode).toBe(422);
      expect(refused.json()).toEqual({ error: "backup_owner_unclear" });
      expect(usernames()).toEqual(["admin"]);
    });
  });

  it("leaves the previous database in place when a command-line restore will not open", async () => {
    await admin.post(API_ROUTES.hosts, { label: "After-backup" });
    const crafted = sqliteBytes((sqlite) => {
      sqlite.exec(identityMigration.sql);
      sqlite.exec("CREATE TABLE incidents (id TEXT PRIMARY KEY)");
      sqlite.pragma("user_version = 1");
    });
    const brokenBackup = join(mkdtempSync(join(tmpdir(), "autoheal-broken-")), "broken.sqlite.age");
    writeFileSync(brokenBackup, await encryptBackup(crafted, TEST_BACKUP_PASSPHRASE));
    const databasePath = controlPlane.services.databaseHandle.path;
    await controlPlane.app.close();
    controlPlane.services.databaseHandle.close();
    // What an online restore that was cut short left: nothing here has taken its place yet.
    const recordPath = join(dirname(databasePath), RESTORE_JOURNAL_FILE);
    writeFileSync(recordPath, "the record of a restore that was cut short");

    const attempt = restoreOffline(
      (handle) => new AuditLog(handle, () => undefined),
      { databasePath, temporaryDirectory: join(databasePath, "..", "tmp"), passphrase: TEST_BACKUP_PASSPHRASE },
      brokenBackup,
      Date.now(),
    );
    await expect(attempt).rejects.toThrow();
    expect(readdirSync(dirname(databasePath)).filter((name) => name.includes("before-restore"))).toEqual([]);
    expect(existsSync(recordPath)).toBe(true);
    const intact = new DatabaseHandle(databasePath);
    expect(
      intact.database
        .select()
        .from(hosts)
        .all()
        .map((host) => host.label),
    ).toEqual(["After-backup"]);
    intact.close();
    controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
  });

  it("leaves a start no session from the backup's day when a command-line restore is cut short", async () => {
    const now = controlPlane.clock.now;
    const sessionsIn = (handle: DatabaseHandle) => new SessionStore(handle, () => now);
    const owner = database().select().from(users).get()!;
    const { token } = sessionsIn(controlPlane.services.databaseHandle).create(
      owner.id,
      { ip: "192.168.10.20", userAgent: null },
      true,
    );
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const backupPath = join(controlPlane.services.backupService.backupsDirectory, backup.fileName);
    // Signed out everywhere once the backup was made, which still holds that session.
    sessionsIn(controlPlane.services.databaseHandle).deleteForUser(owner.id);
    const databasePath = controlPlane.services.databaseHandle.path;
    const temporaryDirectory = join(dirname(databasePath), "tmp");
    await controlPlane.app.close();
    controlPlane.services.databaseHandle.close();
    // Whether a start would let that session in, from whatever is in the database's place.
    const signsIn = () => {
      const live = new DatabaseHandle(databasePath);
      try {
        return sessionsIn(live).resolve(token) !== null;
      } finally {
        live.close();
      }
    };
    const restore = (auditLogFactory: (handle: DatabaseHandle) => AuditLog) =>
      restoreOffline(
        auditLogFactory,
        { databasePath, temporaryDirectory, passphrase: TEST_BACKUP_PASSPHRASE },
        backupPath,
        now,
      );
    let signsInWhenKilled: boolean | undefined;

    const killed = restore(() => {
      signsInWhenKilled = signsIn();
      throw new Error("killed");
    });

    await expect(killed).rejects.toThrow("killed");
    expect(signsInWhenKilled).toBe(false);
    expect(signsIn()).toBe(false);
    expect(readdirSync(temporaryDirectory).filter((name) => name.includes(RESTORE_SUFFIX))).toEqual([]);
    await restore((handle) => new AuditLog(handle, () => undefined));
    expect(signsIn()).toBe(false);
    controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
  });

  it("leaves the database in place when what settling changed would not go with the restored file", async () => {
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const backupPath = join(controlPlane.services.backupService.backupsDirectory, backup.fileName);
    await admin.post(API_ROUTES.hosts, { label: "After-backup" });
    const databasePath = controlPlane.services.databaseHandle.path;
    await controlPlane.app.close();
    controlPlane.services.databaseHandle.close();
    const close = DatabaseHandle.prototype.close;
    // As when SQLite cannot fold its write-ahead log into the file as it closes, for want of room say.
    vi.spyOn(DatabaseHandle.prototype, "close").mockImplementation(function (this: DatabaseHandle) {
      close.call(this);
      writeFileSync(`${this.path}${SQLITE_WAL_SUFFIX}`, "");
    });

    const outcome = await restoreOffline(
      (handle) => new AuditLog(handle, () => undefined),
      { databasePath, temporaryDirectory: join(dirname(databasePath), "tmp"), passphrase: TEST_BACKUP_PASSPHRASE },
      backupPath,
      Date.now(),
    ).catch((error: Error) => error.message);

    vi.restoreAllMocks();
    expect(outcome).toBe(RESTORE_MESSAGES.notWhole);
    const intact = new DatabaseHandle(databasePath);
    expect(
      intact.database
        .select()
        .from(hosts)
        .all()
        .map((host) => host.label),
    ).toEqual(["After-backup"]);
    intact.close();
    controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
  });

  describe("who may act as each host, on a command-line restore", () => {
    // The fleet with its backup made, then the control plane stopped, as the command runs.
    // `beforeBackup` may hand back what to do after it too.
    const stoppedAfterBackup = async (
      sinceBackup: (hostId: string) => Promise<unknown>,
      beforeBackup: () => Promise<() => Promise<unknown>> = async () => async () => undefined,
    ) => {
      const { host } = await seedFleet();
      const after = await beforeBackup();
      const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
      await sinceBackup(host.id);
      await after();
      const databasePath = controlPlane.services.databaseHandle.path;
      await controlPlane.app.close();
      controlPlane.services.databaseHandle.close();
      return {
        hostId: host.id,
        databasePath,
        backupPath: join(controlPlane.services.backupService.backupsDirectory, backup.fileName),
      };
    };
    const restoreFromCommandLine = (databasePath: string, backupPath: string) =>
      restoreOffline(
        (handle) => new AuditLog(handle, () => undefined),
        { databasePath, temporaryDirectory: join(dirname(databasePath), "tmp"), passphrase: TEST_BACKUP_PASSPHRASE },
        backupPath,
        Date.now(),
      );
    const statusAfter = (databasePath: string, hostId: string) => {
      const restored = new DatabaseHandle(databasePath);
      try {
        return restored.database.select().from(hosts).where(eq(hosts.id, hostId)).get()!.status;
      } finally {
        restored.close();
      }
    };

    it("keeps out a runner revoked since the backup", async () => {
      const { hostId, databasePath, backupPath } = await stoppedAfterBackup((id) =>
        admin.post(apiPath(API_ROUTES.hostRevoke, { hostId: id })),
      );

      await restoreFromCommandLine(databasePath, backupPath);

      expect(statusAfter(databasePath, hostId)).toBe("revoked");
      controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
    });

    it("keeps a read-only key revoked since the backup revoked", async () => {
      let secret = "";
      const { databasePath, backupPath } = await stoppedAfterBackup(
        async () => undefined,
        async () => {
          const created = (
            await admin.post(API_ROUTES.widgetKeys, { name: "Homepage", scope: WIDGET_KEY_SCOPE.widget })
          ).json<CreatedWidgetKeyView>();
          secret = created.secret;
          return async () => admin.delete(apiPath(API_ROUTES.widgetKey, { keyId: created.key.id }));
        },
      );

      await restoreFromCommandLine(databasePath, backupPath);

      controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
      const restored = new DatabaseHandle(databasePath);
      try {
        const keys = restored.database.select().from(widgetKeys).all();
        expect(keys).toHaveLength(1);
        expect(keys[0]!.revokedAt).not.toBeNull();
        expect(secret).not.toBe("");
      } finally {
        restored.close();
      }
    });

    it("says so when the database it replaces cannot say who may act as each host now", async () => {
      const { hostId, databasePath, backupPath } = await stoppedAfterBackup(async () => undefined);
      writeFileSync(databasePath, "not a database any more");
      const printed = vi.spyOn(console, "log").mockImplementation(() => undefined);
      let said = "";
      try {
        await restoreFromCommandLine(databasePath, backupPath);
        said = printed.mock.calls.flat().join("\n");
      } finally {
        vi.restoreAllMocks();
      }

      expect(said).toContain(RESTORE_MESSAGES.credentialsNotKept);
      expect(statusAfter(databasePath, hostId)).toBe("active");
      controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
    });
  });

  it("seals the sign-in codes an older backup brings back in plain text", async () => {
    const crafted = sqliteBytes((sqlite) => {
      sqlite.exec(identityMigration.sql);
      sqlite.pragma("user_version = 1");
      sqlite.prepare(ADD_ENROLLED_ADMIN).run(randomUUID(), "older", SEED);
    });
    const olderBackup = join(mkdtempSync(join(tmpdir(), "autoheal-older-")), "older.sqlite.age");
    writeFileSync(olderBackup, await encryptBackup(crafted, TEST_BACKUP_PASSPHRASE));
    const databasePath = controlPlane.services.databaseHandle.path;
    await controlPlane.app.close();
    controlPlane.services.databaseHandle.close();

    await restoreOffline(
      (handle) => new AuditLog(handle, () => undefined),
      { databasePath, temporaryDirectory: join(databasePath, "..", "tmp"), passphrase: TEST_BACKUP_PASSPHRASE },
      olderBackup,
      Date.now(),
    );
    const restored = new DatabaseHandle(databasePath);
    const { totpSecret } = restored.database.select().from(users).where(eq(users.username, "older")).get()!;
    restored.close();
    expect(totpSecret).not.toContain(SEED);
    expect(SecretBox.fromPassphrase(TEST_BACKUP_PASSPHRASE).open(totpSecret!)).toBe(SEED);
    controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
  });

  it("restores from the command line with the control plane stopped, keeping the old file", async () => {
    const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
    const backupPath = join(controlPlane.services.backupService.backupsDirectory, backup.fileName);
    await admin.post(API_ROUTES.hosts, { label: "After-backup" });
    const databasePath = controlPlane.services.databaseHandle.path;
    await controlPlane.app.close();
    controlPlane.services.databaseHandle.close();

    const stdout: string[] = [];
    const now = Date.now();
    const result = await restoreOffline(
      (handle) => new AuditLog(handle, (line) => stdout.push(line)),
      { databasePath, temporaryDirectory: join(databasePath, "..", "tmp"), passphrase: TEST_BACKUP_PASSPHRASE },
      backupPath,
      now,
    );
    const previousKeptAt = result.previousKeptAt!;
    expect(existsSync(previousKeptAt)).toBe(true);
    const restored = new DatabaseHandle(databasePath);
    expect(
      restored.database
        .select()
        .from(users)
        .all()
        .map((user) => user.username),
    ).toEqual(["admin"]);
    expect(restored.database.select().from(hosts).all()).toEqual([]);
    // The old file is kept as long as the local backups reach back, and the daily sweep lets it go after.
    const sweptAt = (moment: number) =>
      new RetentionSweep(restored, new AuditLog(restored, () => undefined), () => moment).sweep();
    expect(sweptAt(now + SET_ASIDE_KEPT_MILLISECONDS)).toMatchObject({ previousDatabases: 0 });
    expect(existsSync(previousKeptAt)).toBe(true);
    expect(sweptAt(now + SET_ASIDE_KEPT_MILLISECONDS + 1)).toMatchObject({ previousDatabases: 1 });
    expect(existsSync(previousKeptAt)).toBe(false);
    restored.close();
    expect(stdout.join("")).toContain("command_line");
    controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
  });

  it.each([
    { left: "a record of its swap", record: { phase: RESTORE_PHASE.settling } },
    { left: "a record nobody can read", record: null },
  ])(
    "restores from the command line after an online one cut short, which left $left, so it starts",
    async ({ record }) => {
      const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
      const backupPath = join(controlPlane.services.backupService.backupsDirectory, backup.fileName);
      await admin.post(API_ROUTES.hosts, { label: "After-backup" });
      const databasePath = controlPlane.services.databaseHandle.path;
      await controlPlane.app.close();
      controlPlane.services.databaseHandle.close();
      const folder = dirname(databasePath);
      const copyPath = `${databasePath}${ROLLBACK_SUFFIX}`;
      const copied = "the database from before the one cut short";
      writeFileSync(copyPath, copied);
      const details = { version: 1, restoreId: randomUUID(), databasePath, snapshotPath: "", rollbackPath: copyPath };
      writeFileSync(
        join(folder, RESTORE_JOURNAL_FILE),
        record === null ? "not valid JSON" : JSON.stringify({ ...details, ...record, safetyBackup: backup.fileName }),
      );
      expect(() => clearRestoreLeftover(folder, databasePath)).toThrow();

      const discard = RestoreJournal.prototype.discard;
      let restored: DatabaseHandle | undefined;
      let openAsTheRecordWent: boolean | undefined;
      vi.spyOn(RestoreJournal.prototype, "discard").mockImplementation(function (this: RestoreJournal) {
        openAsTheRecordWent = restored!.isOpen;
        discard.call(this);
      });
      const printed = vi.spyOn(console, "log").mockImplementation(() => undefined);

      const now = Date.now();
      const result = await restoreOffline(
        (handle) => new AuditLog((restored = handle), () => undefined),
        { databasePath, temporaryDirectory: join(folder, "tmp"), passphrase: TEST_BACKUP_PASSPHRASE },
        backupPath,
        now,
      );

      const said = printed.mock.calls.flat().join("\n");
      vi.restoreAllMocks();
      expect(() => clearRestoreLeftover(folder, databasePath)).not.toThrow();
      // SQLite puts the last of it on the disk as it closes: a power cut before that must still find the record.
      expect(openAsTheRecordWent).toBe(false);
      expect(existsSync(join(folder, RESTORE_JOURNAL_FILE))).toBe(false);
      // Both databases from before are kept, neither in the other's place: the one replaced now, and that one's copy.
      const keptCopies = readdirSync(folder)
        .filter((name) => name.startsWith(`${basename(copyPath)}-`))
        .map((name) => join(folder, name))
        .filter((path) => path !== result.previousKeptAt);
      expect(keptCopies.map((path) => readFileSync(path, "utf8"))).toEqual([copied]);
      expect(said).toContain(keptCopies[0]);
      expect(existsSync(copyPath)).toBe(false);
      const replaced = new Database(result.previousKeptAt!, { readonly: true });
      expect(replaced.prepare("SELECT label FROM hosts").all()).toEqual([{ label: "After-backup" }]);
      replaced.close();
      // And both go when their days are over.
      expect(forgetSetAsideDatabases(databasePath, now)).toBe(0);
      expect(forgetSetAsideDatabases(databasePath, now + SET_ASIDE_KEPT_MILLISECONDS)).toBe(2);
      controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
    },
  );

  describe("a command-line restore whose files will not move", () => {
    const SET_ASIDE_MARK = "before-restore";
    const LEFT_IN_LOG = "written last, and only in the write-ahead log";

    afterEach(async () => {
      moves.refused = () => false;
      controlPlane = await startTestControlPlane({ databasePath: databaseFile() });
    });

    // A backup, then a host added since, then the control plane stopped, as the command runs.
    const stoppedAfterBackup = async () => {
      const backup = (await admin.post(API_ROUTES.backups)).json<BackupView>();
      const backupPath = join(controlPlane.services.backupService.backupsDirectory, backup.fileName);
      await admin.post(API_ROUTES.hosts, { label: "After-backup" });
      const databasePath = controlPlane.services.databaseHandle.path;
      await controlPlane.app.close();
      controlPlane.services.databaseHandle.close();
      const folder = dirname(databasePath);
      const restore = (now = Date.now()) =>
        restoreOffline(
          (handle) => new AuditLog(handle, () => undefined),
          { databasePath, temporaryDirectory: join(folder, "tmp"), passphrase: TEST_BACKUP_PASSPHRASE },
          backupPath,
          now,
        );
      return { databasePath, folder, restore, backupPath, fileName: backup.fileName };
    };
    const read = <Row>(path: string, sql: string) => {
      const sqlite = new Database(path, { readonly: true });
      try {
        return sqlite.prepare(sql).all() as Row[];
      } finally {
        sqlite.close();
      }
    };
    const hostsIn = (path: string) =>
      read<{ label: string }>(path, "SELECT label FROM hosts").map((host) => host.label);
    const setAsideIn = (folder: string) => readdirSync(folder).filter((name) => name.includes(SET_ASIDE_MARK));
    // As a control plane that was killed leaves its database: the last write in the write-ahead log, not in the file.
    const leaveLastWriteInLog = (databasePath: string) => {
      const log = `${databasePath}${SQLITE_WAL_SUFFIX}`;
      const sqlite = new Database(databasePath);
      sqlite.pragma("wal_autocheckpoint = 0");
      sqlite.exec("CREATE TABLE left_in_log (note TEXT)");
      sqlite.prepare("INSERT INTO left_in_log VALUES (?)").run(LEFT_IN_LOG);
      copyFileSync(databasePath, `${databasePath}.killed`);
      copyFileSync(log, `${log}.killed`);
      sqlite.close();
      copyFileSync(`${databasePath}.killed`, databasePath);
      copyFileSync(`${log}.killed`, log);
    };
    const leftInLog = (path: string) =>
      read<{ note: string }>(path, "SELECT note FROM left_in_log").map((row) => row.note);

    it("replaces nothing when the database will not move aside, and goes through once it will", async () => {
      const { databasePath, folder, restore } = await stoppedAfterBackup();
      moves.refused = (from) => from === databasePath;

      const refused = await restore().catch((error: Error) => error.message);

      expect(refused).toContain("EBUSY");
      expect(refused).toContain("stays where it was");
      expect(setAsideIn(folder)).toEqual([]);
      expect(readdirSync(join(folder, "tmp")).filter((name) => name.includes(RESTORE_SUFFIX))).toEqual([]);
      expect(hostsIn(databasePath)).toEqual(["After-backup"]);
      moves.refused = () => false;
      const result = await restore();
      expect(hostsIn(result.previousKeptAt!)).toEqual(["After-backup"]);
      expect(hostsIn(databasePath)).toEqual([]);
    });

    it("puts the database back beside its write-ahead log when that will not move", async () => {
      const { databasePath, folder, restore } = await stoppedAfterBackup();
      leaveLastWriteInLog(databasePath);
      moves.refused = (from) => from === `${databasePath}${SQLITE_WAL_SUFFIX}`;

      await expect(restore()).rejects.toThrow("EBUSY");

      expect(setAsideIn(folder)).toEqual([]);
      expect(leftInLog(databasePath)).toEqual([LEFT_IN_LOG]);
      expect(hostsIn(databasePath)).toEqual(["After-backup"]);
    });

    it("sets the write-ahead log aside with its database, never under the one restored", async () => {
      const { databasePath, restore } = await stoppedAfterBackup();
      leaveLastWriteInLog(databasePath);

      const result = await restore();

      expect(existsSync(`${databasePath}${SQLITE_WAL_SUFFIX}`)).toBe(false);
      expect(read(databasePath, "SELECT name FROM sqlite_master WHERE name = 'left_in_log'")).toEqual([]);
      expect(read(databasePath, "PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect(leftInLog(result.previousKeptAt!)).toEqual([LEFT_IN_LOG]);
    });

    it("puts the database back when the backup will not go into its place", async () => {
      const { databasePath, folder, restore } = await stoppedAfterBackup();
      leaveLastWriteInLog(databasePath);
      moves.refused = (from) => from.endsWith(RESTORE_SUFFIX);

      const refused = await restore().catch((error: Error) => error.message);

      expect(refused).toBe(RESTORE_MESSAGES.notReplaced("EBUSY: resource busy or locked"));
      expect(setAsideIn(folder)).toEqual([]);
      expect(leftInLog(databasePath)).toEqual([LEFT_IN_LOG]);
      expect(hostsIn(databasePath)).toEqual(["After-backup"]);
      moves.refused = () => false;
      const result = await restore();
      expect(leftInLog(result.previousKeptAt!)).toEqual([LEFT_IN_LOG]);
      expect(hostsIn(databasePath)).toEqual([]);
    });

    it("keeps the record of a restore cut short until that one's copy is set aside", async () => {
      const { databasePath, folder, restore, fileName } = await stoppedAfterBackup();
      const copyPath = `${databasePath}${ROLLBACK_SUFFIX}`;
      const recordPath = join(folder, RESTORE_JOURNAL_FILE);
      const copied = "the database from before the one cut short";
      writeFileSync(copyPath, copied);
      const record = { version: 1, restoreId: randomUUID(), phase: RESTORE_PHASE.settling, databasePath };
      writeFileSync(
        recordPath,
        JSON.stringify({ ...record, snapshotPath: "", rollbackPath: copyPath, safetyBackup: fileName }),
      );
      moves.refused = (from) => from === copyPath;
      const now = Date.now();

      const refused = await restore(now).catch((error: Error) => error.message);

      const [replaced] = setAsideIn(folder).filter((name) => name !== basename(copyPath));
      expect(refused).toContain(join(folder, replaced!));
      expect(refused).toContain(recordPath);
      expect(hostsIn(join(folder, replaced!))).toEqual(["After-backup"]);
      expect(existsSync(recordPath)).toBe(true);
      expect(readFileSync(copyPath, "utf8")).toBe(copied);
      expect(() => clearRestoreLeftover(folder, databasePath)).toThrow();
      moves.refused = () => false;
      await restore(now);
      expect(existsSync(recordPath)).toBe(false);
      expect(existsSync(copyPath)).toBe(false);
      const kept = setAsideIn(folder).map((name) => readFileSync(join(folder, name), "utf8"));
      expect(kept.filter((text) => text === copied)).toHaveLength(1);
      // The database replaced first, the restored one the second run replaced, and the copy: none over another.
      expect(forgetSetAsideDatabases(databasePath, now + SET_ASIDE_KEPT_MILLISECONDS)).toBe(3);
    });

    it("names no kept database where there was none to replace, as on a new machine", async () => {
      const { databasePath, backupPath, restore } = await stoppedAfterBackup();
      const newMachine = join(mkdtempSync(join(tmpdir(), "autoheal-new-machine-")), basename(databasePath));
      const temporaryDirectory = join(dirname(newMachine), "tmp");

      const result = await restoreOffline(
        (handle) => new AuditLog(handle, () => undefined),
        { databasePath: newMachine, temporaryDirectory, passphrase: TEST_BACKUP_PASSPHRASE },
        backupPath,
        Date.now(),
      );

      expect(result.previousKeptAt).toBeNull();
      expect(setAsideIn(dirname(newMachine))).toEqual([]);
      expect(hostsIn(newMachine)).toEqual([]);
      expect(RESTORE_MESSAGES.done("backup", result.schemaVersion, null)).not.toContain("null");
      await restore();
    });
  });
});
