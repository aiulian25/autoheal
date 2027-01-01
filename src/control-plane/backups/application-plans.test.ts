import { hosts } from "../database/schema.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  startTestControlPlane,
  runnerTokenOf,
  TEST_BACKUP_PASSPHRASE,
  type TestControlPlane,
  type TestClient,
} from "../../../test/support/control-plane.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { heartbeatWith, containerSnapshot } from "../../../test/support/inventory.js";
import { API_ERRORS, API_ROUTES, apiPath, type EnrolledHostView } from "../../shared/api.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";
import {
  APPLICATION_BACKUP_FILES,
  AUDIT_ACTIONS,
  HTTP_STATUS,
  TAR,
  USER_STATUS_DEACTIVATED,
} from "../../shared/constants.js";
import { singleEntryArchive } from "../../runner/tar.js";
import type { HostRow } from "../hosts/hosts-service.js";
import {
  APPLICATION_BACKUP_ARTIFACT_STATUS,
  APPLICATION_BACKUP_OPERATION,
  APPLICATION_BACKUP_RUN_STATUS,
  applicationBackupTaskSchema,
} from "../../shared/application-backups.js";
import { ROLLOUT_STATUS } from "../../shared/rollouts.js";
import {
  APPLICATION_BACKUP_FAILURE,
  APPLICATION_BACKUPS,
  type ApplicationBackupResult,
} from "../../shared/application-backups.js";
import { ApplicationPlansService } from "./application-plans-service.js";
import { settleDispatchedWork } from "./settle-dispatched-work.js";
const definition = {
  version: 1,
  name: "Shared fixture",
  containerName: "app",
  consistency: "coordinated-clean-stop",
  exclusiveDockerWriters: true,
  sqlite: null,
  intervalHours: 1,
  retain: 2,
};
describe("how the backup stores read and write their rows", () => {
  it("names every status and operation, so renaming one cannot leave a query of these files behind", () => {
    const names = [
      ...Object.values(APPLICATION_BACKUP_RUN_STATUS),
      ...Object.values(APPLICATION_BACKUP_ARTIFACT_STATUS),
      ...Object.values(APPLICATION_BACKUP_OPERATION),
      ...Object.values(ROLLOUT_STATUS),
    ];
    const quoted = new RegExp(`["'](${[...new Set(names)].join("|")})["']`);
    for (const file of ["./application-plans-service.ts", "./settle-dispatched-work.ts"]) {
      expect(readFileSync(new URL(file, import.meta.url), "utf8")).not.toMatch(quoted);
    }
  });
});

