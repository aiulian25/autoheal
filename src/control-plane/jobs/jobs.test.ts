import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
  runnerTokenOf,
} from "../../../test/support/control-plane.js";
import { containerSnapshot, heartbeatWith, hostHealth } from "../../../test/support/inventory.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import {
  API_ROUTES,
  JOB_QUERY,
  apiPath,
  type EnrolledHostView,
  type JobView,
  type TaskDetailView,
  type TaskSummaryView,
} from "../../shared/api.js";
import {
  JOB_IDS_PER_ASK,
  JOB_LIST_LIMIT,
  BYTES_PER_GIBIBYTE,
  AUTOHEAL_ASSESSMENT,
  AUTOHEAL_TEXT,
  HEARTBEAT_INTERVAL_MILLISECONDS,
  JOB_ANSWER_MILLISECONDS,
  JOB_EXPIRY_MILLISECONDS,
  JOB_ACTION,
  JOB_OUTCOMES,
  JOB_OUTPUT_EVENT_MILLISECONDS,
} from "../../shared/constants.js";
import {
  RUNNER_ROUTES,
  type ContainerSnapshot,
  type Heartbeat,
  type UpdateProgress,
  type WorkResponse,
} from "../../shared/protocol.js";
import { AutohealWorker } from "../tasks/autoheal-worker.js";
import type { LiveEvent } from "../live/live-events.js";
import type { Assessment } from "../tasks/update-assessor.js";
import { hosts } from "../database/schema.js";

const update = { status: "available" as const, checkedAt: 1, remoteDigest: `sha256:${"c".repeat(64)}` };

