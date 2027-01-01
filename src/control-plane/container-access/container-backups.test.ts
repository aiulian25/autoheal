import { eq } from "drizzle-orm";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeOllama } from "../../../test/fakes/fake-ollama.js";
import {
  TEST_BACKUP_PASSPHRASE,
  runnerTokenOf,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { containerSnapshot, heartbeatWith } from "../../../test/support/inventory.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { API_ERRORS, API_ROUTES, apiPath, type EnrolledHostView, type JobView } from "../../shared/api.js";
import { AUDIT_ACTIONS, JOB_ACTION, JOB_STATUS } from "../../shared/constants.js";
import {
  BACKUP_ASK,
  BACKUP_METHOD,
  BACKUP_WHY,
  CONTAINER_BACKUP,
  backupJobSchema,
  type BackupManifest,
} from "../../shared/container-backups.js";
import { RUNNER_ROUTES, type ContainerAccessWork, type WorkResponse } from "../../shared/protocol.js";
import { manifestSeal } from "../../runner/backup-manifest-seal.js";
import { encryptBackup } from "../backups/backup-crypto.js";
import { auditEvents, jobs } from "../database/schema.js";

const TARGET = { container: "app", stack: null };
// The backup a restore is asked to put back, and another.
const RESTORED = "20261101T000000Z";
const ANOTHER_BACKUP = "20261102T000000Z";

// A backup's manifest as its runner made it, sealed with that backup's own key.
function manifestOf(id: string, identity: string): BackupManifest {
  const manifest: BackupManifest = {
    format: CONTAINER_BACKUP.format,
    id,
    createdAt: 1,
    target: TARGET,
    why: BACKUP_WHY.asked,
    members: [{ name: "app", image: "app:1", imageId: null, method: BACKUP_METHOD.files, mounts: [], dump: null }],
    hasSettings: false,
    leftOut: [],
    files: [],
  };
  return { ...manifest, seal: manifestSeal(manifest, identity) };
}

describe("container backups", () => {
  let ollama: FakeOllama;
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let hostId: string;
  let token: string;

  beforeEach(async () => {
    ollama = await FakeOllama.start();
    controlPlane = await startTestControlPlane({ ollamaUrl: ollama.url() });
    admin = (await fullySignedInAdmin(controlPlane)).client;
    const host = (await admin.post(API_ROUTES.hosts, { label: "HP" })).json<EnrolledHostView>();
    hostId = host.host.id;
    token = runnerTokenOf(host);
    await runner(
      "POST",
      RUNNER_ROUTES.heartbeat,
      heartbeatWith({ containers: [containerSnapshot({ name: "app" })], dryRun: false }),
    );
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
    await ollama.close();
  });

  const runner = (method: "GET" | "POST", url: string, payload?: object) =>
    controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const route = (template: string) => apiPath(template, { hostId });
  const start = (client = admin) => client.post(route(API_ROUTES.hostBackupStart), { target: TARGET });
  const delivered = async () => (await runner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().jobs;

  it("hands the runner a job with a sealed key, and no key that opens anything", async () => {
    const job = (await start()).json<JobView>();
    const stored = controlPlane.services.databaseHandle.database.select().from(jobs).where(eq(jobs.id, job.id)).get()!;
    expect(stored.backupJson).not.toContain("AGE-SECRET-KEY");
    const [item] = await delivered();
    expect(item).toMatchObject({ action: JOB_ACTION.backupContainer, containerName: "app" });
    const { backup } = item as unknown as { backup: unknown };
    const details = backupJobSchema.parse(backup);
    expect(details.directory).toBe(CONTAINER_BACKUP.defaultDirectory);
    expect(JSON.stringify(details)).not.toContain("AGE-SECRET-KEY");
    expect(details.key.recipient).toMatch(/^age1/);
  });

  // FIX-239: the person's word that its data alone will do goes to the runner with the job, and only when given.
  it("hands the runner the choice to save the data without its Compose files only where it was made", async () => {
    await start();
    const [plain] = await delivered();
    expect(backupJobSchema.parse((plain as unknown as { backup: unknown }).backup).withoutComposeFiles).toBeUndefined();
    await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: plain!.id }), {
      succeeded: true,
      outcome: "done",
      output: null,
    });

    await admin.post(route(API_ROUTES.hostBackupStart), { target: TARGET, withoutComposeFiles: true });
    const [chosen] = await delivered();
    expect(backupJobSchema.parse((chosen as unknown as { backup: unknown }).backup).withoutComposeFiles).toBe(true);
  });

  it("opens that key only for that job, while it runs, on that host", async () => {
    const job = (await start()).json<JobView>();
    const [item] = await delivered();
    const { key } = backupJobSchema.parse((item as unknown as { backup: unknown }).backup);
    const open = (jobId: string) =>
      runner("POST", apiPath(RUNNER_ROUTES.jobBackupKey, { jobId }), { sealedKey: key.sealedKey });
    const opened = await open(job.id);
    expect(opened.statusCode).toBe(200);
    const { identity } = opened.json<{ identity: string }>();
    expect(await identityToRecipient(identity)).toBe(key.recipient);
    await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: job.id }), {
      succeeded: true,
      outcome: "done",
      output: null,
    });
    expect((await open(job.id)).json<{ error: string }>().error).toBe(API_ERRORS.backupKeyRefused);
    expect((await open("11111111-1111-4111-8111-111111111111")).json<{ error: string }>().error).toBe(
      API_ERRORS.backupKeyRefused,
    );
  });

  describe("on storage several hosts share", () => {
    let otherToken: string;
    let otherHostId: string;
    const otherRunner = (method: "GET" | "POST", url: string, payload?: object) =>
      controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${otherToken}` } });

    beforeEach(async () => {
      const other = (await admin.post(API_ROUTES.hosts, { label: "Other" })).json<EnrolledHostView>();
      otherToken = runnerTokenOf(other);
      otherHostId = other.host.id;
      await otherRunner(
        "POST",
        RUNNER_ROUTES.heartbeat,
        heartbeatWith({ containers: [containerSnapshot({ name: "app" })], dryRun: false }),
      );
      await admin.post(apiPath(API_ROUTES.hostBackupStart, { hostId: other.host.id }), { target: TARGET });
    });

    // The key the other host was given for its backup, and what its runner opened it to.
    const otherHostsKey = async () => {
      const [item] = (await otherRunner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().jobs;
      const { sealedKey } = backupJobSchema.parse((item as unknown as { backup: unknown }).backup).key;
      const opened = await otherRunner("POST", apiPath(RUNNER_ROUTES.jobBackupKey, { jobId: item!.id }), { sealedKey });
      return { sealedKey, identity: opened.json<{ identity: string }>().identity };
    };
    // A key from before keys named their host: any host's, on storage they share.
    const sealedByOldVersion = async () => {
      const identity = await generateX25519Identity();
      const sealed = await encryptBackup(Buffer.from(identity), TEST_BACKUP_PASSPHRASE);
      return { identity, sealedKey: Buffer.from(sealed).toString("base64") };
    };

    it("names the host in each job and each question, so its backups go in a folder of its own", async () => {
      const asking = admin.post(route(API_ROUTES.hostBackupAsk), { kind: BACKUP_ASK.list, target: TARGET });
      const [request] = (await runner("GET", RUNNER_ROUTES.containerAccess)).json<ContainerAccessWork>().backups ?? [];
      expect(request?.hostId).toBe(hostId);
      await runner("POST", apiPath(RUNNER_ROUTES.backupAnswer, { requestId: request!.id }), { refusal: "not today" });
      await asking;
      await start();
      const hostOf = (jobs: WorkResponse["jobs"]) =>
        backupJobSchema.parse((jobs[0] as unknown as { backup: unknown }).backup).hostId;
      expect(hostOf(await delivered())).toBe(hostId);
      expect(hostOf((await otherRunner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().jobs)).toBe(otherHostId);
    });

    it("never opens another host's key, for a backup or for a restore", async () => {
      const foreign = await otherHostsKey();
      const backup = (await start()).json<JobView>();
      await delivered();
      const asBackup = await runner("POST", apiPath(RUNNER_ROUTES.jobBackupKey, { jobId: backup.id }), {
        sealedKey: foreign.sealedKey,
      });
      expect(asBackup.json<{ error: string }>().error).toBe(API_ERRORS.backupKeyRefused);
      await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: backup.id }), {
        succeeded: true,
        outcome: "done",
        output: null,
      });

      const restore = (
        await admin.post(route(API_ROUTES.hostBackupRestore), { target: TARGET, id: RESTORED })
      ).json<JobView>();
      await delivered();
      // Even beside a manifest that names the backup this restore puts back, sealed with that very key.
      const asRestore = await runner("POST", apiPath(RUNNER_ROUTES.jobBackupKey, { jobId: restore.id }), {
        sealedKey: foreign.sealedKey,
        manifest: manifestOf(RESTORED, foreign.identity),
      });
      expect(asRestore.json<{ error: string }>().error).toBe(API_ERRORS.backupKeyRefused);
    });

    it("opens a key from before keys named their host only as that of the backup a restore puts back", async () => {
      const restore = (
        await admin.post(route(API_ROUTES.hostBackupRestore), { target: TARGET, id: RESTORED })
      ).json<JobView>();
      await delivered();
      const open = (sealedKey: string, manifest?: BackupManifest) =>
        runner("POST", apiPath(RUNNER_ROUTES.jobBackupKey, { jobId: restore.id }), { sealedKey, manifest });
      const own = await sealedByOldVersion();
      const anothers = await sealedByOldVersion();

      expect((await open(own.sealedKey, manifestOf(RESTORED, own.identity))).statusCode).toBe(200);
      expect((await open(own.sealedKey)).json<{ error: string }>().error).toBe(API_ERRORS.backupKeyRefused);
      expect((await open(anothers.sealedKey, manifestOf(RESTORED, own.identity))).json<{ error: string }>().error).toBe(
        API_ERRORS.backupKeyRefused,
      );
    });
  });

  it("opens one of this host's keys for a restore only as that of the backup the restore puts back", async () => {
    // A backup this host made, and the key it was given for it, as its runner had it then.
    const backupMade = async () => {
      const job = (await start()).json<JobView>();
      const [item] = await delivered();
      const { sealedKey } = backupJobSchema.parse((item as unknown as { backup: unknown }).backup).key;
      const opened = await runner("POST", apiPath(RUNNER_ROUTES.jobBackupKey, { jobId: job.id }), { sealedKey });
      await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: job.id }), {
        succeeded: true,
        outcome: "done",
        output: null,
      });
      return { sealedKey, identity: opened.json<{ identity: string }>().identity };
    };
    const restored = await backupMade();
    const older = await backupMade();
    const restore = (
      await admin.post(route(API_ROUTES.hostBackupRestore), { target: TARGET, id: RESTORED })
    ).json<JobView>();
    await delivered();
    const open = (sealedKey: string, manifest?: BackupManifest) =>
      runner("POST", apiPath(RUNNER_ROUTES.jobBackupKey, { jobId: restore.id }), { sealedKey, manifest });
    const refusal = async (answer: ReturnType<typeof open>) => (await answer).json<{ error: string }>().error;

    expect((await open(restored.sealedKey, manifestOf(RESTORED, restored.identity))).statusCode).toBe(200);
    expect(await refusal(open(older.sealedKey, manifestOf(RESTORED, restored.identity)))).toBe(
      API_ERRORS.backupKeyRefused,
    );
    expect(await refusal(open(restored.sealedKey, manifestOf(ANOTHER_BACKUP, restored.identity)))).toBe(
      API_ERRORS.backupKeyRefused,
    );
    expect(await refusal(open(restored.sealedKey))).toBe(API_ERRORS.backupKeyRefused);
  });

  it("shows a restore's steps as it takes them, and keeps them in the audit log as its host's word", async () => {
    const restore = (
      await admin.post(route(API_ROUTES.hostBackupRestore), { target: TARGET, id: RESTORED })
    ).json<JobView>();
    await delivered();
    const steps = ["+0:00  Checked the backup again: 1 file, 10 B.", "+0:04  Stopped app."];
    await runner("POST", apiPath(RUNNER_ROUTES.jobProgress, { jobId: restore.id }), { output: steps[0] });
    const running = await admin.get(apiPath(API_ROUTES.job, { jobId: restore.id }));
    expect(running.json<JobView>().output).toBe(steps[0]);
    const ended = await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: restore.id }), {
      succeeded: true,
      outcome: "Restored to 2026-11-01 00:00.",
      output: steps.join("\n"),
      recoveryBackupId: ANOTHER_BACKUP,
    });
    expect(ended.statusCode, ended.body).toBe(204);
    const row = controlPlane.services.databaseHandle.database.select().from(jobs).where(eq(jobs.id, restore.id)).get();
    expect(row?.status, JSON.stringify(row?.outcome)).toBe(JOB_STATUS.succeeded);

    const [entry] = controlPlane.services.databaseHandle.database
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, AUDIT_ACTIONS.containerRestoreFinished))
      .all();
    expect(entry).toMatchObject({ actorKind: "host", actorId: hostId, actorLabel: "HP", targetId: `${hostId}/app` });
    expect(JSON.parse(entry!.detailsJson)).toEqual({
      target: TARGET,
      status: JOB_STATUS.succeeded,
      outcome: "Restored to 2026-11-01 00:00.",
      steps,
      safetyCopy: ANOTHER_BACKUP,
    });
    expect(entry!.detailsJson).not.toMatch(/sealedKey|recipient|AGE-SECRET/);
  });

  it("refuses a key this passphrase did not seal", async () => {
    const job = (await start()).json<JobView>();
    await delivered();
    const forged = Buffer.from(await generateX25519Identity()).toString("base64");
    const answer = await runner("POST", apiPath(RUNNER_ROUTES.jobBackupKey, { jobId: job.id }), { sealedKey: forged });
    expect(answer.json<{ error: string }>().error).toBe(API_ERRORS.backupKeyRefused);
  });

  it("does not start a second of the same while one is open", async () => {
    const one = (await start()).json<JobView>();
    const two = (await start()).json<JobView>();
    expect(two.id).toBe(one.id);
    expect(one.status).toBe(JOB_STATUS.pending);
  });

  it("asks the runner, and passes its answer on", async () => {
    const asking = admin.post(route(API_ROUTES.hostBackupAsk), { kind: BACKUP_ASK.list, target: TARGET });
    const work = await runner("GET", RUNNER_ROUTES.containerAccess);
    const [request] = work.json<ContainerAccessWork>().backups ?? [];
    expect(request).toMatchObject({
      kind: BACKUP_ASK.list,
      target: TARGET,
      directory: CONTAINER_BACKUP.defaultDirectory,
    });
    await runner("POST", apiPath(RUNNER_ROUTES.backupAnswer, { requestId: request!.id }), { refusal: "not today" });
    expect((await asking).json()).toEqual({ refusal: "not today" });
  });

  it.each(["/", "/etc", "/etc/autoheal", "relative", "/srv/../etc"])(
    "will not put backups in %s",
    async (directory) => {
      const answer = await admin.put(API_ROUTES.containerBackupSettings, { directory, copyDirectory: null });
      expect(answer.statusCode).toBe(400);
    },
  );

  it("takes its folder from the settings", async () => {
    const settings = { directory: "/srv/backups", copyDirectory: "/mnt/storage/backups" };
    expect((await admin.put(API_ROUTES.containerBackupSettings, settings)).statusCode).toBe(204);
    expect((await admin.get(API_ROUTES.containerBackupSettings)).json()).toEqual({ ...settings, hosts: {} });
    await start();
    const [item] = await delivered();
    expect((item as unknown as { backup: { directory: string } }).backup.directory).toBe("/srv/backups");
  });

  describe("a host with folders of its own", () => {
    const SHARED = { directory: "/srv/backups", copyDirectory: "/mnt/storage/backups" };
    const OWN = { directory: "/volume1/backups/autoheal", copyDirectory: null };
    let nasId: string;
    let nasToken: string;
    const nasRunner = (method: "GET" | "POST", url: string, payload?: object) =>
      controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${nasToken}` } });
    const foldersIn = ([item]: WorkResponse["jobs"]) => {
      const { directory, copyDirectory } = backupJobSchema.parse((item as unknown as { backup: unknown }).backup);
      return { directory, copyDirectory };
    };

    beforeEach(async () => {
      const nas = (await admin.post(API_ROUTES.hosts, { label: "DS224" })).json<EnrolledHostView>();
      nasId = nas.host.id;
      nasToken = runnerTokenOf(nas);
      await nasRunner(
        "POST",
        RUNNER_ROUTES.heartbeat,
        heartbeatWith({ containers: [containerSnapshot({ name: "app" })], dryRun: false }),
      );
      const settings = { ...SHARED, hosts: { [nasId]: OWN } };
      expect((await admin.put(API_ROUTES.containerBackupSettings, settings)).statusCode).toBe(204);
      expect((await admin.get(API_ROUTES.containerBackupSettings)).json()).toEqual(settings);
    });

    it("backs it up there, second copy and all, and every other host where they all go", async () => {
      await start();
      await admin.post(apiPath(API_ROUTES.hostBackupStart, { hostId: nasId }), { target: TARGET });
      expect(foldersIn(await delivered())).toEqual(SHARED);
      expect(foldersIn((await nasRunner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().jobs)).toEqual(OWN);
    });

    it("asks its runner about that folder too", async () => {
      const asking = admin.post(apiPath(API_ROUTES.hostBackupAsk, { hostId: nasId }), {
        kind: BACKUP_ASK.preview,
        target: TARGET,
      });
      const [request] =
        (await nasRunner("GET", RUNNER_ROUTES.containerAccess)).json<ContainerAccessWork>().backups ?? [];
      expect(request?.directory).toBe(OWN.directory);
      await nasRunner("POST", apiPath(RUNNER_ROUTES.backupAnswer, { requestId: request!.id }), {
        refusal: "not today",
      });
      await asking;
    });

    it.each([
      ["a system folder", () => ({ [nasId]: { directory: "/etc", copyDirectory: null } })],
      ["a second copy without a folder", () => ({ [nasId]: { copyDirectory: "/volume1/copies" } })],
      ["something that is no host", () => ({ "not-a-host": OWN })],
    ])("refuses %s as a host's own, and keeps what was there", async (_what, hosts) => {
      const answer = await admin.put(API_ROUTES.containerBackupSettings, { ...SHARED, hosts: hosts() });
      expect(answer.statusCode).toBe(400);
      expect((await admin.get(API_ROUTES.containerBackupSettings)).json()).toEqual({
        ...SHARED,
        hosts: { [nasId]: OWN },
      });
    });
  });
});