describe("durable application backup plans", () => {
  let plane: TestControlPlane, admin: TestClient, hostId: string;
  const service = () => plane.services.applicationBackups;
  const actor = () => ({
    userId: plane.services.databaseHandle.sqlite.prepare("SELECT id FROM users WHERE username='admin'").get() as {
      id: string;
    },
    username: "admin",
    ip: "127.0.0.1",
    requestId: randomUUID(),
  });
  function person() {
    const a = actor();
    return { ...a, userId: a.userId.id };
  }
  function host() {
    return plane.services.databaseHandle.database
      .select()
      .from(hosts)
      .all()
      .find((h) => h.id === hostId)! as HostRow;
  }
  beforeEach(async () => {
    plane = await startTestControlPlane();
    admin = (await fullySignedInAdmin(plane)).client;
    const enrolled = (await admin.post(API_ROUTES.hosts, { label: "App-lab" })).json<EnrolledHostView>();
    hostId = enrolled.host.id;
    await plane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      headers: {
        authorization: `Bearer ${runnerTokenOf(enrolled)}`,
        "x-autoheal-capabilities": "application-backups,operation-previews",
      },
      payload: {
        ...heartbeatWith({ dryRun: false, containerAccess: false, containers: [containerSnapshot({ name: "app" })] }),
        applicationBackups: true,
      },
    });
  });
  afterEach(async () => {
    await plane.app.close();
    await plane.runnerApp.close();
  });
  async function plan() {
    const response = await admin.post(API_ROUTES.applicationBackups, { hostId, definition, enabled: true });
    expect(response.statusCode).toBe(200);
    return service().view().plans[0]!.id;
  }
  async function captured() {
    return capturedBy(service(), await plan());
  }
  // An isolated drill of that very backup, answered by its runner: passed unless told otherwise.
  async function drilled(planId: string, artifactId: string, ok = true) {
    const drill = await service().run(person(), planId, { operation: "drill", artifactId, requestKey: randomUUID() });
    await service().take(host());
    await service().complete(host(), {
      id: drill.id,
      artifactId,
      ok,
      message: ok ? "drill passed" : "a file differs from the backup's record",
      writers: ["app", "worker"],
      stopped: [],
    });
  }
  async function capturedBy(backups: ApplicationPlansService, id: string) {
    const run = await backups.run(person(), id, { operation: "capture", requestKey: randomUUID() }),
      tasks = await backups.take(host());
    const task = tasks[0]!;
    const cipher = Buffer.from("age-encryption.org/v1\nsynthetic-encrypted-placeholder"),
      archive = singleEntryArchive({ name: "payload.age", type: TAR.types.file, mode: 0o600, uid: 0, gid: 0 }, cipher);
    await backups.upload(host(), run.id, task.artifactId, Readable.from([archive]));
    const result: ApplicationBackupResult = {
      id: run.id,
      artifactId: task.artifactId,
      ok: true,
      message: "captured",
      writers: ["app", "worker"],
      stopped: [],
      payloadBytes: archive.length,
      payloadSha256: createHash("sha256").update(archive).digest("hex"),
      integrity: "metadata-verified",
      fingerprint: "a".repeat(64),
    };
    await backups.complete(host(), result);
    return { id, run, task, result };
  }
  it("claims once, acknowledges duplicate results and binds artifacts to the reporting host", async () => {
    const { run, task, result } = await captured();
    expect(await service().take(host())).toEqual([]);
    expect(await service().complete(host(), result)).toEqual({ ok: true });
    await expect(service().complete({ ...host(), id: randomUUID() }, result)).rejects.toThrow();
    const saved = plane.services.databaseHandle.sqlite
      .prepare("SELECT * FROM application_backup_runs WHERE id=?")
      .get(run.id) as { task_json: string };
    expect(saved.task_json).not.toContain("AGE-SECRET-KEY");
    expect(JSON.stringify(service().view())).not.toContain("key_ciphertext");
    expect(task.identity).toBeUndefined();
  });
  it("materializes drill identity only in the bound runner response, never persisted or displayed", async () => {
    const { id, task } = await captured();
    const drill = await service().run(person(), id, {
      operation: "drill",
      artifactId: task.artifactId,
      requestKey: randomUUID(),
    });
    const delivery = (await service().take(host()))[0]!;
    expect(delivery.identity).toMatch(/^AGE-SECRET-KEY-/u);
    const row = plane.services.databaseHandle.sqlite
      .prepare("SELECT task_json FROM application_backup_runs WHERE id=?")
      .get(drill.id) as { task_json: string };
    expect(row.task_json).not.toContain(delivery.identity);
    expect(JSON.stringify(service().view())).not.toContain(delivery.identity);
    expect(
      JSON.stringify(plane.services.databaseHandle.sqlite.prepare("SELECT details_json FROM audit_events").all()),
    ).not.toContain(delivery.identity);
  });
  describe("boot drills", () => {
    const IMAGE = "sha256:backed-up";
    const TEST_VALUE = "a-test-value";
    const recipe = { readySeconds: 30, environment: [{ name: "MODE", value: TEST_VALUE }] };
    const planWith = async (bootDrill: typeof recipe | null) => {
      const response = await admin.post(API_ROUTES.applicationBackups, {
        hostId,
        definition: { ...definition, bootDrill },
        enabled: true,
      });
      expect(response.statusCode, response.body).toBe(200);
      return service().view().plans[0]!.id;
    };
    const capture = async (id: string, imageId: string | null = IMAGE) => {
      const run = await service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
      const [task] = await service().take(host());
      const cipher = Buffer.from("age-encryption.org/v1\nsynthetic-encrypted-placeholder");
      const archive = singleEntryArchive(
        { name: "payload.age", type: TAR.types.file, mode: 0o600, uid: 0, gid: 0 },
        cipher,
      );
      await service().upload(host(), run.id, task!.artifactId, Readable.from([archive]));
      await service().complete(host(), {
        id: run.id,
        artifactId: task!.artifactId,
        ok: true,
        message: "captured",
        writers: ["app"],
        stopped: [],
        payloadBytes: archive.length,
        payloadSha256: createHash("sha256").update(archive).digest("hex"),
        integrity: "metadata-verified",
        ...(imageId === null ? {} : { imageId }),
      });
      return task!;
    };
    const capable = () => ({ ...host(), applicationBootDrills: true });
    const artifactOf = (artifactId: string) =>
      service()
        .view()
        .artifacts.find(({ id }) => id === artifactId)!;
    const asked = (id: string, artifactId: string) =>
      service().run(person(), id, { operation: "boot-drill", artifactId, requestKey: randomUUID() });
    const finish = (runId: string, artifactId: string, ok: boolean) =>
      service().complete(host(), {
        id: runId,
        artifactId,
        ok,
        message: ok ? "started" : "did not start",
        writers: ["app"],
        stopped: [],
        boot: {
          imageId: IMAGE,
          readySeconds: 30,
          readiness: ok ? "healthy" : null,
          problem: ok ? null : "it stopped (exit 3)",
          logs: null,
          left: [],
        },
      });

    it("is refused for a plan that did not ask for it", async () => {
      const id = await planWith(null);
      const task = await capture(id);
      await expect(asked(id, task.artifactId)).rejects.toThrow();
    });

    it("is refused for a backup that recorded no image", async () => {
      const id = await planWith(recipe);
      const task = await capture(id, null);
      expect(artifactOf(task.artifactId).imageId).toBeNull();
      await expect(asked(id, task.artifactId)).rejects.toThrow();
    });

    it("goes only to a runner that can do it, with the key and the image, its key never kept", async () => {
      const id = await planWith(recipe);
      const { artifactId } = await capture(id);
      const run = await asked(id, artifactId);
      expect(await service().take(host())).toEqual([]);
      const [delivered] = await service().take(capable());
      expect(delivered).toMatchObject({ id: run.id, operation: "boot-drill", imageId: IMAGE });
      expect(delivered!.identity).toMatch(/^AGE-SECRET-KEY-/u);
      expect(delivered!.definition.bootDrill).toEqual(recipe);
      expect(JSON.stringify(service().view())).not.toContain(delivered!.identity);
    });

    it("sends other tasks none of the recipe, as an older runner reads them strictly", async () => {
      const id = await planWith(recipe);
      const run = await service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
      const [task] = await service().take(host());
      expect(task?.id).toBe(run.id);
      expect(JSON.stringify(task)).not.toContain(TEST_VALUE);
      expect(task!.definition).not.toHaveProperty("bootDrill");
      expect(applicationBackupTaskSchema.safeParse(task).success).toBe(true);
    });

    it("marks the backup only when the application started, keeping integrity's mark apart", async () => {
      const id = await planWith(recipe);
      const { artifactId } = await capture(id);
      const run = await asked(id, artifactId);
      await service().take(capable());
      await finish(run.id, artifactId, true);
      expect(artifactOf(artifactId)).toMatchObject({ imageId: IMAGE, lastDrillAt: null, status: "ready" });
      expect(artifactOf(artifactId).bootVerifiedAt).not.toBeNull();
    });

    it("does not mark a backup whose application only stayed up, as that is no proof", async () => {
      const id = await planWith(recipe);
      const { artifactId } = await capture(id);
      const before = artifactOf(artifactId);
      const run = await asked(id, artifactId);
      await service().take(capable());
      service().complete(host(), {
        id: run.id,
        artifactId,
        ok: true,
        message: "stayed up",
        writers: ["app"],
        stopped: [],
        boot: { imageId: IMAGE, readySeconds: 30, readiness: "stayed-running", problem: null, logs: null, left: [] },
      });
      expect(artifactOf(artifactId)).toEqual(before);
      const finished = service()
        .view()
        .runs.find(({ id: runId }) => runId === run.id)!;
      expect(finished.status).toBe("succeeded");
    });

    it("leaves a backup as it was when the application would not start, the evidence kept", async () => {
      const id = await planWith(recipe);
      const { artifactId } = await capture(id);
      const before = artifactOf(artifactId);
      const run = await asked(id, artifactId);
      await service().take(capable());
      await finish(run.id, artifactId, false);
      expect(artifactOf(artifactId)).toEqual(before);
      const finished = service()
        .view()
        .runs.find(({ id: runId }) => runId === run.id)!;
      expect(finished.status).toBe("failed");
      expect(finished.result?.boot?.problem).toBe("it stopped (exit 3)");
    });
  });

  describe("the safety backup a restore takes", () => {
    const AT_CAPTURE = "a".repeat(64);
    const AT_RESTORE = "b".repeat(64);
    const safetyArchive = () =>
      singleEntryArchive(
        { name: "payload.age", type: TAR.types.file, mode: 0o600, uid: 0, gid: 0 },
        Buffer.from("age-encryption.org/v1\nwhat was there before the restore"),
      );
    const receiptOf = (archive: Buffer) => ({
      fingerprint: AT_RESTORE,
      payloadBytes: archive.length,
      payloadSha256: createHash("sha256").update(archive).digest("hex"),
    });
    // A restore reviewed and accepted, up to where its runner holds the task.
    async function restoreTaken(planId: string, artifactId: string, fingerprint: string) {
      await drilled(planId, artifactId);
      const preview = await service().prepareRestore(person(), "session-a", planId, artifactId);
      await service().take(host());
      await service().complete(host(), {
        id: preview.id,
        artifactId,
        ok: true,
        message: "review",
        writers: ["app", "worker"],
        stopped: [],
        fingerprint,
      });
      plane.clock.now += 500;
      const restore = await service().restore(person(), "session-a", planId, {
        artifactId,
        previewRunId: preview.id,
        requestKey: randomUUID(),
      });
      const task = (await service().take(host()))[0]!;
      return { restore, task };
    }
    // The same restore, done by its runner: the safety copy sent, then the result with whatever it says of that copy.
    async function restored(
      planId: string,
      artifactId: string,
      over: Partial<ApplicationBackupResult> = {},
      said: (archive: Buffer) => ApplicationBackupResult["safety"] = receiptOf,
    ) {
      const { restore, task } = await restoreTaken(planId, artifactId, AT_CAPTURE);
      const archive = safetyArchive();
      await service().upload(host(), restore.id, task.safetyArtifactId!, Readable.from([archive]));
      const safety = said(archive);
      await service().complete(host(), {
        id: restore.id,
        artifactId,
        ok: true,
        message: "restored",
        writers: ["app", "worker"],
        stopped: [],
        fingerprint: AT_RESTORE,
        restored: true,
        ...(safety === undefined ? {} : { safety }),
        ...over,
      });
      return task.safetyArtifactId!;
    }
    const artifactOf = (id: string) =>
      service()
        .view()
        .artifacts.find((artifact) => artifact.id === id)!;
    async function planKeeping(retain: number) {
      const response = await admin.post(API_ROUTES.applicationBackups, {
        hostId,
        definition: { ...definition, retain },
        enabled: true,
      });
      expect(response.statusCode).toBe(200);
      return service().view().plans[0]!.id;
    }

    it("can be reviewed and restored like a capture, from what its runner said it copied", async () => {
      const { id, task } = await captured();

      const safetyId = await restored(id, task.artifactId);

      expect(artifactOf(safetyId)).toMatchObject({ status: "ready", restorable: true, retained: false });
      expect(artifactOf(safetyId).verifiedAt).not.toBeNull();
      const back = await restoreTaken(id, safetyId, AT_RESTORE);
      expect(back.task).toMatchObject({ operation: "restore", artifactId: safetyId, expectedFingerprint: AT_RESTORE });
    });

    it("is not restored against what the first backup was copied from", async () => {
      const { id, task } = await captured();
      const safetyId = await restored(id, task.artifactId);

      await expect(restoreTaken(id, safetyId, AT_CAPTURE)).rejects.toThrow();
    });

    it("keeps its record when the restore fails after it was taken", async () => {
      const { id, task } = await captured();

      const safetyId = await restored(id, task.artifactId, { ok: false, recoveryRequired: true, restored: false });

      expect(artifactOf(safetyId)).toMatchObject({ status: "ready", restorable: true, retained: true });
    });

    it.each([
      ["says nothing of it, as one from before did not", () => undefined],
      ["speaks of another file", (archive: Buffer) => ({ ...receiptOf(archive), payloadSha256: "c".repeat(64) })],
    ])("is kept but offered for no restore when its runner %s", async (_what, said) => {
      const { id, task } = await captured();

      const safetyId = await restored(id, task.artifactId, {}, said);

      expect(artifactOf(safetyId)).toMatchObject({ status: "ready", restorable: false });
      await expect(restoreTaken(id, safetyId, AT_RESTORE)).rejects.toThrow();
    });

    it("takes the one slot of a plan that keeps one, being as good to restore as the backup before it", async () => {
      const { task } = await capturedBy(service(), await planKeeping(1));

      const safetyId = await restored(service().view().plans[0]!.id, task.artifactId);

      expect(artifactOf(safetyId)).toMatchObject({ status: "ready", restorable: true });
      expect(artifactOf(task.artifactId).status).toBe("failed");
    });

    it("does not cost a plan that keeps one its only backup that can be restored", async () => {
      const { task } = await capturedBy(service(), await planKeeping(1));

      const safetyId = await restored(service().view().plans[0]!.id, task.artifactId, {}, () => undefined);

      expect(artifactOf(safetyId)).toMatchObject({ status: "ready", restorable: false });
      expect(artifactOf(task.artifactId)).toMatchObject({ status: "ready", restorable: true });
    });
  });

  describe("a copy retained for recovery after the database was put back", () => {
    const sqlite = () => plane.services.databaseHandle.sqlite;
    const settle = () => settleDispatchedWork(plane.services.databaseHandle, plane.clock.now, "Ended by a restore.");
    const artifactOfRun = (runId: string) =>
      service()
        .view()
        .artifacts.find(
          ({ id }) =>
            id ===
            (
              sqlite().prepare("SELECT artifact_id AS id FROM application_backup_runs WHERE id=?").get(runId) as {
                id: string;
              }
            ).id,
        )!;
    const reservedArtifacts = () =>
      (
        sqlite().prepare("SELECT count(*) AS n FROM application_backup_artifacts WHERE status='pending'").get() as {
          n: number;
        }
      ).n;
    // A capture asked for and never taken, as a restored database finds it: its copy pinned, the run ended.
    async function queuedThenRestored() {
      const id = await plan();
      const run = await service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
      settle();
      return run.id;
    }

    it("keeps its reserved room until a person releases it, then gives the room back, and says who did", async () => {
      const runId = await queuedThenRestored();
      const pinned = artifactOfRun(runId);
      expect(pinned).toMatchObject({ retained: true, releasable: true, payloadBytes: null });
      expect(reservedArtifacts()).toBe(1);

      await service().release(person(), pinned.id);

      expect(artifactOfRun(runId)).toMatchObject({ retained: false, releasable: false, status: "failed" });
      expect(reservedArtifacts()).toBe(0);
      const said = sqlite()
        .prepare("SELECT actor_label AS who, details_json AS details FROM audit_events WHERE action=?")
        .get(AUDIT_ACTIONS.applicationBackupReleased) as { who: string; details: string };
      expect(said.who).toBe("admin");
      expect(JSON.parse(said.details)).toEqual({ artifactId: pinned.id, hadData: false });
    });

    // FIX-179: one kept for recovery takes no slot of the plan's count, wherever it falls among the others.
    const pin = (artifactId: string, runId: string) =>
      sqlite()
        .prepare("UPDATE application_backup_artifacts SET retained_by_run_id=? WHERE id=?")
        .run(runId, artifactId);
    const statusOf = (artifactId: string) =>
      (
        sqlite().prepare("SELECT status FROM application_backup_artifacts WHERE id=?").get(artifactId) as {
          status: string;
        }
      ).status;
    const nextCapture = async (id: string) => {
      plane.clock.now += 1000;
      const { run, task } = await capturedBy(service(), id);
      return { runId: run.id, artifactId: task.artifactId };
    };

    it("keeps both ordinary backups beside a newer one kept for recovery", async () => {
      const id = await plan();
      const first = await nextCapture(id);
      const second = await nextCapture(id);
      pin(second.artifactId, second.runId);

      const third = await nextCapture(id);

      expect([first, second, third].map(({ artifactId }) => statusOf(artifactId))).toEqual(["ready", "ready", "ready"]);
    });

    it("keeps the plan's count of ordinary backups beside an older one kept for recovery", async () => {
      const id = await plan();
      const first = await nextCapture(id);
      pin(first.artifactId, first.runId);
      const second = await nextCapture(id);
      const third = await nextCapture(id);

      const fourth = await nextCapture(id);

      expect([first, second, third, fourth].map(({ artifactId }) => statusOf(artifactId))).toEqual([
        "ready",
        "failed",
        "ready",
        "ready",
      ]);
    });

    it("is still listed, to be released, however many backups came after it", async () => {
      const runId = await queuedThenRestored();
      const pinned = artifactOfRun(runId);
      const newer = sqlite().prepare(
        "INSERT INTO application_backup_artifacts (id,plan_id,host_id,capture_run_id,key_ciphertext,recipient,status,created_at) SELECT ?,plan_id,host_id,capture_run_id,key_ciphertext,recipient,?,created_at+? FROM application_backup_artifacts WHERE id=?",
      );
      for (let count = 1; count <= APPLICATION_BACKUPS.artifactsListed; count += 1) {
        newer.run(randomUUID(), "failed", count, pinned.id);
      }

      expect(artifactOfRun(runId)).toMatchObject({ retained: true, releasable: true });
      expect(service().view().artifacts).toHaveLength(APPLICATION_BACKUPS.artifactsListed + 1);
    });

    it("is not released while the run it was kept for still needs recovery", async () => {
      const { id, task } = await captured();
      // A drill its runner had taken when the database was put back: what it did is not known here.
      const drill = await service().run(person(), id, {
        operation: "drill",
        artifactId: task.artifactId,
        requestKey: randomUUID(),
      });
      await service().take(host());
      settle();
      const kept = service()
        .view()
        .artifacts.filter(({ retained }) => retained);
      expect(kept.map(({ id: keptId, releasable }) => [keptId, releasable])).toEqual([[task.artifactId, false]]);

      await expect(service().release(person(), task.artifactId)).rejects.toMatchObject({
        code: API_ERRORS.applicationBackupRecoveryRequired,
      });
      expect(
        service()
          .view()
          .runs.find(({ id: runId }) => runId === drill.id)!.status,
      ).toBe("recovery-required");
    });

    it("refuses to release a copy that is not retained", async () => {
      const { task } = await captured();

      await expect(service().release(person(), task.artifactId)).rejects.toMatchObject({
        code: API_ERRORS.applicationBackupInvalid,
      });
    });
  });

  describe("a live restore, and its review, of a backup with no passed drill of its own", () => {
    const refused = { code: API_ERRORS.applicationBackupNotDrilled };
    const review = (planId: string, artifactId: string) =>
      service().prepareRestore(person(), "session-a", planId, artifactId);

    it("is refused before anything is handed to the runner, and goes ahead once that backup's drill has passed", async () => {
      const { id, task } = await captured();

      await expect(review(id, task.artifactId)).rejects.toMatchObject(refused);
      expect(await service().take(host())).toEqual([]);

      await drilled(id, task.artifactId);
      const accepted = await review(id, task.artifactId);
      expect(await service().take(host())).toMatchObject([{ id: accepted.id, operation: "preview" }]);
    });

    it("is refused after a drill that failed", async () => {
      const { id, task } = await captured();
      await drilled(id, task.artifactId, false);

      await expect(review(id, task.artifactId)).rejects.toMatchObject(refused);
    });

    it("is refused on the strength of another backup's drill", async () => {
      const { id, task: first } = await captured();
      const { task: second } = await capturedBy(service(), id);
      await drilled(id, first.artifactId);

      await expect(review(id, second.artifactId)).rejects.toMatchObject(refused);
    });

    it("is refused at the last step too, should the mark be gone by then", async () => {
      const { id, task } = await captured();
      await drilled(id, task.artifactId);
      const preview = await review(id, task.artifactId);
      await service().take(host());
      await service().complete(host(), {
        id: preview.id,
        artifactId: task.artifactId,
        ok: true,
        message: "review",
        writers: ["app", "worker"],
        stopped: [],
        fingerprint: "a".repeat(64),
      });
      plane.services.databaseHandle.sqlite.prepare("UPDATE application_backup_artifacts SET last_drill_at=NULL").run();

      await expect(
        service().restore(person(), "session-a", id, {
          artifactId: task.artifactId,
          previewRunId: preview.id,
          requestKey: randomUUID(),
        }),
      ).rejects.toMatchObject(refused);
    });
  });

  it("requires one fresh session-bound app writer preview before queuing live restoration", async () => {
    const { id, task } = await captured();
    await drilled(id, task.artifactId);
    const preview = await service().prepareRestore(person(), "session-a", id, task.artifactId);
    const delivered = (await service().take(host()))[0]!;
    expect(delivered.operation).toBe("preview");
    await service().complete(host(), {
      id: preview.id,
      artifactId: task.artifactId,
      ok: true,
      message: "review",
      writers: ["app", "worker"],
      stopped: [],
      fingerprint: "a".repeat(64),
    });
    await expect(
      service().restore(person(), "session-b", id, {
        artifactId: task.artifactId,
        previewRunId: preview.id,
        requestKey: randomUUID(),
      }),
    ).rejects.toThrow();
    const restore = await service().restore(person(), "session-a", id, {
      artifactId: task.artifactId,
      previewRunId: preview.id,
      requestKey: randomUUID(),
    });
    const next = (await service().take(host()))[0]!;
    expect(next).toMatchObject({ id: restore.id, operation: "restore", expectedFingerprint: "a".repeat(64) });
    expect(next.safetyArtifactId).not.toBe(task.artifactId);
    await expect(
      service().restore(person(), "session-a", id, {
        artifactId: task.artifactId,
        previewRunId: preview.id,
        requestKey: randomUUID(),
      }),
    ).rejects.toThrow();
  });
  it("rejects plaintext or multi-entry archives before storing a successful artifact", async () => {
    const id = await plan();
    const run = await service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
    const task = (await service().take(host()))[0]!;
    const archive = singleEntryArchive(
      { name: "payload.age", type: TAR.types.file, mode: 0o600, uid: 0, gid: 0 },
      Buffer.from("plaintext application file contents should never be accepted"),
    );
    await expect(service().upload(host(), run.id, task.artifactId, Readable.from([archive]))).rejects.toThrow();
  });
  it("ends a restore review whose answer never came, and takes a fresh one", async () => {
    const { id, task } = await captured();
    const sqlite = plane.services.databaseHandle.sqlite;
    await drilled(id, task.artifactId);
    const review = await service().prepareRestore(person(), "session-a", id, task.artifactId);
    expect(await service().take(host())).toMatchObject([{ id: review.id, operation: "preview" }]);
    plane.clock.now += APPLICATION_BACKUPS.taskMilliseconds + 1;

    expect(
      service()
        .view()
        .runs.find((run) => run.id === review.id),
    ).toMatchObject({
      status: APPLICATION_BACKUP_RUN_STATUS.failed,
      result: null,
      failure: APPLICATION_BACKUP_FAILURE.reviewUnanswered,
    });
    sqlite.prepare("UPDATE hosts SET last_heartbeat_at=? WHERE id=?").run(plane.clock.now, hostId);
    await expect(
      service().restore(person(), "session-a", id, {
        artifactId: task.artifactId,
        previewRunId: review.id,
        requestKey: randomUUID(),
      }),
    ).rejects.toThrow();
    const again = await service().prepareRestore(person(), "session-a", id, task.artifactId);
    expect(await service().take(host())).toMatchObject([{ id: again.id, operation: "preview" }]);

    // One left waiting for a person, as a dashboard restore or an earlier version leaves a review, ends too.
    sqlite
      .prepare("UPDATE application_backup_runs SET status=? WHERE id=?")
      .run(APPLICATION_BACKUP_RUN_STATUS.recoveryRequired, again.id);
    expect(
      service()
        .view()
        .runs.find((run) => run.id === again.id),
    ).toMatchObject({
      status: APPLICATION_BACKUP_RUN_STATUS.failed,
      failure: APPLICATION_BACKUP_FAILURE.reviewUnanswered,
    });
  });
  it("lists a run that waits for a person however many runs came after it, on any host", async () => {
    const id = await plan();
    const run = await service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
    await service().take(host());
    plane.clock.now += APPLICATION_BACKUPS.taskMilliseconds + 1;
    const other = (await admin.post(API_ROUTES.hosts, { label: "Birch" })).json<EnrolledHostView>().host.id;
    const sqlite = plane.services.databaseHandle.sqlite;
    const otherPlan = randomUUID();
    sqlite
      .prepare(
        "INSERT INTO application_backup_plans(id,host_id,revision,definition_json,enabled,next_due_at,created_at,updated_at) VALUES(?,?,1,?,0,NULL,?,?)",
      )
      .run(otherPlan, other, JSON.stringify(definition), plane.clock.now, plane.clock.now);
    const finished = sqlite.prepare(
      "INSERT INTO application_backup_runs(id,plan_id,host_id,operation,status,task_json,request_key,created_at,finished_at) VALUES(?,?,?,?,?,'{}',?,?,?)",
    );
    for (let newer = 1; newer <= APPLICATION_BACKUPS.runsListed + 1; newer += 1) {
      const at = plane.clock.now + newer;
      finished.run(
        randomUUID(),
        otherPlan,
        other,
        APPLICATION_BACKUP_OPERATION.capture,
        APPLICATION_BACKUP_RUN_STATUS.succeeded,
        randomUUID(),
        at,
        at,
      );
    }

    const runs = service().view().runs;
    expect(runs).toHaveLength(APPLICATION_BACKUPS.runsListed + 1);
    expect(runs.at(-1)).toMatchObject({ id: run.id, status: APPLICATION_BACKUP_RUN_STATUS.recoveryRequired });
  });
  it("turns a lost claim into explicit recovery and rejects a late result from the previous attempt", async () => {
    const id = await plan();
    const run = await service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
    const original = (await service().take(host()))[0]!;
    plane.clock.now += 15 * 60000 + 1;
    expect(
      service()
        .view()
        .runs.find((item) => item.id === run.id)?.status,
    ).toBe("recovery-required");
    plane.services.databaseHandle.sqlite
      .prepare("UPDATE hosts SET last_heartbeat_at=? WHERE id=?")
      .run(plane.clock.now, hostId);
    service().resume(person(), run.id);
    const resumed = (await service().take(host()))[0]!;
    expect(resumed.attempt).toBe(1);
    await expect(
      service().complete(host(), {
        id: run.id,
        attempt: original.attempt,
        artifactId: original.artifactId,
        ok: false,
        message: "late old report",
        writers: ["app"],
        stopped: [],
      }),
    ).rejects.toThrow("result_conflict");
    await service().complete(host(), {
      id: run.id,
      attempt: resumed.attempt,
      artifactId: resumed.artifactId,
      ok: false,
      message: "new attempt settled",
      writers: ["app"],
      stopped: [],
    });
    expect(
      service()
        .view()
        .runs.find((item) => item.id === run.id)?.result?.message,
    ).toBe("new attempt settled");
  });
  // FIX-144: a resume nobody collected leaves the recovery where it was, for another resume.
  describe("a resumed recovery that its runner never collects", () => {
    const statusOf = (runId: string) =>
      service()
        .view()
        .runs.find((item) => item.id === runId)?.status;
    const settled = (runId: string, attempt: number | undefined, artifactId: string, message: string) =>
      service().complete(host(), { id: runId, attempt, artifactId, ok: false, message, writers: ["app"], stopped: [] });
    const heardFromHost = () =>
      plane.services.databaseHandle.sqlite
        .prepare("UPDATE hosts SET last_heartbeat_at=? WHERE id=?")
        .run(plane.clock.now, hostId);
    // A capture collected and then lost, so it waits for a person.
    const waitingForRecovery = async () => {
      const run = await service().run(person(), await plan(), { operation: "capture", requestKey: randomUUID() });
      const original = (await service().take(host()))[0]!;
      plane.clock.now += 15 * 60000 + 1;
      expect(statusOf(run.id)).toBe("recovery-required");
      heardFromHost();
      return { run, original };
    };

    it("waits for a person again once its time is up, and takes another resume as a new attempt", async () => {
      const { run, original } = await waitingForRecovery();
      service().resume(person(), run.id);
      plane.clock.now += APPLICATION_BACKUPS.taskMilliseconds + 1;

      expect(statusOf(run.id)).toBe("recovery-required");
      expect(await service().take(host())).toEqual([]);

      heardFromHost();
      service().resume(person(), run.id);
      const again = await service().take(host());
      expect(again).toHaveLength(1);
      expect(again[0]!.attempt).toBe(2);
      await expect(settled(run.id, original.attempt, original.artifactId, "late old report")).rejects.toThrow(
        "result_conflict",
      );
      await expect(settled(run.id, 1, original.artifactId, "the resume nobody collected")).rejects.toThrow(
        "result_conflict",
      );
      await settled(run.id, again[0]!.attempt, again[0]!.artifactId, "new attempt settled");
      expect(
        service()
          .view()
          .runs.find((item) => item.id === run.id)?.result?.message,
      ).toBe("new attempt settled");
    });

    it("waits for a person again when delivery is refused, and is handed over once", async () => {
      const { run } = await waitingForRecovery();
      service().resume(person(), run.id);
      const users = plane.services.databaseHandle.sqlite;
      users.prepare("UPDATE users SET role='viewer' WHERE id=?").run(person().userId);

      expect(await service().take(host())).toEqual([]);
      expect(statusOf(run.id)).toBe("recovery-required");

      users.prepare("UPDATE users SET role='admin' WHERE id=?").run(person().userId);
      service().resume(person(), run.id);
      expect(await service().take(host())).toHaveLength(1);
      expect(await service().take(host())).toEqual([]);
    });

    it("still ends a run nobody resumed as failed when its time is up", async () => {
      const run = await service().run(person(), await plan(), { operation: "capture", requestKey: randomUUID() });
      plane.clock.now += APPLICATION_BACKUPS.taskMilliseconds + 1;

      expect(statusOf(run.id)).toBe("failed");
    });
  });

  it("refuses delivery after the requesting admin loses authority, and says so", async () => {
    const id = await plan();
    await service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
    plane.services.databaseHandle.sqlite.prepare("UPDATE users SET role='viewer' WHERE id=?").run(person().userId);
    expect(await service().take(host())).toEqual([]);
    expect(service().view().runs[0]).toMatchObject({
      status: "failed",
      result: null,
      failure: APPLICATION_BACKUP_FAILURE.requesterLostAccess,
    });
  });
  it.each([
    ["must change their password", "must_change_password=1", HTTP_STATUS.forbidden, API_ERRORS.passwordChangeRequired],
    ["has no two-step sign-in", "totp_enabled=0", HTTP_STATUS.forbidden, API_ERRORS.totpSetupRequired],
    ["was deactivated", `status='${USER_STATUS_DEACTIVATED}'`, HTTP_STATUS.unauthorized, API_ERRORS.notSignedIn],
  ])("refuses a run asked for by an admin who %s, before any run exists", async (_case, change, status, error) => {
    const id = await plan();
    plane.services.databaseHandle.sqlite.prepare(`UPDATE users SET ${change} WHERE username='admin'`).run();
    const response = await admin.post(apiPath(API_ROUTES.applicationBackupRun, { planId: id }), {
      operation: "capture",
      requestKey: randomUUID(),
    });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({ error });
    expect(service().view().runs).toEqual([]);
  });
  it("says why a scheduled capture was dropped when its plan was turned off before the runner collected it", async () => {
    const id = await plan();
    plane.services.databaseHandle.sqlite
      .prepare("UPDATE application_backup_plans SET next_due_at=? WHERE id=?")
      .run(plane.clock.now, id);
    await service().schedule();
    expect(service().view().runs[0]?.status).toBe("queued");
    service().save(person(), { id, revision: 1, hostId, definition, enabled: false });
    expect(await service().take(host())).toEqual([]);
    expect(service().view().runs[0]).toMatchObject({
      status: "failed",
      result: null,
      failure: APPLICATION_BACKUP_FAILURE.planChanged,
    });
  });
  it("says why a run was dropped when its runner did not collect it in time", async () => {
    const id = await plan();
    await service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
    plane.clock.now += APPLICATION_BACKUPS.taskMilliseconds;
    expect(await service().take(host())).toEqual([]);
    expect(service().view().runs[0]).toMatchObject({
      status: "failed",
      result: null,
      failure: APPLICATION_BACKUP_FAILURE.expired,
    });
  });
  it("hands a runner no run while its task is still being written, and the task once it is", async () => {
    const id = await plan();
    // The run's row is in before its key is made and its task written: a poll can come in between.
    const preparing = service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
    expect(service().view().runs[0]).toMatchObject({ status: "queued" });
    await expect(service().take(host())).resolves.toEqual([]);
    const run = await preparing;
    expect(await service().take(host())).toMatchObject([{ id: run.id, operation: "capture" }]);
  });
  it("ends at start a run the dashboard was still preparing when it stopped, frees its host, and lets its unused key go", async () => {
    const id = await plan();
    const settings = {
      dataDirectory: mkdtempSync(join(tmpdir(), "autoheal-data-")),
      offboxBackupDirectory: null,
      backupPassphrase: TEST_BACKUP_PASSPHRASE,
    };
    const sqlite = plane.services.databaseHandle.sqlite;
    // Two runs as a stop between a run's row and its task leaves them: one before its key was made, one after.
    const placeholder = (createdAt: number) => {
      const runId = randomUUID();
      sqlite
        .prepare(
          "INSERT INTO application_backup_runs(id,plan_id,host_id,operation,status,task_json,request_key,created_at) VALUES(?,?,?,'capture','queued','{}',?,?)",
        )
        .run(runId, id, hostId, randomUUID(), createdAt);
      return runId;
    };
    const keyless = placeholder(plane.clock.now - 2000);
    const keyed = placeholder(plane.clock.now - 1000);
    const artifactId = randomUUID();
    sqlite
      .prepare(
        "INSERT INTO application_backup_artifacts(id,plan_id,host_id,capture_run_id,key_ciphertext,recipient,status,created_at) VALUES(?,?,?,?,'c2VhbGVk','age1recipient','pending',?)",
      )
      .run(artifactId, id, hostId, keyed, plane.clock.now - 1000);
    const keyFile = join(
      settings.dataDirectory,
      APPLICATION_BACKUP_FILES.directory,
      `${artifactId}${APPLICATION_BACKUP_FILES.keySuffix}`,
    );
    mkdirSync(dirname(keyFile), { recursive: true });
    writeFileSync(keyFile, "sealed");
    await expect(service().run(person(), id, { operation: "capture", requestKey: randomUUID() })).rejects.toThrow(
      API_ERRORS.applicationBackupBusy,
    );

    // The dashboard starts again on the same database.
    const reopened = new ApplicationPlansService(
      plane.services.databaseHandle,
      settings,
      { wake: () => {} },
      plane.services.auditLog,
      () => plane.clock.now,
    );
    reopened.endInterrupted();

    const runs = reopened.view().runs;
    for (const runId of [keyless, keyed]) {
      expect(runs.find((each) => each.id === runId)).toMatchObject({
        status: "failed",
        result: null,
        failure: APPLICATION_BACKUP_FAILURE.interrupted,
      });
    }
    await expect(reopened.take(host())).resolves.toEqual([]);
    // The usual clean-up lets go the key no runner was ever given.
    await reopened.schedule();
    expect(
      sqlite
        .prepare("SELECT status, key_ciphertext AS key FROM application_backup_artifacts WHERE id=?")
        .get(artifactId),
    ).toEqual({ status: "failed", key: "" });
    expect(existsSync(keyFile)).toBe(false);
    const fresh = await reopened.run(person(), id, { operation: "capture", requestKey: randomUUID() });
    expect(await reopened.take(host())).toMatchObject([{ id: fresh.id, operation: "capture" }]);
  });
  it("leaves a run this dashboard is preparing now to finish", async () => {
    const id = await plan();
    const preparing = service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
    service().endInterrupted();
    const run = await preparing;
    expect(await service().take(host())).toMatchObject([{ id: run.id, operation: "capture" }]);
  });
  it("ends a run nobody collected once its window has passed, poll or none, and lets its key go", async () => {
    const id = await plan();
    const run = await service().run(person(), id, { operation: "capture", requestKey: randomUUID() });
    const sqlite = plane.services.databaseHandle.sqlite;
    const artifactOf = (runId: string) =>
      sqlite
        .prepare(
          "SELECT a.status, a.key_ciphertext AS key FROM application_backup_artifacts a JOIN application_backup_runs r ON r.artifact_id=a.id WHERE r.id=?",
        )
        .get(runId) as { status: string; key: string };
    // One still being prepared, as a run is between its row and its task: it has no window yet, so it is left alone.
    const preparing = randomUUID();
    sqlite
      .prepare(
        "INSERT INTO application_backup_runs(id,plan_id,host_id,operation,status,task_json,request_key,created_at) VALUES(?,?,?,'capture','queued','{}',?,?)",
      )
      .run(preparing, id, hostId, randomUUID(), plane.clock.now);

    plane.clock.now += APPLICATION_BACKUPS.taskMilliseconds;
    // No poll: the runner may never ask again.
    const runs = service().view().runs;
    expect(runs.find((each) => each.id === run.id)).toMatchObject({
      status: "failed",
      result: null,
      failure: APPLICATION_BACKUP_FAILURE.expired,
    });
    expect(runs.find((each) => each.id === preparing)).toMatchObject({ status: "queued", failure: null });
    expect(artifactOf(run.id).status).toBe("pending");

    // The next scheduling pass lets its pending artifact and key go.
    await service().schedule();
    expect(artifactOf(run.id)).toEqual({ status: "failed", key: "" });
  });
  it("lets a backup the plan no longer keeps go from both folders, its key too", async () => {
    const folder = () => mkdtempSync(join(tmpdir(), "autoheal-data-"));
    const settings = {
      dataDirectory: folder(),
      offboxBackupDirectory: folder(),
      backupPassphrase: TEST_BACKUP_PASSPHRASE,
    };
    const backups = new ApplicationPlansService(
      plane.services.databaseHandle,
      settings,
      { wake: () => {} },
      plane.services.auditLog,
      () => plane.clock.now,
    );
    const id = await plan();
    const made: string[] = [];
    for (let count = 0; count <= definition.retain; count += 1) {
      made.push((await capturedBy(backups, id)).task.artifactId);
      plane.clock.now += 1000;
    }
    const filesIn = (root: string) => readdirSync(join(root, APPLICATION_BACKUP_FILES.directory)).toSorted();
    const kept = made
      .slice(1)
      .flatMap((artifact) =>
        [APPLICATION_BACKUP_FILES.payloadSuffix, APPLICATION_BACKUP_FILES.keySuffix].map(
          (suffix) => `${artifact}${suffix}`,
        ),
      )
      .toSorted();
    expect(filesIn(settings.dataDirectory)).toEqual(kept);
    expect(filesIn(settings.offboxBackupDirectory)).toEqual(kept);
  });
  it("says why a run never started when the dashboard could not save its encryption key", async () => {
    const id = await plan();
    // A file where the data folder should be: nothing can be written under it.
    const dataDirectory = join(mkdtempSync(join(tmpdir(), "autoheal-data-")), "not-a-folder");
    writeFileSync(dataDirectory, "");
    const unwritable = new ApplicationPlansService(
      plane.services.databaseHandle,
      { dataDirectory, offboxBackupDirectory: null, backupPassphrase: TEST_BACKUP_PASSPHRASE },
      { wake: () => {} },
      plane.services.auditLog,
      () => plane.clock.now,
    );
    await expect(unwritable.run(person(), id, { operation: "capture", requestKey: randomUUID() })).rejects.toThrow();
    expect(service().view().runs[0]).toMatchObject({
      status: "failed",
      result: null,
      failure: APPLICATION_BACKUP_FAILURE.notPrepared,
    });
  });
  it("rejects an old artifact after the plan target changes even with a new review", async () => {
    const { id, task } = await captured();
    service().save(person(), {
      id,
      revision: 1,
      hostId,
      definition: { ...definition, containerName: "other" },
      enabled: true,
    });
    await drilled(id, task.artifactId);
    const preview = await service().prepareRestore(person(), "same-session", id, task.artifactId);
    await service().take(host());
    await service().complete(host(), {
      id: preview.id,
      artifactId: task.artifactId,
      ok: true,
      message: "review",
      writers: ["other"],
      stopped: [],
      fingerprint: "a".repeat(64),
    });
    await expect(
      service().restore(person(), "same-session", id, {
        artifactId: task.artifactId,
        previewRunId: preview.id,
        requestKey: randomUUID(),
      }),
    ).rejects.toThrow();
  });
  it("keeps a failed restore resumable even when no writer was originally running", async () => {
    const { id, task } = await captured();
    await drilled(id, task.artifactId);
    const preview = await service().prepareRestore(person(), "empty-running-set", id, task.artifactId);
    await service().take(host());
    await service().complete(host(), {
      id: preview.id,
      artifactId: task.artifactId,
      ok: true,
      message: "review",
      writers: ["app"],
      stopped: [],
      fingerprint: "a".repeat(64),
    });
    const restore = await service().restore(person(), "empty-running-set", id, {
      artifactId: task.artifactId,
      previewRunId: preview.id,
      requestKey: randomUUID(),
    });
    const delivery = (await service().take(host()))[0]!;
    await service().complete(host(), {
      id: restore.id,
      attempt: delivery.attempt,
      artifactId: task.artifactId,
      ok: false,
      recoveryRequired: true,
      message: "partial restore",
      writers: ["app"],
      stopped: [],
    });
    expect(
      service()
        .view()
        .runs.find((item) => item.id === restore.id)?.status,
    ).toBe("recovery-required");
    expect(service().resume(person(), restore.id)).toEqual({ id: restore.id });
  });
});