describe("container actions", () => {
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let token: string;
  let hostId: string;

  beforeEach(async () => {
    controlPlane = await startTestControlPlane();
    admin = (await fullySignedInAdmin(controlPlane)).client;
    const enrolled = (await admin.post(API_ROUTES.hosts, { label: "Alder" })).json<EnrolledHostView>();
    token = runnerTokenOf(enrolled);
    hostId = enrolled.host.id;
    await report([
      containerSnapshot({ name: "paperless" }),
      containerSnapshot({ name: "whoami", update, updatePolicy: "auto" }),
      containerSnapshot({ name: "postgres", update, updatePolicy: "off" }),
    ]);
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  // A live host: one in dry-run lets nothing be changed from here.
  async function report(containers: ContainerSnapshot[], hostRules: Partial<Heartbeat> = {}) {
    const response = await controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      payload: heartbeatWith({ containers, dryRun: false, ...hostRules }),
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
  }
  const ask = (containerName: string, payload: object, client = admin) =>
    client.post(apiPath(API_ROUTES.containerActions, { hostId, containerName }), payload);
  const takeWork = async () =>
    (
      await controlPlane.runnerApp.inject({
        method: "GET",
        url: RUNNER_ROUTES.work,
        headers: { authorization: `Bearer ${token}` },
      })
    ).json<WorkResponse>();
  const answer = (jobId: string, result: object) =>
    controlPlane.runnerApp.inject({
      method: "POST",
      url: apiPath(RUNNER_ROUTES.jobResult, { jobId }),
      payload: result,
      headers: { authorization: `Bearer ${token}` },
    });
  const detail = async (taskId: string) =>
    (await admin.get(apiPath(API_ROUTES.task, { taskId }))).json<TaskDetailView>();
  const openTasks = async () => (await admin.get(API_ROUTES.tasks)).json<TaskSummaryView[]>();

  it("grants no-checkpoint permission only to an update explicitly requested by an admin", async () => {
    expect((await ask("whoami", { action: "update" })).statusCode).toBe(200);
    const [work] = (await takeWork()).jobs;
    expect(work).toMatchObject({ action: "update", allowWithoutCheckpoint: true });
  });

  it("delivers an action to the host's runner once, and records what it did", async () => {
    const asked = await ask("paperless", { action: "restart" });
    expect(asked.statusCode, asked.body).toBe(200);
    const job = asked.json<JobView>();
    expect(job).toMatchObject({
      action: "restart",
      status: "pending",
      requestedBy: "admin",
      containerName: "paperless",
    });
    expect((await ask("paperless", { action: "restart" })).json<JobView>().id).toBe(job.id);

    const work = await takeWork();
    expect(work.jobs).toEqual([
      {
        id: job.id,
        containerName: "paperless",
        action: "restart",
        requestedBy: "admin",
        expiresAt: expect.any(Number),
      },
    ]);
    expect((await takeWork()).jobs).toEqual([]);

    const answered = await answer(job.id, { succeeded: true, outcome: "Restarted paperless.", output: null });
    expect(answered.statusCode).toBe(204);
    const [listed] = (await admin.get(`${API_ROUTES.jobs}?hostId=${hostId}&containerName=paperless`)).json<JobView[]>();
    expect(listed).toMatchObject({ id: job.id, status: "succeeded", outcome: "Restarted paperless." });
    expect((await answer(job.id, { succeeded: true, outcome: "Restarted paperless.", output: null })).statusCode).toBe(
      204,
    );
    expect((await answer(job.id, { succeeded: true, outcome: "again", output: null })).statusCode).toBe(409);
    expect(controlPlane.stdout.join("")).toContain('"action":"container.action_requested"');
  });

  it("tells of an action's end once, however late its result is posted again", async () => {
    const heard: boolean[] = [];
    controlPlane.services.jobsService.onFinished((_job, succeeded) => heard.push(succeeded));
    const restarted = { succeeded: true, outcome: "Restarted paperless.", output: null };
    const job = (await ask("paperless", { action: "restart" })).json<JobView>();
    await takeWork();
    expect((await answer(job.id, restarted)).statusCode).toBe(204);

    // Long after the time it had to answer: the sweep that gives up on silent actions has run since.
    controlPlane.clock.now += JOB_ANSWER_MILLISECONDS;
    await takeWork();
    expect((await answer(job.id, restarted)).statusCode).toBe(204);
    expect((await answer(job.id, { ...restarted, succeeded: false })).statusCode).toBe(409);
    expect(heard).toEqual([true]);
  });

  it("gives the jobs asked for by id, past the latest the list shows, and only this host's", async () => {
    expect((await ask("whoami", { action: "restart" })).statusCode).toBe(200);
    const first = (await admin.get(`${API_ROUTES.jobs}?hostId=${hostId}`)).json<JobView[]>()[0]!;
    const sqlite = controlPlane.services.databaseHandle.sqlite;
    const later = sqlite.prepare(
      "INSERT INTO jobs (id, host_id, container_name, action, status, created_at, expires_at) VALUES (?, ?, 'whoami', 'restart', 'succeeded', ?, ?)",
    );
    for (let newer = 1; newer <= JOB_LIST_LIMIT; newer += 1) {
      const at = controlPlane.clock.now + newer;
      later.run(randomUUID(), hostId, at, at);
    }
    const listed = (await admin.get(`${API_ROUTES.jobs}?hostId=${hostId}`)).json<JobView[]>();
    expect(listed.map(({ id }) => id)).not.toContain(first.id);

    const byIds = (ids: string[], host = hostId) =>
      admin.get(
        `${API_ROUTES.jobs}?${new URLSearchParams({ [JOB_QUERY.hostId]: host, [JOB_QUERY.ids]: ids.join(",") })}`,
      );
    expect((await byIds([first.id])).json<JobView[]>().map(({ id }) => id)).toEqual([first.id]);
    expect((await byIds([first.id], randomUUID())).json<JobView[]>()).toEqual([]);
    const tooMany = Array.from({ length: JOB_IDS_PER_ASK + 1 }, () => randomUUID());
    expect((await byIds(tooMany)).statusCode).toBe(400);
  });

  describe("what waited for a person about a container", () => {
    const waitingAbout = (containerName: string) =>
      controlPlane.services.incidentsService.create(
        controlPlane.services.databaseHandle.database.select().from(hosts).get()!,
        {
          detectedAt: controlPlane.clock.now,
          report: {
            containerName,
            image: `${containerName}:1`,
            trigger: "die",
            stateSummary: "status=restarting",
            healthOutputs: [],
            knownContainers: [containerName],
            protectedContainers: [],
            logs: "error",
          },
        },
        "awaiting_approval",
      );
    const statusOf = (incidentId: string) => controlPlane.services.incidentsService.find(incidentId).status;
    const stopped = async (jobId: string, succeeded: boolean) => {
      await takeWork();
      const answered = await answer(jobId, { succeeded, outcome: succeeded ? "Stopped." : "Refused.", output: null });
      expect(answered.statusCode).toBe(204);
    };

    it("is settled once they stop it themselves", async () => {
      const waiting = waitingAbout("paperless");
      const other = waitingAbout("whoami");
      await stopped((await ask("paperless", { action: "stop" })).json<JobView>().id, true);
      expect(controlPlane.services.incidentsService.find(waiting.id)).toMatchObject({
        status: "resolved",
        verdict: "no longer needed",
        outcome: "paperless was stopped from the dashboard: nothing is left to decide.",
      });
      expect(statusOf(other.id)).toBe("awaiting_approval");
    });

    it("stays while their stop fails, they ask something else, or Autoheal stops it", async () => {
      const waiting = waitingAbout("paperless");
      await stopped((await ask("paperless", { action: "stop" })).json<JobView>().id, false);
      await stopped((await ask("paperless", { action: "restart" })).json<JobView>().id, true);
      const byAutoheal = controlPlane.services.jobsService.request(
        { kind: "agent", agent: "autoheal" },
        hostId,
        "paperless",
        "stop",
        null,
      );
      await stopped(byAutoheal.id, true);
      expect(statusOf(waiting.id)).toBe("awaiting_approval");
    });
  });

  describe("the copy a restore can go back to", () => {
    const COPY = "20261102T000000Z";
    const viewOf = async (jobId: string) => (await admin.get(apiPath(API_ROUTES.job, { jobId }))).json<JobView>();
    const restoreJob = () => {
      const job = controlPlane.services.jobsService.request(
        { kind: "user", actor: { userId: adminId(), username: "admin", ip: "127.0.0.1", requestId: "r" } },
        hostId,
        "paperless",
        "restore_container",
        null,
        {
          backup: {
            target: { container: "paperless", stack: null },
            directory: "/backups",
            copyDirectory: null,
            include: [],
            key: { recipient: "r".repeat(40), sealedKey: "k".repeat(40) },
            restoreId: COPY,
            hostId: null,
          },
        },
      );
      return job.id;
    };
    const adminId = () =>
      (controlPlane.services.databaseHandle.sqlite.prepare("SELECT id FROM users").get() as { id: string }).id;

    it("is kept with the restore's result, so it survives a reload", async () => {
      const jobId = restoreJob();
      await takeWork();
      const answered = await answer(jobId, {
        succeeded: true,
        outcome: "Restored.",
        output: null,
        recoveryBackupId: COPY,
      });
      expect(answered.statusCode).toBe(204);
      expect(await viewOf(jobId)).toMatchObject({ status: "succeeded", recoveryBackupId: COPY });
    });

    it("is none for a runner that does not say, or for anything but a restore", async () => {
      const jobId = restoreJob();
      await takeWork();
      await answer(jobId, { succeeded: true, outcome: "Restored.", output: null });
      expect(await viewOf(jobId)).toMatchObject({ recoveryBackupId: null });

      const other = (await ask("paperless", { action: "restart" })).json<JobView>();
      await takeWork();
      await answer(other.id, { succeeded: true, outcome: "Restarted.", output: null, recoveryBackupId: COPY });
      expect(await viewOf(other.id)).toMatchObject({ recoveryBackupId: null });
    });

    it("never goes out without what it backs up or restores", () => {
      const author = {
        kind: "user" as const,
        actor: { userId: adminId(), username: "admin", ip: "127.0.0.1", requestId: "r" },
      };
      for (const action of ["backup_container", "restore_container"] as const) {
        expect(
          () => controlPlane.services.jobsService.request(author, hostId, "paperless", action, null),
          action,
        ).toThrow(expect.objectContaining({ code: "invalid_request" }));
      }
    });

    it("refuses what is not a backup's name", async () => {
      const jobId = restoreJob();
      await takeWork();
      const answered = await answer(jobId, {
        succeeded: true,
        outcome: "x",
        output: null,
        recoveryBackupId: "../other",
      });
      expect(answered.statusCode).toBe(400);
    });
  });

  it("fails only a job this version cannot read, and still delivers the ones beside it, once", async () => {
    expect((await ask("paperless", { action: "restart" })).statusCode).toBe(200);
    expect((await ask("whoami", { action: "restart" })).statusCode).toBe(200);
    const { sqlite } = controlPlane.services.databaseHandle;
    const unreadable = (
      sqlite.prepare("SELECT id FROM jobs WHERE container_name = 'paperless'").get() as { id: string }
    ).id;
    // As a row saved by another version, or damaged, would read: its details no longer fit what this one sends.
    sqlite.prepare("UPDATE jobs SET action = 'create_volume', volume_json = 'null' WHERE id = ?").run(unreadable);

    const answer = await controlPlane.runnerApp.inject({
      method: "GET",
      url: RUNNER_ROUTES.work,
      headers: { authorization: `Bearer ${token}` },
    });

    expect(answer.statusCode).toBe(200);
    expect(answer.json<WorkResponse>().jobs.map((job) => job.containerName)).toEqual(["whoami"]);
    expect(sqlite.prepare("SELECT status, outcome FROM jobs WHERE id = ?").get(unreadable)).toEqual({
      status: "failed",
      outcome: JOB_OUTCOMES.unreadable,
    });
    expect((await takeWork()).jobs).toEqual([]);
  });

  describe("a job whose stored details do not read", () => {
    const prepare = (sql: string) => controlPlane.services.databaseHandle.sqlite.prepare(sql);
    const idOf = (containerName: string) =>
      (prepare("SELECT id FROM jobs WHERE container_name = ?").get(containerName) as { id: string }).id;
    const statusOf = (id: string) => prepare("SELECT status, outcome FROM jobs WHERE id = ?").get(id);
    const failedUnread = { status: "failed", outcome: JOB_OUTCOMES.unreadable };

    it("fails alone, delivers the one beside it once, and leaves the history readable with the stored text kept", async () => {
      for (const name of ["paperless", "whoami", "postgres"])
        expect((await ask(name, { action: "restart" })).statusCode).toBe(200);
      const [packages, stack] = [idOf("paperless"), idOf("postgres")];
      // As damaged rows would read: text that is not JSON where the packages and the stack are kept.
      const damagedPackages = '["openssl",';
      prepare("UPDATE jobs SET action = ?, packages_json = ? WHERE id = ?").run(
        JOB_ACTION.upgradePackages,
        damagedPackages,
        packages,
      );
      prepare("UPDATE jobs SET action = ?, stack_json = ? WHERE id = ?").run(JOB_ACTION.stackUp, '{"project":', stack);

      const work = await takeWork();
      expect(work.jobs.map((job) => job.containerName)).toEqual(["whoami"]);
      expect(statusOf(packages)).toEqual(failedUnread);
      expect(statusOf(stack)).toEqual(failedUnread);
      expect((await takeWork()).jobs).toEqual([]);

      const history = await admin.get(`${API_ROUTES.jobs}?hostId=${hostId}`);
      expect(history.statusCode, history.body).toBe(200);
      expect(history.json<JobView[]>()).toHaveLength(3);
      expect(prepare("SELECT packages_json AS kept FROM jobs WHERE id = ?").get(packages)).toEqual({
        kept: damagedPackages,
      });
    });

    it("is never sent asking for no packages in place of a list that does not fit", async () => {
      expect((await ask("whoami", { action: "restart" })).statusCode).toBe(200);
      const job = idOf("whoami");
      prepare("UPDATE jobs SET action = ?, packages_json = ? WHERE id = ?").run(
        JOB_ACTION.upgradePackages,
        JSON.stringify({ openssl: true }),
        job,
      );

      expect((await takeWork()).jobs).toEqual([]);
      expect(statusOf(job)).toEqual(failedUnread);
    });
  });

  it("keeps partial-stop recovery details in failed job history", async () => {
    const requested = (await ask("whoami", { action: "update" })).json<JobView>();
    await takeWork();
    const output = JSON.stringify({
      phase: "dependent-stop-failed",
      provider: { name: "whoami", id: "provider-id", changed: false },
      originallyRunning: [{ name: "client", id: "client-id" }],
      stopped: [{ name: "client", id: "client-id" }],
      restarted: [],
      restartFailures: [{ name: "client", id: "client-id", error: "synthetic failure" }],
    });
    expect(
      (
        await answer(requested.id, {
          succeeded: false,
          outcome: "Could not update whoami: stopping second failed. Could not restart client.",
          output,
        })
      ).statusCode,
    ).toBe(204);
    const history = (await admin.get(`${API_ROUTES.jobs}?hostId=${hostId}&containerName=whoami`)).json<JobView[]>();
    expect(history.find(({ id }) => id === requested.id)).toMatchObject({ status: "failed", output });
  });

  it("shows an update's progress on its job while it runs, and tells the dashboards each move", async () => {
    const heard: LiveEvent[] = [];
    controlPlane.services.live.subscribe((event) => heard.push(event));
    const job = (await ask("whoami", { action: "update" })).json<JobView>();
    await takeWork();
    const progress: UpdateProgress = {
      phase: "pulling",
      layers: [{ id: "4f4fb700ef54", state: "downloading", current: 512, total: 1024 }],
      downloaded: 512,
      total: 1024,
      bytesPerSecond: 256,
      log: ["4f4fb700ef54: Downloading"],
    };
    const sent = await controlPlane.runnerApp.inject({
      method: "POST",
      url: apiPath(RUNNER_ROUTES.jobProgress, { jobId: job.id }),
      payload: { update: progress },
      headers: { authorization: `Bearer ${token}` },
    });
    expect(sent.statusCode, sent.body).toBe(204);
    const latest = async () => (await admin.get(`${API_ROUTES.jobs}?hostId=${hostId}`)).json<JobView[]>()[0]!;
    expect(await latest()).toMatchObject({ id: job.id, status: "delivered", progress });

    await answer(job.id, { succeeded: true, outcome: "Updated whoami.", output: null });
    expect((await latest()).progress).toBeNull();
    expect(heard).toEqual([
      { kind: "job", hostId, jobId: job.id },
      { kind: "job", hostId, jobId: job.id },
      { kind: "progress", hostId, jobId: job.id, progress },
      { kind: "job", hostId, jobId: job.id },
    ]);
  });

  it("tells the dashboards a running job's output as it grows, at most once a second", async () => {
    const heard: LiveEvent[] = [];
    const job = (await ask("whoami", { action: "update" })).json<JobView>();
    await takeWork();
    controlPlane.services.live.subscribe((event) => heard.push(event));
    const output = async (text: string) =>
      (
        await controlPlane.runnerApp.inject({
          method: "POST",
          url: apiPath(RUNNER_ROUTES.jobProgress, { jobId: job.id }),
          payload: { output: text },
          headers: { authorization: `Bearer ${token}` },
        })
      ).statusCode;
    expect(await output("Reading package lists...")).toBe(204);
    expect(await output("Reading package lists... Done")).toBe(204);
    controlPlane.clock.now += JOB_OUTPUT_EVENT_MILLISECONDS;
    expect(await output("Unpacking openssl")).toBe(204);
    // Said to be output alone: nothing of where the job stands changed.
    expect(heard).toEqual([
      { kind: "job", hostId, jobId: job.id, output: true },
      { kind: "job", hostId, jobId: job.id, output: true },
    ]);
  });

  it("lets a person start, stop or remove a copy an update kept aside, though Autoheal keeps its hands off it", async () => {
    const old = "paperless-autoheal-old";
    await report([
      containerSnapshot({ name: "paperless" }),
      containerSnapshot({ name: old, state: "exited", exitCode: 1 }),
    ]);
    for (const action of ["start", "stop", "remove"]) {
      const asked = await ask(old, { action });
      expect(asked.statusCode, asked.body).toBe(200);
    }
    // Only rolling its successor back changes it otherwise.
    const updating = await ask(old, { action: "update" });
    expect(updating.statusCode).toBe(422);
    expect(updating.json<{ error: string }>().error).toBe("hands_off");
    // Autoheal, the agent or the assistant never act on it on their own.
    const agent = { kind: "agent", agent: "autoheal" } as const;
    expect(() => controlPlane.services.jobsService.request(agent, hostId, old, "start", null)).toThrow("hands_off");
    expect((await takeWork()).jobs.map((job) => [job.action, job.containerName])).toEqual([
      ["start", old],
      ["stop", old],
      ["remove", old],
    ]);
  });

  it("refuses to change what the host keeps Autoheal's hands off, but still reads its logs", async () => {
    await report([containerSnapshot({ name: "paperless" }), containerSnapshot({ name: "newt" })], {
      protectedContainers: ["newt"],
    });
    const refused = await ask("newt", { action: "restart" });
    expect(refused.statusCode).toBe(422);
    expect(refused.json<{ error: string }>().error).toBe("hands_off");
    expect((await ask("newt", { action: "logs" })).statusCode).toBe(200);

    await report([containerSnapshot({ name: "paperless" })], { dryRun: true });
    expect((await ask("paperless", { action: "stop" })).statusCode).toBe(422);
    expect((await takeWork()).jobs.map((job) => job.action)).toEqual(["logs"]);
  });

  it("checks a whole host for updates", async () => {
    const asked = await admin.post(apiPath(API_ROUTES.hostActions, { hostId }), { action: "check_updates" });
    expect(asked.json<JobView>()).toMatchObject({ action: "check_updates", containerName: "" });
    expect((await takeWork()).jobs.map((job) => job.action)).toEqual(["check_updates"]);
  });

  it("refuses containers the host does not have, and updates a label turned off", async () => {
    expect((await ask("ghost", { action: "restart" })).json()).toEqual({ error: "container_not_found" });
    expect((await ask("postgres", { action: "update" })).json()).toEqual({ error: "job_unavailable" });
    expect((await ask("paperless", { action: "check_updates" })).statusCode).toBe(400);
    // What carries details of its own is asked for elsewhere: sent here without them, it would be a job that fails.
    for (const action of ["backup_container", "restore_container", "change_tag", "edit"]) {
      const asked = await ask("paperless", { action });
      expect(asked.statusCode, action).toBe(400);
      expect(asked.json(), action).toMatchObject({ error: "invalid_request" });
    }
    expect((await takeWork()).jobs).toEqual([]);
    await admin.post(apiPath(API_ROUTES.hostRevoke, { hostId }));
    expect((await ask("paperless", { action: "restart" })).json()).toEqual({ error: "host_revoked" });
  });

  it("works an update task: in progress while it runs, closed when the update succeeds", async () => {
    await controlPlane.services.detectorService.run();
    const task = (await openTasks()).find((candidate) => candidate.title === "Update paperless on Alder");
    expect(task).toBeUndefined();
    await report([containerSnapshot({ name: "paperless", update })]);
    await controlPlane.services.detectorService.run();
    const updateTask = (await openTasks()).find((candidate) => candidate.title === "Update paperless on Alder")!;

    const job = (await ask("paperless", { action: "update", taskId: updateTask.id })).json<JobView>();
    expect((await detail(updateTask.id)).status).toBe("in_progress");
    await takeWork();
    await answer(job.id, {
      succeeded: true,
      outcome: "Updated paperless to the newest image, and it is running.",
      output: null,
    });
    const done = await detail(updateTask.id);
    expect(done.status).toBe("done");
    expect(done.jobs.map((entry) => entry.status)).toEqual(["succeeded"]);
    expect(done.activity.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(["job_requested", "status_changed", "job_finished"]),
    );
  });

  it("refuses to work a task by acting on a container it is not about", async () => {
    await report([containerSnapshot({ name: "paperless", update }), containerSnapshot({ name: "whoami" })]);
    await controlPlane.services.detectorService.run();
    const updateTask = (await openTasks()).find((candidate) => candidate.title === "Update paperless on Alder")!;
    const elsewhere = await ask("whoami", { action: "update", taskId: updateTask.id });
    expect(elsewhere.json()).toEqual({ error: "invalid_target" });
  });

  it("expires an action nobody collected, and fails one the runner never answered", async () => {
    const forgotten = (await ask("paperless", { action: "restart" })).json<JobView>();
    controlPlane.clock.now += JOB_EXPIRY_MILLISECONDS + 1;
    expect((await takeWork()).jobs).toEqual([]);
    const expired = (await admin.get(apiPath(API_ROUTES.job, { jobId: forgotten.id }))).json<JobView>();
    expect(expired.status).toBe("expired");

    const silent = (await ask("paperless", { action: "stop" })).json<JobView>();
    await takeWork();
    controlPlane.clock.now += JOB_ANSWER_MILLISECONDS + 1;
    // Its runner is gone and collects nothing: the host's list says so all the same.
    await admin.get(`${API_ROUTES.jobs}?${new URLSearchParams({ [JOB_QUERY.hostId]: silent.hostId })}`);
    const failed = (await admin.get(apiPath(API_ROUTES.job, { jobId: silent.id }))).json<JobView>();
    expect(failed).toMatchObject({ status: "failed", outcome: expect.stringContaining("never said how it went") });
  });

  it("fails a job its runner never answered at the next sweep, with nobody polling or listing, and gives its task back", async () => {
    await controlPlane.services.detectorService.run();
    const task = (await openTasks()).find((candidate) => candidate.title === "Update whoami on Alder")!;
    await admin.request({
      method: "PATCH",
      url: apiPath(API_ROUTES.task, { taskId: task.id }),
      payload: { assignee: { kind: "user", id: (await detail(task.id)).assignee!.id } },
    });
    const job = (await ask("whoami", { action: "update", taskId: task.id })).json<JobView>();
    await takeWork();
    // Its host goes quiet: no poll comes again, and nobody opens a list of jobs.
    controlPlane.clock.now += JOB_ANSWER_MILLISECONDS + 1;
    const viewOf = async () => (await admin.get(apiPath(API_ROUTES.job, { jobId: job.id }))).json<JobView>();
    expect((await viewOf()).status).toBe("delivered");
    controlPlane.services.jobsService.expireStale();
    expect(await viewOf()).toMatchObject({
      status: "failed",
      outcome: expect.stringContaining("never said how it went"),
    });
    expect((await detail(task.id)).status).toBe("todo");
  });

  it("leaves a person's task waiting again when their update fails, and closes it once the update is gone", async () => {
    await controlPlane.services.detectorService.run();
    const task = (await openTasks()).find((candidate) => candidate.title === "Update whoami on Alder")!;
    await admin.request({
      method: "PATCH",
      url: apiPath(API_ROUTES.task, { taskId: task.id }),
      payload: { assignee: { kind: "user", id: (await detail(task.id)).assignee!.id } },
    });
    const job = (await ask("whoami", { action: "update", taskId: task.id })).json<JobView>();
    expect((await detail(task.id)).status).toBe("in_progress");
    await takeWork();
    await answer(job.id, {
      succeeded: false,
      outcome: "Could not update whoami (Docker answered HTTP 400).",
      output: null,
    });
    expect((await detail(task.id)).status).toBe("todo");

    // Updated by hand meanwhile: the next check finds it current, and the task closes by itself.
    await report([
      containerSnapshot({ name: "paperless" }),
      containerSnapshot({ name: "whoami", update: { ...update, status: "current" }, updatePolicy: "auto" }),
      containerSnapshot({ name: "postgres", update, updatePolicy: "off" }),
    ]);
    await controlPlane.services.detectorService.run();
    expect((await detail(task.id)).status).toBe("done");
  });

  describe("Autoheal's own updates", () => {
    const workerWith = (assessment: Assessment) =>
      new AutohealWorker({
        tasks: controlPlane.services.tasksService,
        jobs: controlPlane.services.jobsService,
        inventory: controlPlane.services.inventoryService,
        assessor: { assess: async () => assessment },
        notifier: controlPlane.services.notifier,
      });
    const whoamiTask = async () => {
      await controlPlane.services.detectorService.run();
      return (await openTasks()).find((candidate) => candidate.title === "Update whoami on Alder")!;
    };
    const updatesOnTheirWay = (count: number) =>
      vi.waitFor(async () => {
        const listed = await admin.get(`${API_ROUTES.jobs}?hostId=${hostId}&containerName=whoami`);
        const open = listed.json<JobView[]>();
        expect(open).toHaveLength(count);
        return open;
      });
    const GOING_AHEAD: Assessment = { decision: "update", reason: "A web demo with no data." };
    const FAILED = { succeeded: false, outcome: "Could not pull whoami: manifest unknown", output: null };
    const UPDATED = { succeeded: true, outcome: "Updated whoami.", output: null };
    const stateOf = async (taskId: string) => {
      const { status, checkedOut, assignee } = await detail(taskId);
      return { status, checkedOut, assignee: assignee?.kind };
    };
    // What a task's activity gained since it was looked at.
    const gainedSince = async (before: TaskDetailView) => {
      const known = new Set(before.activity.map(({ id }) => id));
      const { activity } = await detail(before.id);
      return activity.filter(({ id }) => !known.has(id)).map(({ kind }) => kind);
    };

    it("updates when nothing says to wait, and holds on to the task until the runner answers", async () => {
      const task = await whoamiTask();
      await workerWith({ decision: "update", reason: "A web demo with no data." }).run();
      const working = await detail(task.id);
      expect(working).toMatchObject({ status: "in_progress", checkedOut: true });
      expect(working.comments.map((comment) => [comment.author, comment.body])).toEqual([
        ["Autoheal", "Going ahead: A web demo with no data."],
      ]);
      const [job] = (await takeWork()).jobs;
      expect(job).toMatchObject({ action: "update", containerName: "whoami", requestedBy: "Autoheal" });
      expect(job).not.toHaveProperty("allowWithoutCheckpoint");
      await answer(job!.id, { succeeded: false, outcome: "Could not pull whoami: manifest unknown", output: null });
      const handedOver = await detail(task.id);
      expect(handedOver).toMatchObject({ status: "todo", checkedOut: false, heldBecause: null });
      expect(handedOver.assignee).toMatchObject({ kind: "user", name: "admin" });
    });

    it("asks for an update of its own beside a person's own on its way, and ends its task by its own answer", async () => {
      const task = await whoamiTask();
      const own = (await ask("whoami", { action: "update" })).json<JobView>();
      await workerWith(GOING_AHEAD).run();
      const autoheals = (await updatesOnTheirWay(2)).find(({ id }) => id !== own.id)!;

      const sent = new Map((await takeWork()).jobs.map((job) => [job.id, job]));
      expect(sent.get(own.id)).toMatchObject({ requestedBy: "admin", allowWithoutCheckpoint: true });
      expect(sent.get(own.id)).not.toHaveProperty("automatic");
      expect(sent.get(autoheals.id)).toMatchObject({ requestedBy: "Autoheal", automatic: true });
      expect(sent.get(autoheals.id)).not.toHaveProperty("allowWithoutCheckpoint");

      // The person's own went first and failed: Autoheal's task is still its own, until its own update answers.
      await answer(own.id, { succeeded: false, outcome: "Could not pull whoami: manifest unknown", output: null });
      expect(await detail(task.id)).toMatchObject({ status: "in_progress", checkedOut: true });
      await answer(autoheals.id, { succeeded: true, outcome: "Updated whoami.", output: null });
      expect(await detail(task.id)).toMatchObject({ status: "done", checkedOut: false });
    });

    it("lets a person's own update go ahead without a copy of its data, though Autoheal's is on its way", async () => {
      await whoamiTask();
      await workerWith(GOING_AHEAD).run();
      const [autoheals] = await updatesOnTheirWay(1);

      const own = (await ask("whoami", { action: "update" })).json<JobView>();
      expect(own.id).not.toBe(autoheals!.id);
      expect((await ask("whoami", { action: "update" })).json<JobView>().id).toBe(own.id);
      const sent = new Map((await takeWork()).jobs.map((job) => [job.id, job]));
      expect(sent.get(own.id)).toMatchObject({ requestedBy: "admin", allowWithoutCheckpoint: true });
      expect(sent.get(autoheals!.id)).not.toHaveProperty("allowWithoutCheckpoint");
    });

    describe("the answer that comes after all, for an update given up on", () => {
      // Each job's end, as the parts that follow jobs are told of it.
      const endsHeard = () => {
        const heard: boolean[] = [];
        controlPlane.services.jobsService.onFinished((_job, succeeded) => heard.push(succeeded));
        return heard;
      };
      // Its runner collects the update and never says how it went.
      const givenUpOn = async () => {
        const [job] = (await takeWork()).jobs;
        controlPlane.clock.now += JOB_ANSWER_MILLISECONDS;
        expect((await takeWork()).jobs).toEqual([]);
        return job!;
      };
      const handToAutoheal = (taskId: string) =>
        admin.request({
          method: "PATCH",
          url: apiPath(API_ROUTES.task, { taskId }),
          payload: { assignee: { kind: "agent", id: "autoheal" } },
        });

      it("is heard once more, and ends the task where the update went through", async () => {
        const heard = endsHeard();
        const task = await whoamiTask();
        await workerWith(GOING_AHEAD).run();
        const job = await givenUpOn();
        expect(await stateOf(task.id)).toEqual({ status: "todo", checkedOut: false, assignee: "user" });

        expect((await answer(job.id, UPDATED)).statusCode).toBe(204);
        expect(await stateOf(task.id)).toEqual({ status: "done", checkedOut: false, assignee: "user" });
        expect((await answer(job.id, UPDATED)).statusCode).toBe(204);
        expect(heard).toEqual([false, true]);
      });

      it("is written into a task Autoheal is trying again, and takes that try from nobody", async () => {
        const task = await whoamiTask();
        await workerWith(GOING_AHEAD).run();
        const first = await givenUpOn();
        await handToAutoheal(task.id);
        await workerWith(GOING_AHEAD).run();
        const [again] = (await takeWork()).jobs;
        const trying = await detail(task.id);
        expect(await stateOf(task.id)).toEqual({ status: "in_progress", checkedOut: true, assignee: "agent" });

        expect((await answer(first.id, FAILED)).statusCode).toBe(204);
        expect(await stateOf(task.id)).toEqual({ status: "in_progress", checkedOut: true, assignee: "agent" });
        expect(await gainedSince(trying)).toEqual(["job_finished"]);
        await answer(again!.id, UPDATED);
        expect(await stateOf(task.id)).toEqual({ status: "done", checkedOut: false, assignee: "agent" });
      });

      it("does not open a task again that the next try has done", async () => {
        const task = await whoamiTask();
        await workerWith(GOING_AHEAD).run();
        const first = await givenUpOn();
        await handToAutoheal(task.id);
        await workerWith(GOING_AHEAD).run();
        const [again] = (await takeWork()).jobs;
        await answer(again!.id, UPDATED);
        const done = await detail(task.id);
        expect(await stateOf(task.id)).toEqual({ status: "done", checkedOut: false, assignee: "agent" });

        expect((await answer(first.id, FAILED)).statusCode).toBe(204);
        expect(await stateOf(task.id)).toEqual({ status: "done", checkedOut: false, assignee: "agent" });
        expect(await gainedSince(done)).toEqual(["job_finished"]);
      });

      it("leaves a person's own next try at work on the task", async () => {
        const task = await whoamiTask();
        await ask("whoami", { action: "update", taskId: task.id });
        const first = await givenUpOn();
        await ask("whoami", { action: "update", taskId: task.id });
        const trying = await detail(task.id);
        expect(trying.status).toBe("in_progress");

        expect((await answer(first.id, FAILED)).statusCode).toBe(204);
        expect((await detail(task.id)).status).toBe("in_progress");
        expect(await gainedSince(trying)).toEqual(["job_finished"]);
      });
    });

    describe("a job that fails once another has done its task", () => {
      const DONE = { status: "done", checkedOut: false, assignee: "agent" };
      // A person's own update and Autoheal's for the one task, both collected by its runner.
      const bothOnTheirWay = async (taskId: string) => {
        const own = (await ask("whoami", { action: "update", taskId })).json<JobView>();
        await workerWith(GOING_AHEAD).run();
        const autoheals = (await updatesOnTheirWay(2)).find(({ id }) => id !== own.id)!;
        await takeWork();
        return { own, autoheals };
      };

      it.each([
        ["a person's own went through and Autoheal's then failed", "own", "autoheals"],
        ["Autoheal's went through and a person's own then failed", "autoheals", "own"],
      ] as const)("leaves the task done where %s", async (_case, first, then) => {
        const task = await whoamiTask();
        const updates = await bothOnTheirWay(task.id);
        await answer(updates[first].id, UPDATED);
        const done = await detail(task.id);
        expect(await stateOf(task.id)).toEqual(DONE);

        expect((await answer(updates[then].id, FAILED)).statusCode).toBe(204);
        expect(await stateOf(task.id)).toEqual(DONE);
        expect(await gainedSince(done)).toEqual(["job_finished"]);
      });

      it("leaves the task done where the other is given up on, its runner never saying how it went", async () => {
        const task = await whoamiTask();
        const { own } = await bothOnTheirWay(task.id);
        await answer(own.id, UPDATED);
        const done = await detail(task.id);

        controlPlane.clock.now += JOB_ANSWER_MILLISECONDS;
        await takeWork();
        expect(await stateOf(task.id)).toEqual(DONE);
        expect(await gainedSince(done)).toEqual(["job_finished"]);
      });

      it("leaves a task cancelled that a person cancelled while Autoheal's update was on its way", async () => {
        const task = await whoamiTask();
        await workerWith(GOING_AHEAD).run();
        const [job] = (await takeWork()).jobs;
        const change = { method: "PATCH", url: apiPath(API_ROUTES.task, { taskId: task.id }) } as const;
        expect((await admin.request({ ...change, payload: { status: "cancelled" } })).statusCode).toBe(200);
        const cancelled = await detail(task.id);

        expect((await answer(job!.id, FAILED)).statusCode).toBe(204);
        expect(await stateOf(task.id)).toEqual({ status: "cancelled", checkedOut: false, assignee: "agent" });
        expect(await gainedSince(cancelled)).toEqual(["job_finished"]);
      });
    });

    it("says an update came back to a person because its data could not be copied first, until a try fails otherwise", async () => {
      const task = await whoamiTask();
      await workerWith({ decision: "update", reason: "A web demo with no data." }).run();
      const [job] = (await takeWork()).jobs;
      const outcome = `Could not update whoami (${JOB_OUTCOMES.checkpointRequired}.${JOB_OUTCOMES.checkpointSkipped("the copy failed: files vanished while it copied (rsync code 24)")}). The old container is back as it was.`;
      await answer(job!.id, { succeeded: false, outcome, output: null });
      const held = await detail(task.id);
      expect(held).toMatchObject({ status: "todo", heldBecause: "data_not_kept" });
      expect((await openTasks()).find(({ id }) => id === task.id)?.heldBecause).toBe("data_not_kept");

      // Handed back to Autoheal, it tries again and fails another way: the copy is no longer why it waits.
      await admin.request({
        method: "PATCH",
        url: apiPath(API_ROUTES.task, { taskId: task.id }),
        payload: { assignee: { kind: "agent", id: "autoheal" } },
      });
      await workerWith({ decision: "update", reason: "A web demo with no data." }).run();
      const [again] = (await takeWork()).jobs;
      await answer(again!.id, { succeeded: false, outcome: "Could not pull whoami: manifest unknown", output: null });
      const back = await detail(task.id);
      expect(back.assignee).toMatchObject({ kind: "user" });
      expect(back.heldBecause).toBeNull();
    });

    it("forgets why the last try failed once the update is gone and a new one opens the task again", async () => {
      const task = await whoamiTask();
      await workerWith({ decision: "update", reason: "A web demo with no data." }).run();
      const [job] = (await takeWork()).jobs;
      const outcome = JOB_OUTCOMES.refusedWithoutCheckpoint("whoami", JOB_OUTCOMES.checkpointUnavailable);
      await answer(job!.id, { succeeded: false, outcome, output: null });
      const current = { ...update, status: "current" as const };
      await report([containerSnapshot({ name: "whoami", update: current, updatePolicy: "auto" })]);
      await controlPlane.services.detectorService.run();
      expect((await detail(task.id)).status).toBe("done");

      const newer = { ...update, remoteDigest: `sha256:${"d".repeat(64)}` };
      await report([containerSnapshot({ name: "whoami", update: newer, updatePolicy: "auto" })]);
      await controlPlane.services.detectorService.run();
      const reopened = await detail(task.id);
      expect(reopened.status).not.toBe("done");
      expect(reopened.heldBecause).toBeNull();
    });

    it("says so of an update refused before anything stopped, with nowhere to keep its data", async () => {
      const task = await whoamiTask();
      await workerWith({ decision: "update", reason: "A web demo with no data." }).run();
      const [job] = (await takeWork()).jobs;
      const outcome = JOB_OUTCOMES.refusedWithoutCheckpoint("whoami", JOB_OUTCOMES.checkpointUnavailable);
      await answer(job!.id, { succeeded: false, outcome, output: null });
      expect((await detail(task.id)).heldBecause).toBe("data_not_kept");
    });

    it("gives the task back, saying why, once the host protects the container", async () => {
      const task = await whoamiTask();
      await report([containerSnapshot({ name: "whoami", update, updatePolicy: "auto" })], {
        protectedContainers: ["whoami"],
      });
      await workerWith({ decision: "update", reason: "A web demo with no data." }).run();
      const returned = await detail(task.id);
      expect(returned).toMatchObject({ status: "todo", checkedOut: false });
      expect(returned.assignee).toMatchObject({ kind: "user", name: "admin" });
      expect(returned.comments.at(-1)?.body).toBe(
        "Giving this back: whoami is protected on Alder, so Autoheal never changes it.",
      );
      expect((await takeWork()).jobs).toEqual([]);
    });

    it("hands the task to a person when the assessment holds it, and updates when the person gives it back", async () => {
      const task = await whoamiTask();
      await workerWith({ decision: "hold", reason: "A database on a moving tag." }).run();
      const held = await detail(task.id);
      expect(held.assignee).toMatchObject({ kind: "user", name: "admin" });
      expect(held.comments.at(-1)?.body).toBe("Holding this update for you: A database on a moving tag.");
      expect((await takeWork()).jobs).toEqual([]);

      await admin.request({
        method: "PATCH",
        url: apiPath(API_ROUTES.task, { taskId: task.id }),
        payload: { assignee: { kind: "agent", id: "autoheal" } },
      });
      await workerWith({ decision: "hold", reason: "Still a database." }).run();
      expect((await takeWork()).jobs.map((job) => job.action)).toEqual(["update"]);
      expect((await detail(task.id)).comments.at(-1)?.body).toContain("Updating as asked");
    });

    describe("a task that comes back for another image after Autoheal held the one before", () => {
      const NEXT_IMAGE = { ...update, remoteDigest: `sha256:${"7".repeat(64)}` };
      const giveToAutoheal = (taskId: string) =>
        admin.request({
          method: "PATCH",
          url: apiPath(API_ROUTES.task, { taskId }),
          payload: { assignee: { kind: "agent", id: "autoheal" } },
        });
      const reported = (whoami: Partial<ContainerSnapshot>) =>
        report([
          containerSnapshot({ name: "paperless" }),
          containerSnapshot({ name: "whoami", updatePolicy: "auto", ...whoami }),
          containerSnapshot({ name: "postgres", update, updatePolicy: "off" }),
        ]);
      // Held, then nothing left to update, so the task is cleared; then another image for the same container.
      const heldThenBack = async () => {
        const task = await whoamiTask();
        await workerWith({ decision: "hold", reason: "A database on a moving tag." }).run();
        await reported({});
        await controlPlane.services.detectorService.run();
        expect((await detail(task.id)).status).toBe("done");
        await reported({ update: NEXT_IMAGE });
        const back = await whoamiTask();
        expect(back.id).toBe(task.id);
        return back;
      };

      it("asks about the new image, and holds it, instead of taking the earlier hold for a person's yes", async () => {
        const task = await heldThenBack();

        await workerWith({ decision: "hold", reason: "Still a database." }).run();

        expect((await takeWork()).jobs).toEqual([]);
        const held = await detail(task.id);
        expect(held.comments.at(-1)?.body).toBe("Holding this update for you: Still a database.");
        expect(held.assignee).toMatchObject({ kind: "user", name: "admin" });
      });

      it("shows no advice from the image before until the new one is assessed", async () => {
        const task = await heldThenBack();

        expect((await openTasks()).find(({ id }) => id === task.id)?.advice ?? null).toBeNull();
      });

      it("still updates when a person gives it back after this hold", async () => {
        const task = await heldThenBack();
        await workerWith({ decision: "hold", reason: "Still a database." }).run();

        await giveToAutoheal(task.id);
        await workerWith({ decision: "hold", reason: "Still a database." }).run();

        expect((await takeWork()).jobs.map((job) => job.action)).toEqual(["update"]);
        expect((await detail(task.id)).comments.at(-1)?.body).toContain("Updating as asked");
      });
    });

    describe("when something changes while Ollama is still being asked", () => {
      // An assessor that answers only once let go, as a slow model does.
      const slowWorker = () => {
        let answer = (_assessment: Assessment) => {};
        const asked = new Promise<Assessment>((resolve) => {
          answer = resolve;
        });
        let reached = () => {};
        const asking = new Promise<void>((resolve) => {
          reached = resolve;
        });
        const worker = new AutohealWorker({
          tasks: controlPlane.services.tasksService,
          jobs: controlPlane.services.jobsService,
          inventory: controlPlane.services.inventoryService,
          assessor: {
            assess: async () => {
              reached();
              return asked;
            },
          },
          notifier: controlPlane.services.notifier,
        });
        return { run: worker.run(), asking, answer };
      };
      const GO: Assessment = { decision: "update", reason: "A stateless service." };

      it("starts nothing once the container was set to ask first, and gives the task to a person", async () => {
        const task = await whoamiTask();
        const slow = slowWorker();
        await slow.asking;
        const chosen = await admin.put(apiPath(API_ROUTES.containerControls, { hostId }), {
          names: ["whoami"],
          update: "ask",
        });
        expect(chosen.statusCode).toBe(204);

        slow.answer(GO);
        await slow.run;

        expect((await takeWork()).jobs).toEqual([]);
        const after = await detail(task.id);
        expect(after.assignee).toMatchObject({ kind: "user", name: "admin" });
        expect(after.checkedOut).toBe(false);
        expect(after.comments.at(-1)?.body).toContain("changed while this was being decided");
      });

      it("starts nothing once a person took the task, and leaves it as they set it", async () => {
        const task = await whoamiTask();
        const slow = slowWorker();
        await slow.asking;
        await admin.request({
          method: "PATCH",
          url: apiPath(API_ROUTES.task, { taskId: task.id }),
          payload: {
            assignee: {
              kind: "user",
              id: (await admin.get(API_ROUTES.session)).json<{ user: { id: string } }>().user.id,
            },
          },
        });

        slow.answer(GO);
        await slow.run;

        expect((await takeWork()).jobs).toEqual([]);
        const after = await detail(task.id);
        expect(after.assignee).toMatchObject({ kind: "user", name: "admin" });
        expect(after.comments.map((comment) => comment.body).join(" ")).not.toContain("changed while");
      });

      it("starts nothing on an image that is no longer the one it asked about, and asks about the new one next", async () => {
        const task = await whoamiTask();
        const slow = slowWorker();
        await slow.asking;
        await report([
          containerSnapshot({ name: "paperless" }),
          containerSnapshot({
            name: "whoami",
            update: { ...update, remoteDigest: `sha256:${"7".repeat(64)}` },
            updatePolicy: "auto",
          }),
          containerSnapshot({ name: "postgres", update, updatePolicy: "off" }),
        ]);

        slow.answer(GO);
        await slow.run;

        expect((await takeWork()).jobs).toEqual([]);
        expect((await detail(task.id)).assignee).toMatchObject({ kind: "agent" });
        await workerWith({ decision: "hold", reason: "The new one is a database." }).run();
        expect((await takeWork()).jobs).toEqual([]);
        expect((await detail(task.id)).comments.at(-1)?.body).toBe(
          "Holding this update for you: The new one is a database.",
        );
      });

      // FIX-084: a hold is an edit too, and the next task in the queue was read before the wait.
      it("leaves a task closed while Ollama was asked exactly as it was closed, though the answer is to hold", async () => {
        const task = await whoamiTask();
        const slow = slowWorker();
        await slow.asking;
        const closed = await admin.request({
          method: "PATCH",
          url: apiPath(API_ROUTES.task, { taskId: task.id }),
          payload: { status: "done" },
        });
        expect(closed.statusCode, closed.body).toBe(200);
        const before = await detail(task.id);

        slow.answer({ decision: "hold", reason: "It keeps data." });
        await slow.run;

        const after = await detail(task.id);
        expect(after.status).toBe("done");
        expect(after.assignee).toEqual(before.assignee);
        expect(after.comments).toEqual(before.comments);
        expect(after.checkedOut).toBe(false);
        expect((await takeWork()).jobs).toEqual([]);
      });

      it("leaves a task a person took meanwhile as they set it, though Ollama could not be asked", async () => {
        const task = await whoamiTask();
        const slow = slowWorker();
        await slow.asking;
        const { user } = (await admin.get(API_ROUTES.session)).json<{ user: { id: string } }>();
        await admin.request({
          method: "PATCH",
          url: apiPath(API_ROUTES.task, { taskId: task.id }),
          payload: { assignee: { kind: "user", id: user.id } },
        });
        const before = await detail(task.id);

        slow.answer({ decision: null, reason: "Ollama did not answer." });
        await slow.run;

        expect((await detail(task.id)).comments).toEqual(before.comments);
        expect((await takeWork()).jobs).toEqual([]);
      });

      it("does not update the next container in its queue, set to ask first while it waited on the one before", async () => {
        await report([
          containerSnapshot({ name: "paperless" }),
          containerSnapshot({ name: "whoami", update, updatePolicy: "auto" }),
          containerSnapshot({ name: "radicale", update, updatePolicy: "auto" }),
        ]);
        await whoamiTask();
        // Two of Autoheal's, in the order it will take them.
        const [first, next] = controlPlane.services.tasksService.autohealQueue();
        const nameOf = (title: string) => title.split(" ")[1]!;
        const slow = slowWorker();
        await slow.asking;
        const chosen = await admin.put(apiPath(API_ROUTES.containerControls, { hostId }), {
          names: [nameOf(next!.title)],
          update: "ask",
        });
        expect(chosen.statusCode).toBe(204);

        slow.answer(GO);
        await slow.run;

        const jobs = (await takeWork()).jobs;
        expect(jobs.map((job) => job.containerName)).toEqual([nameOf(first!.title)]);
        const after = await detail(next!.id);
        expect(after.assignee).toMatchObject({ kind: "user", name: "admin" });
        expect(after.comments.at(-1)?.body).toBe(AUTOHEAL_TEXT.asksFirstNow(nameOf(next!.title)));
      });

      it("still updates when nothing changed meanwhile", async () => {
        await whoamiTask();
        const slow = slowWorker();
        await slow.asking;

        slow.answer(GO);
        await slow.run;

        expect((await takeWork()).jobs.map((job) => job.action)).toEqual(["update"]);
      });
    });

    it("does not take its own reassignment after a hold for a person giving the task back", async () => {
      const task = await whoamiTask();
      await workerWith({ decision: "hold", reason: "A database on a moving tag." }).run();
      // Back in Autoheal's queue by its own hand, as when a container's update choice changes: nobody said yes.
      controlPlane.services.tasksService.setByAutoheal(task.id, { assignee: { kind: "agent", id: "autoheal" } });

      await workerWith({ decision: "hold", reason: "Still a database." }).run();

      expect((await takeWork()).jobs).toEqual([]);
      expect((await detail(task.id)).comments.at(-1)?.body).toBe("Holding this update for you: Still a database.");
    });

    it("asks again when a person hands over a task whose last assessment said to update, which held nothing", async () => {
      const task = await whoamiTask();
      controlPlane.services.tasksService.addActivity(
        task.id,
        "assessed",
        { kind: "agent", agent: "autoheal" },
        { decision: "update", reason: "A stateless service." },
      );
      await admin.request({
        method: "PATCH",
        url: apiPath(API_ROUTES.task, { taskId: task.id }),
        payload: { assignee: { kind: "agent", id: "autoheal" } },
      });

      await workerWith({ decision: "hold", reason: "A database on a moving tag." }).run();

      expect((await takeWork()).jobs).toEqual([]);
      expect((await detail(task.id)).comments.at(-1)?.body).toBe(
        "Holding this update for you: A database on a moving tag.",
      );
    });

    it("applies each new image of a container that always takes them, without asking Ollama", async () => {
      const chosen = await admin.put(apiPath(API_ROUTES.containerControls, { hostId }), {
        names: ["whoami"],
        update: "always",
      });
      expect(chosen.statusCode).toBe(204);
      const task = await whoamiTask();
      await workerWith({ decision: "hold", reason: "Would have held it." }).run();
      expect((await detail(task.id)).comments.map((comment) => comment.body)).toEqual([
        "Applying it: this container takes each new image, undone at once if it does not come back healthy.",
      ]);
      expect((await takeWork()).jobs).toEqual([expect.objectContaining({ action: "update", containerName: "whoami" })]);
    });

    it("gives Ollama's view on an update a person holds, once, and changes nothing", async () => {
      await report([containerSnapshot({ name: "paperless", update })]);
      await controlPlane.services.detectorService.run();
      const held = (await openTasks()).find((candidate) => candidate.title === "Update paperless on Alder")!;
      expect(held.advice).toBeNull();

      await workerWith({ decision: null, reason: "connection refused" }).adviseUpdates();
      expect((await detail(held.id)).advice).toBeNull();

      await workerWith({ decision: "update", reason: "A document app; the update looks routine." }).adviseUpdates();
      await workerWith({ decision: "hold", reason: "Asked twice." }).adviseUpdates();
      const advised = await detail(held.id);
      expect(advised).toMatchObject({ advice: "update", status: "todo", checkedOut: false });
      expect(advised.assignee).toMatchObject({ kind: "user", name: "admin" });
      expect(advised.comments.map((comment) => comment.body)).toEqual([
        "Ollama calls it safe to apply: A document app; the update looks routine.",
      ]);
      expect((await takeWork()).jobs).toEqual([]);
    });

    it("takes a person's hand-over of an update waiting for Ollama's word at once", async () => {
      const task = await whoamiTask();
      // This control plane has no Ollama to ask: the update waits for its word.
      const worker = controlPlane.services.autohealWorker;
      await worker.run();
      expect((await takeWork()).jobs).toEqual([]);
      const handed = await admin.post(API_ROUTES.agentDispatch, {
        updates: [task.id],
        packages: [],
        incidents: [],
        tags: [],
      });
      expect(handed.statusCode).toBe(200);
      await worker.run();
      const jobs = await vi.waitFor(async () => {
        const taken = (await takeWork()).jobs;
        expect(taken).toHaveLength(1);
        return taken;
      });
      expect(jobs).toEqual([expect.objectContaining({ action: "update", containerName: "whoami" })]);
    });

    describe("a hand-over that said yes to one image", () => {
      const adminId = () =>
        (controlPlane.services.databaseHandle.sqlite.prepare("SELECT id FROM users").get() as { id: string }).id;
      const handOver = (taskId: string, digest: string) =>
        controlPlane.services.dispatchService.dispatch(
          { userId: adminId(), username: "admin", ip: "127.0.0.1", requestId: "r" },
          { updates: [taskId], packages: [], incidents: [], tags: [] },
          new Map([[taskId, digest]]),
        );

      it("sends its update to that image alone", async () => {
        const task = await whoamiTask();
        handOver(task.id, update.remoteDigest);
        await controlPlane.services.autohealWorker.run();

        const jobs = await vi.waitFor(async () => {
          const taken = (await takeWork()).jobs;
          expect(taken).toHaveLength(1);
          return taken;
        });
        expect(jobs[0]).toMatchObject({
          action: "update",
          containerName: "whoami",
          expectedDigest: update.remoteDigest,
        });
      });

      it("sends its update to that image alone beside a person's own update on its way, and ends its task by its own answer", async () => {
        const task = await whoamiTask();
        const own = (await ask("whoami", { action: "update" })).json<JobView>();
        handOver(task.id, update.remoteDigest);
        await controlPlane.services.autohealWorker.run();
        const autoheals = (await updatesOnTheirWay(2)).find(({ id }) => id !== own.id)!;

        const sent = new Map((await takeWork()).jobs.map((job) => [job.id, job]));
        expect(sent.get(own.id)).toMatchObject({ action: "update", allowWithoutCheckpoint: true });
        expect(sent.get(own.id)).not.toHaveProperty("expectedDigest");
        expect(sent.get(own.id)).not.toHaveProperty("undoIfUnhealthy");
        expect(sent.get(autoheals.id)).toMatchObject({
          action: "update",
          undoIfUnhealthy: true,
          expectedDigest: update.remoteDigest,
        });

        // The person's own went first: Autoheal's finds the image there already, and its answer is what ends its task.
        await answer(own.id, { succeeded: true, outcome: "Updated whoami.", output: null });
        expect(await detail(task.id)).toMatchObject({ status: "in_progress", checkedOut: true });
        await answer(autoheals.id, { succeeded: true, outcome: JOB_OUTCOMES.alreadyCurrent("whoami"), output: null });
        expect(await detail(task.id)).toMatchObject({ status: "done", checkedOut: false });
      });

      it("sends a person's own update beside it as an update of its own, once however often it is asked for", async () => {
        const task = await whoamiTask();
        handOver(task.id, update.remoteDigest);
        await controlPlane.services.autohealWorker.run();
        const [autoheals] = await updatesOnTheirWay(1);

        const own = (await ask("whoami", { action: "update" })).json<JobView>();
        expect(own.id).not.toBe(autoheals!.id);
        expect((await ask("whoami", { action: "update" })).json<JobView>().id).toBe(own.id);
        await updatesOnTheirWay(2);
      });

      it("gives it back, asking nothing of the runner, once a newer image is out than the one it said yes to", async () => {
        const task = await whoamiTask();
        handOver(task.id, `sha256:${"b".repeat(64)}`);
        await controlPlane.services.autohealWorker.run();

        await vi.waitFor(async () => {
          const back = await detail(task.id);
          expect(back.assignee).toMatchObject({ kind: "user" });
          expect(back.comments.at(-1)?.body).toBe(AUTOHEAL_TEXT.newerSinceYes("whoami"));
        });
        expect((await takeWork()).jobs).toEqual([]);
      });
    });

    it("waits for Ollama's word when it cannot be asked, then hands the update to a person, never going ahead alone", async () => {
      const task = await whoamiTask();
      // This control plane has no Ollama to ask.
      const worker = controlPlane.services.autohealWorker;
      await worker.run();
      const waiting = await detail(task.id);
      expect(waiting).toMatchObject({ checkedOut: false, assignee: { kind: "agent" } });
      expect(waiting.comments.map((comment) => comment.body)).toEqual([
        expect.stringContaining("this update waits for its word"),
      ]);
      expect((await takeWork()).jobs).toEqual([]);

      // Asked again later, holding nothing: while there is still no word, its page says no more.
      const activityBefore = waiting.activity.length;
      controlPlane.clock.now += AUTOHEAL_ASSESSMENT.askAgainMilliseconds;
      await worker.run();
      expect((await detail(task.id)).activity).toHaveLength(activityBefore);
      expect((await takeWork()).jobs).toEqual([]);

      // The wait began at the first run: it is over now.
      controlPlane.clock.now += AUTOHEAL_ASSESSMENT.handOverMilliseconds - AUTOHEAL_ASSESSMENT.askAgainMilliseconds;
      await worker.run();
      const handedOver = await detail(task.id);
      expect(handedOver.assignee).toMatchObject({ kind: "user", name: "admin" });
      expect(handedOver.comments.at(-1)?.body).toContain("waits for you");
      expect((await takeWork()).jobs).toEqual([]);

      // Given back by the person: their go-ahead, as after a hold.
      await admin.request({
        method: "PATCH",
        url: apiPath(API_ROUTES.task, { taskId: task.id }),
        payload: { assignee: { kind: "agent", id: "autoheal" } },
      });
      await worker.run();
      expect((await takeWork()).jobs.map((job) => job.containerName)).toEqual(["whoami"]);
    });

    it("goes ahead once Ollama answers after a wait, as its answer says", async () => {
      const task = await whoamiTask();
      let assessment: Assessment = { decision: null, reason: "connection refused" };
      const worker = new AutohealWorker({
        tasks: controlPlane.services.tasksService,
        jobs: controlPlane.services.jobsService,
        inventory: controlPlane.services.inventoryService,
        assessor: { assess: async () => assessment },
        notifier: controlPlane.services.notifier,
        clock: () => controlPlane.clock.now,
      });
      await worker.run();
      expect((await takeWork()).jobs).toEqual([]);

      assessment = { decision: "update", reason: "A web demo with no data." };
      await worker.run();
      expect((await takeWork()).jobs).toEqual([]);
      controlPlane.clock.now += AUTOHEAL_ASSESSMENT.askAgainMilliseconds;
      await worker.run();
      expect((await takeWork()).jobs.map((job) => job.containerName)).toEqual(["whoami"]);
      expect((await detail(task.id)).comments.at(-1)?.body).toBe("Going ahead: A web demo with no data.");
    });
  });

  describe("Autoheal freeing a full disk", () => {
    const worker = () => controlPlane.services.autohealWorker;
    const unused = {
      id: `sha256:${"a".repeat(64)}`,
      tags: [],
      repository: "ghcr.io/paperless-ngx/paperless-ngx",
      sizeBytes: 22 * BYTES_PER_GIBIBYTE,
      createdAt: 1,
      keptByUpdate: false,
    };
    // `/`, where Docker keeps its images, this full; its runner reports half a minute later than last time.
    const reportRoot = async (percent: number) => {
      controlPlane.clock.now += HEARTBEAT_INTERVAL_MILLISECONDS;
      const root = {
        path: "/",
        totalBytes: 100 * BYTES_PER_GIBIBYTE,
        usedBytes: percent * BYTES_PER_GIBIBYTE,
        availableBytes: (100 - percent) * BYTES_PER_GIBIBYTE,
      };
      await report([], { host: hostHealth({ disks: [root], imageStore: "/var/lib/docker" }), unusedImages: [unused] });
    };
    const diskTask = async (imageCleanup: string) => {
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup });
      await reportRoot(93);
      await controlPlane.services.detectorService.run();
      return (await openTasks()).find((candidate) => candidate.resource?.kind === "disk")!;
    };
    const cleanedUp = async () => {
      const [job, ...others] = (await takeWork()).jobs;
      expect(others).toEqual([]);
      expect(job).toMatchObject({ action: "prune_images", containerName: "", requestedBy: "Autoheal" });
      return job!;
    };

    it("removes the unused images at once, and closes the task once the host reports the space back", async () => {
      const task = await diskTask("weekly");
      expect(task.assignee).toMatchObject({ kind: "agent", id: "autoheal" });
      await worker().run();
      await worker().run();
      const job = await cleanedUp();
      expect(await detail(task.id)).toMatchObject({ status: "in_progress", checkedOut: true });
      await answer(job.id, { succeeded: true, outcome: "Removed 1 image (23.6 GB).", output: null });

      // Its report from before the clean-up says nothing of what it left.
      await worker().run();
      expect(await detail(task.id)).toMatchObject({ status: "in_progress", checkedOut: false });
      await reportRoot(71);
      await controlPlane.services.detectorService.run();
      await worker().run();
      const closed = await detail(task.id);
      expect(closed.status).toBe("done");
      expect(closed.comments.map((comment) => comment.body)).toEqual(["Removed the unused images: / is now 71% full."]);

      // Full again the same day: the task comes back, and Autoheal cleans up again.
      await reportRoot(95);
      await controlPlane.services.detectorService.run();
      expect(await detail(task.id)).toMatchObject({ status: "todo", assignee: { kind: "agent", id: "autoheal" } });
      await worker().run();
      await cleanedUp();
    });

    it("gives the task to a person when what fills the disk is not images", async () => {
      const task = await diskTask("weekly");
      await worker().run();
      await answer((await cleanedUp()).id, { succeeded: true, outcome: "No image was unused.", output: null });
      await reportRoot(93);
      await controlPlane.services.detectorService.run();
      await worker().run();
      const returned = await detail(task.id);
      expect(returned).toMatchObject({ status: "todo", checkedOut: false });
      expect(returned.assignee).toMatchObject({ kind: "user", name: "admin" });
      expect(returned.comments.at(-1)?.body).toBe(
        "Ran the image clean-up, but / is still 93% full: what fills it is not unused images. Giving this back.",
      );
      await worker().run();
      expect((await takeWork()).jobs).toEqual([]);
    });

    const handOver = async (taskId: string) => {
      const handed = await admin.request({
        method: "PATCH",
        url: apiPath(API_ROUTES.task, { taskId }),
        payload: { assignee: { kind: "agent", id: "autoheal" } },
      });
      expect(handed.statusCode, handed.body).toBe(200);
    };

    it("takes a disk task a person hands over, and gives back a clean-up that failed", async () => {
      const task = await diskTask("off");
      expect(task.assignee).toMatchObject({ kind: "user", name: "admin" });
      await handOver(task.id);
      await worker().run();
      await answer((await cleanedUp()).id, { succeeded: false, outcome: "Docker refused.", output: null });
      expect((await detail(task.id)).assignee).toMatchObject({ kind: "user", name: "admin" });
    });

    it("gives back, saying why, a disk task that removing images cannot free", async () => {
      const nas = {
        path: "/mnt/storage/disk1",
        totalBytes: 100 * BYTES_PER_GIBIBYTE,
        usedBytes: 99 * BYTES_PER_GIBIBYTE,
        availableBytes: 1 * BYTES_PER_GIBIBYTE,
      };
      // A runner from before it said where Docker keeps its images.
      await report([], { host: hostHealth({ disks: [nas] }), unusedImages: [unused] });
      await controlPlane.services.detectorService.run();
      const task = (await openTasks()).find((candidate) => candidate.resource?.id === nas.path)!;
      await handOver(task.id);
      await worker().run();
      expect((await detail(task.id)).comments.at(-1)?.body).toBe(
        "The runner on Alder does not say yet where Docker keeps its images: update it first. Giving this back.",
      );

      await report([], { host: hostHealth({ disks: [nas], imageStore: "/var/lib/docker" }), unusedImages: [unused] });
      await handOver(task.id);
      await worker().run();
      const returned = await detail(task.id);
      expect(returned).toMatchObject({ status: "todo", checkedOut: false, assignee: { kind: "user", name: "admin" } });
      expect(returned.comments.at(-1)?.body).toBe(
        "Docker keeps its images on another disk, so removing the unused ones would not free /mnt/storage/disk1. Giving this back.",
      );
      expect((await takeWork()).jobs).toEqual([]);
    });
  });
});
