import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runnerTokenOf,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { heartbeatWith, hostHealth } from "../../../test/support/inventory.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import {
  API_ROUTES,
  apiPath,
  type AssignableView,
  type BoardCardView,
  type BoardColumnPageView,
  type BoardView,
  type EnrolledHostView,
  type TaskDetailView,
} from "../../shared/api.js";
import {
  AGENT_AUTOHEAL,
  BOARD_COLUMN_LIMIT,
  INCIDENT_LIST_LIMIT,
  BOARD_DONE_WINDOW_MILLISECONDS,
  HOST_HEALTH_STALE_AFTER_MILLISECONDS,
  HOST_SILENT_AFTER_MILLISECONDS,
  TASK_LIMITS,
  TASK_SNOOZE,
  TASK_SNOOZE_MILLISECONDS,
  type IncidentStatus,
} from "../../shared/constants.js";
import {
  RUNNER_ROUTES,
  type HostHealth,
  type IncidentSubmission,
  type PackageFacts,
  type WorkResponse,
} from "../../shared/protocol.js";
import { hosts, incidents } from "../database/schema.js";

const submission = (containerName: string): IncidentSubmission => ({
  detectedAt: Date.UTC(2026, 9, 20, 11, 59),
  report: {
    containerName,
    image: `${containerName}:1`,
    trigger: "die",
    stateSummary: "status=exited",
    healthOutputs: [],
    knownContainers: [containerName],
    protectedContainers: [],
    logs: "error",
  },
});

const nameOf = (card: BoardCardView) => (card.kind === "incident" ? card.incident.containerName : card.task.title);

describe("the board", () => {
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let adminId: string;

  beforeEach(async () => {
    controlPlane = await startTestControlPlane();
    admin = (await fullySignedInAdmin(controlPlane)).client;
    adminId = (await admin.get(API_ROUTES.assignees)).json<AssignableView>().users[0]!.id;
    await admin.post(API_ROUTES.hosts, { label: "Alder" });
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  const host = () => controlPlane.services.databaseHandle.database.select().from(hosts).get()!;
  const incident = (containerName: string, status: IncidentStatus) =>
    controlPlane.services.incidentsService.create(host(), submission(containerName), status);
  const task = async (payload: object) => (await admin.post(API_ROUTES.tasks, payload)).json<{ id: string }>();
  const board = async (client = admin) => (await client.get(API_ROUTES.board)).json<BoardView>();
  const columns = async (client = admin) => {
    const view = await board(client);
    return {
      needsYou: view.needsYou.map(nameOf),
      autoheal: view.autoheal.map(nameOf),
      noticed: view.noticed.map(nameOf),
      done: view.done.map(nameOf),
    };
  };

  it("puts a medium anomaly review with its human owner while leaving ordinary medium observations noticed", async () => {
    const review = await task({
      title: "Review an unusual CPU trend",
      priority: "medium",
      labels: ["anomaly"],
      assignee: { kind: "user", id: adminId },
    });
    expect(review.id).toBeTruthy();
    await task({ title: "Ordinary medium observation", priority: "medium", assignee: { kind: "user", id: adminId } });
    expect(await columns()).toMatchObject({
      needsYou: ["Review an unusual CPU trend"],
      noticed: ["Ordinary medium observation"],
      autoheal: [],
    });
  });

  it("counts every card a column holds, and gives the rest a page at a time, past the 500 a task list reads", async () => {
    const sqlite = controlPlane.services.databaseHandle.sqlite;
    const insert = sqlite.prepare(
      "INSERT INTO tasks (id, number, title, status, priority, source, created_at, updated_at, last_seen_at) VALUES (?, ?, ?, 'todo', 'low', 'manual', ?, ?, ?)",
    );
    const opened = TASK_LIMITS.listItems + 1;
    for (let number = 1; number <= opened; number += 1) {
      const at = controlPlane.clock.now - number;
      insert.run(
        `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
        10_000 + number,
        `Look ${number}`,
        at,
        at,
        at,
      );
    }
    const view = await board();
    expect(view.noticed).toHaveLength(BOARD_COLUMN_LIMIT);
    expect(view.totals).toMatchObject({ noticed: opened, needsYou: 0 });

    const seen = new Set(view.noticed.map(nameOf));
    for (let offset = BOARD_COLUMN_LIMIT; offset < opened; offset += BOARD_COLUMN_LIMIT) {
      const page = (
        await admin.get(`${apiPath(API_ROUTES.boardColumn, { column: "noticed" })}?offset=${offset}`)
      ).json<BoardColumnPageView>();
      expect(page.total).toBe(opened);
      for (const card of page.cards) seen.add(nameOf(card));
    }
    expect(seen.size).toBe(opened);
    expect((await admin.get(`${apiPath(API_ROUTES.boardColumn, { column: "sideways" })}?offset=0`)).statusCode).toBe(
      400,
    );
    expect((await admin.get(`${apiPath(API_ROUTES.boardColumn, { column: "noticed" })}?offset=-1`)).statusCode).toBe(
      400,
    );
  });

  // FIX-164: a column's total is of everything in it, past what a page of incidents or tasks reads.
  describe("with more waiting, and more just finished, than one list reads", () => {
    const pagesOf = async (column: string, total: number) => {
      const seen: string[] = [];
      for (let offset = 0; offset < total; offset += BOARD_COLUMN_LIMIT) {
        const page = (
          await admin.get(`${apiPath(API_ROUTES.boardColumn, { column })}?offset=${offset}`)
        ).json<BoardColumnPageView>();
        expect(page.total).toBe(total);
        seen.push(...page.cards.map(nameOf));
      }
      return seen;
    };

    it("counts and pages every escalation that waits, one past the hundred an incident list reads", async () => {
      const waiting = INCIDENT_LIST_LIMIT + 1;
      for (let number = 1; number <= waiting; number += 1) incident(`app-${number}`, "awaiting_approval");

      expect((await board()).totals?.needsYou).toBe(waiting);
      const seen = await pagesOf("needsYou", waiting);
      expect(new Set(seen).size).toBe(waiting);
      expect(seen).toHaveLength(waiting);
    });

    it("counts and pages every task closed in the last day, one past the five hundred a task list reads, and none older", async () => {
      const sqlite = controlPlane.services.databaseHandle.sqlite;
      const insert = sqlite.prepare(
        "INSERT INTO tasks (id, number, title, status, priority, source, created_at, updated_at, last_seen_at, closed_at) VALUES (?, ?, ?, 'done', 'low', 'manual', ?, ?, ?, ?)",
      );
      const closed = TASK_LIMITS.listItems + 1;
      // All closed in the same moment, so only their own ids keep them in one order from page to page.
      const at = controlPlane.clock.now - 60_000;
      for (let number = 1; number <= closed; number += 1) {
        insert.run(
          `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
          10_000 + number,
          `Done ${number}`,
          at,
          at,
          at,
          at,
        );
      }
      const longAgo = controlPlane.clock.now - 3 * 24 * 60 * 60_000;
      insert.run("00000000-0000-4000-8000-999999999999", 99_999, "Done long ago", longAgo, longAgo, longAgo, longAgo);

      expect((await board()).totals?.done).toBe(closed);
      const seen = await pagesOf("done", closed);
      expect(new Set(seen).size).toBe(closed);
      expect(seen).not.toContain("Done long ago");
    });

    it("shows a waiting escalation once, not again as the task that links it, among the hundred and one", async () => {
      const waiting = INCIDENT_LIST_LIMIT + 1;
      const made = Array.from({ length: waiting }, (_, index) => incident(`app-${index + 1}`, "awaiting_approval"));
      // The oldest of them, which a list of a hundred would not have read, has a task of its own.
      const sqlite = controlPlane.services.databaseHandle.sqlite;
      sqlite
        .prepare(
          "INSERT INTO tasks (id, number, title, status, priority, source, incident_id, created_at, updated_at, last_seen_at) VALUES ('00000000-0000-4000-8000-000000000777', 777, 'Linked to the oldest', 'todo', 'urgent', 'manual', ?, 1, 1, 1)",
        )
        .run(made[0]!.id);

      const view = await board();

      expect(view.totals?.needsYou).toBe(waiting);
      expect(await pagesOf("needsYou", waiting)).not.toContain("Linked to the oldest");
    });
  });

  it("puts each problem in the column of who has it now", async () => {
    incident("tika", "awaiting_approval");
    incident("immich-ml", "deciding");
    await task({
      title: "The runner on HP stopped reporting",
      priority: "high",
      assignee: { kind: "user", id: adminId },
    });
    await task({ title: "Kitchen Temp battery at 9%", priority: "medium", assignee: { kind: "user", id: adminId } });
    await task({
      title: "Update newt on Rowan",
      priority: "low",
      labels: ["update"],
      assignee: { kind: "user", id: adminId },
    });
    controlPlane.services.tasksService.openOrJoin({
      key: "update/whoami",
      title: "Update whoami on Alder",
      description: "",
      priority: "low",
      labels: ["update"],
      hostId: host().id,
      resource: { kind: "container", id: "whoami", label: "whoami" },
      assignee: { kind: "agent", id: AGENT_AUTOHEAL },
      source: "detector",
    });
    controlPlane.services.tasksService.openOrJoin({
      key: `os-updates/${host().id}`,
      title: "OS updates on Alder: 3",
      description: "",
      priority: "low",
      labels: ["packages"],
      hostId: host().id,
      resource: { kind: "host", id: host().id, label: "Alder" },
      assignee: { kind: "user", id: adminId },
      source: "detector",
    });

    expect(await columns()).toEqual({
      needsYou: ["tika", "The runner on HP stopped reporting", "Update newt on Rowan", "OS updates on Alder: 3"],
      autoheal: ["immich-ml", "Update whoami on Alder"],
      noticed: ["Kitchen Temp battery at 9%"],
      done: [],
    });
  });

  it("shows an incident's own task once: as the incident while it is on, as the task after", async () => {
    const tika = incident("tika", "awaiting_approval");
    expect((await columns()).noticed).toEqual([]);
    controlPlane.services.incidentsService.update(tika.id, { status: "resolved" });
    const view = await columns();
    expect(view.done).toEqual(["tika"]);
    expect(view.noticed).toEqual(["tika stopped on Alder"]);
  });

  it("shows a container that kept failing once: no card for its repeats, nor for the task they joined", async () => {
    const first = incident("tika", "awaiting_approval");
    controlPlane.clock.now += 1_000;
    const again = incident("tika", "awaiting_approval");
    expect(controlPlane.services.incidentsService.foldRepeat(again.id)?.status).toBe("cancelled");
    expect(await columns()).toEqual({ needsYou: ["tika"], autoheal: [], noticed: [], done: [] });
    expect((await board()).needsYou).toMatchObject([{ incident: { id: first.id } }]);
  });

  it("keeps what was settled for a day, newest first", async () => {
    const old = incident("vaultwarden", "resolved");
    const dayAndAMomentAgo = controlPlane.clock.now - BOARD_DONE_WINDOW_MILLISECONDS - 1;
    const database = controlPlane.services.databaseHandle.database;
    database.update(incidents).set({ updatedAt: dayAndAMomentAgo }).where(eq(incidents.id, old.id)).run();
    incident("paperless", "resolved");
    const cables = await task({ title: "Tidy the cables", priority: "low" });
    controlPlane.clock.now += 1_000;
    await admin.request({
      method: "PATCH",
      url: apiPath(API_ROUTES.task, { taskId: cables.id }),
      payload: { status: "done" },
    });
    expect((await columns()).done).toEqual(["Tidy the cables", "paperless"]);
  });

  describe("a reminder to reboot", () => {
    const FIRST_BOOT = "0b6c1d2e-5f00-4c4b-9a6e-2d8e7f3a1b90";
    const NEXT_BOOT = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
    const REMINDER = "Linden needs a reboot";
    const PACKAGES: PackageFacts = {
      setting: "check",
      unsupported: null,
      unattendedUpgrades: false,
      rebootPackages: [],
      kernelWaiting: null,
      timeZone: "UTC",
      recentChanges: [],
    };
    let token: string;
    let hostId: string;

    beforeEach(async () => {
      const enrolled = (await admin.post(API_ROUTES.hosts, { label: "Linden" })).json<EnrolledHostView>();
      token = runnerTokenOf(enrolled);
      hostId = enrolled.host.id;
      await says({ bootId: FIRST_BOOT, rebootRequired: true });
      await controlPlane.services.detectorService.run();
    });

    const runner = (method: "GET" | "POST", url: string, payload?: object) =>
      controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
    const beat = async (host: HostHealth | null) =>
      expect((await runner("POST", RUNNER_ROUTES.heartbeat, heartbeatWith({ containers: [], host }))).statusCode).toBe(
        200,
      );
    const says = (health: Partial<HostHealth>) => beat(hostHealth({ packages: PACKAGES, ...health }));
    const back = { bootId: NEXT_BOOT, uptimeSeconds: 20 };
    const awaiting = async () => {
      const { needsYou, noticed } = await board();
      return [...needsYou, ...noticed].flatMap((card) =>
        card.kind === "task" && card.task.awaitingHost === true ? [card.task.title] : [],
      );
    };

    it("needs its person while its host says so, and waits for the host from the moment it goes down", async () => {
      expect(await columns()).toMatchObject({ needsYou: [REMINDER], noticed: [] });
      expect(await awaiting()).toEqual([]);

      await admin.post(apiPath(API_ROUTES.hostActions, { hostId }), { action: "reboot" });
      const [job] = (await runner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().jobs;
      const answer = { succeeded: true, outcome: "Rebooting the host now.", output: null };
      await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: job!.id }), answer);
      // Its runner has answered, the host is still up, and its marker is still there.
      controlPlane.clock.now += 5_000;
      await says({ bootId: FIRST_BOOT, rebootRequired: true });
      expect(await columns()).toMatchObject({ needsYou: [], noticed: [REMINDER] });
      expect(await awaiting()).toEqual([REMINDER]);

      controlPlane.clock.now += HOST_SILENT_AFTER_MILLISECONDS + 1;
      expect(await columns()).toMatchObject({ needsYou: [], noticed: [REMINDER] });

      // Back and clean: nothing is asked of anyone, before the detectors close it as after.
      await says(back);
      expect(await columns()).toMatchObject({ needsYou: [], noticed: [REMINDER], done: [] });
      await controlPlane.services.detectorService.run();
      expect(await columns()).toMatchObject({ needsYou: [], noticed: [], done: [REMINDER] });

      controlPlane.clock.now += 60_000;
      await says({ ...back, rebootRequired: true });
      await controlPlane.services.detectorService.run();
      expect(await columns()).toMatchObject({ needsYou: [REMINDER], noticed: [] });
    });

    it("waits for the host while its last reading is old, whoever has it and however much it presses", async () => {
      const [card] = (await board()).needsYou;
      const taskId = card!.kind === "task" ? card!.task.id : "";
      const url = apiPath(API_ROUTES.task, { taskId });
      await admin.request({ method: "PATCH", url, payload: { status: "in_progress", priority: "urgent" } });
      expect((await columns()).needsYou).toEqual([REMINDER]);

      controlPlane.clock.now += HOST_HEALTH_STALE_AFTER_MILLISECONDS + 1;
      await beat(null);

      expect(await columns()).toMatchObject({ needsYou: [], noticed: [REMINDER] });
      expect(await awaiting()).toEqual([REMINDER]);
    });
  });

  it("puts off a task its person snoozes for a day: noticed until then, then theirs again", async () => {
    const dayLater = TASK_SNOOZE_MILLISECONDS[TASK_SNOOZE.day];
    const { id } = await task({
      title: "/mnt/storage/disk1 is 99% full",
      priority: "high",
      assignee: { kind: "user", id: adminId },
    });
    expect((await columns()).needsYou).toEqual(["/mnt/storage/disk1 is 99% full"]);

    const snoozed = await admin.request({
      method: "PATCH",
      url: apiPath(API_ROUTES.task, { taskId: id }),
      payload: { snoozed: TASK_SNOOZE.day },
    });
    expect(snoozed.json<TaskDetailView>().snoozedUntil).toBe(controlPlane.clock.now + dayLater);
    expect(await columns()).toMatchObject({ needsYou: [], noticed: ["/mnt/storage/disk1 is 99% full"] });

    // A day later the admin's session has long expired: read what the page would show directly.
    controlPlane.clock.now += dayLater + 1;
    expect(controlPlane.services.boardService.board(adminId).needsYou.map(nameOf)).toEqual([
      "/mnt/storage/disk1 is 99% full",
    ]);
    const view = controlPlane.services.tasksService.detail(id);
    expect(view.snoozedUntil).toBeNull();
    expect(view.activity.map((entry) => entry.kind)).toContain("snoozed");
  });

  it("snoozes a task for months and refuses a length not on offer", async () => {
    const { id } = await task({ title: "/mnt/storage/disk2 is 96% full", priority: "high" });
    const url = apiPath(API_ROUTES.task, { taskId: id });
    const months = await admin.request({ method: "PATCH", url, payload: { snoozed: TASK_SNOOZE.sixMonths } });
    expect(months.json<TaskDetailView>().snoozedUntil).toBe(
      controlPlane.clock.now + TASK_SNOOZE_MILLISECONDS[TASK_SNOOZE.sixMonths],
    );
    const refused = await admin.request({ method: "PATCH", url, payload: { snoozed: "forever" } });
    expect(refused.statusCode).toBe(400);

    controlPlane.clock.now += TASK_SNOOZE_MILLISECONDS[TASK_SNOOZE.threeMonths];
    expect(controlPlane.services.tasksService.detail(id).snoozedUntil).not.toBeNull();
  });
});
