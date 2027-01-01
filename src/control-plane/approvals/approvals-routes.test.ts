import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeOllama } from "../../../test/fakes/fake-ollama.js";
import {
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
  runnerTokenOf,
} from "../../../test/support/control-plane.js";
import { containerSnapshot, heartbeatWith } from "../../../test/support/inventory.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { API_ROUTES, apiPath, type EnrolledHostView, type IncidentDetailView } from "../../shared/api.js";
import { APPROVAL_EXPIRY_MILLISECONDS } from "../../shared/constants.js";
import {
  RUNNER_ROUTES,
  type DecisionResponse,
  type IncidentSubmission,
  type WorkResponse,
} from "../../shared/protocol.js";
import { eq } from "drizzle-orm";
import { JOB_ACTION, JOB_HOST_REVOKED, JOB_STATUS, TRACE } from "../../shared/constants.js";
import { auditEvents, hosts, users } from "../database/schema.js";

const submission: IncidentSubmission = {
  detectedAt: Date.UTC(2026, 9, 20, 11, 59),
  report: {
    containerName: "paperless",
    image: "paperless:2",
    trigger: "die",
    stateSummary: "status=exited",
    healthOutputs: [],
    knownContainers: ["paperless", "tika", "npm"],
    protectedContainers: ["npm"],
    logs: "error",
  },
};

describe("approvals", () => {
  let ollama: FakeOllama;
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let tokens: Record<string, string>;
  let incidentId: string;

  beforeEach(async () => {
    ollama = await FakeOllama.start();
    ollama.handler = () => ({ status: 500, body: {} });
    controlPlane = await startTestControlPlane({ ollamaUrl: ollama.url() });
    admin = (await fullySignedInAdmin(controlPlane)).client;
    tokens = {};
    for (const label of ["HP", "Alder"]) {
      tokens[label] = runnerTokenOf((await admin.post(API_ROUTES.hosts, { label })).json<EnrolledHostView>());
    }
    incidentId = (await runner("HP", "POST", RUNNER_ROUTES.incidents, submission)).json<DecisionResponse>().incidentId;
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
    await ollama.close();
  });

  const runner = (host: string, method: "GET" | "POST", url: string, payload?: object) =>
    controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${tokens[host]}` } });
  const approve = (client: TestClient, payload: object) =>
    client.post(apiPath(API_ROUTES.incidentApproval, { incidentId }), payload);
  const work = async (host = "HP") => (await runner(host, "GET", RUNNER_ROUTES.work)).json<WorkResponse>().items;
  const incident = async () =>
    (await admin.get(apiPath(API_ROUTES.incident, { incidentId }))).json<IncidentDetailView>();

  it("starts from an escalation waiting for a person", async () => {
    expect((await incident()).status).toBe("awaiting_approval");
  });

  it.each([
    ["a protected container", "npm"],
    ["a container that is not on the host", "cedar1"],
    ["no container at all", undefined],
  ])("refuses a dependency restart of %s", async (_case, target) => {
    const response = await approve(admin, { choice: "restart_dependency", target });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error: "invalid_target" });
  });

  it("hands an approved action to its host exactly once, then records the result", async () => {
    const approval = await approve(admin, { choice: "restart_dependency", target: "tika", note: "tika was down" });
    expect(approval.json()).toMatchObject({ choice: "restart_dependency", target: "tika", decidedBy: "admin" });
    expect((await incident()).status).toBe("approved");
    expect(await work("Alder")).toEqual([]);

    const [item] = await work();
    expect(item).toMatchObject({
      containerName: "paperless",
      action: "restart_dependency",
      target: "tika",
      approvedBy: "admin",
    });
    expect(await work()).toEqual([]);

    const otherHost = await runner("Alder", "POST", apiPath(RUNNER_ROUTES.workResult, { workItemId: item!.id }), {
      outcome: "x",
      verdict: "restarted",
      executed: true,
    });
    expect(otherHost.statusCode).toBe(404);
    const result = { outcome: "Restarted tika.", verdict: "restarted", executed: true };
    expect(
      (await runner("HP", "POST", apiPath(RUNNER_ROUTES.workResult, { workItemId: item!.id }), result)).statusCode,
    ).toBe(204);

    const settled = await incident();
    expect(settled).toMatchObject({ status: "resolved", verdict: "restarted", outcome: "Restarted tika." });
    expect(settled.approvals).toHaveLength(1);
    expect(settled.trace.map((event) => event.kind).slice(-3)).toEqual([
      "approval_decided",
      "work_delivered",
      "work_completed",
    ]);
    const actions = controlPlane.services.databaseHandle.database
      .select()
      .from(auditEvents)
      .all()
      .map((event) => event.action);
    expect(actions).toContain("incident.approval_decided");
  });

  it("has no extra effect when approved twice", async () => {
    await approve(admin, { choice: "restart" });
    const again = await approve(admin, { choice: "restart" });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: "not_awaiting_approval" });
    expect(await work()).toHaveLength(1);
  });

  it("refuses to approve anything for a revoked host", async () => {
    const [host] = (await admin.get(API_ROUTES.hosts))
      .json<{ id: string; label: string }[]>()
      .filter((candidate) => candidate.label === "HP");
    await admin.post(apiPath(API_ROUTES.hostRevoke, { hostId: host!.id }));
    const response = await approve(admin, { choice: "restart" });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error: "host_revoked" });
  });

  // FIX-251: what waits for a host ends when it is revoked, and none of it is handed over should it come back.
  it("ends a revoked host's approved work and queued actions, hands them back, and gives none on its return", async () => {
    const database = controlPlane.services.databaseHandle.database;
    const hp = database.select().from(hosts).where(eq(hosts.label, "HP")).get()!;
    const owner = database.select().from(users).get()!;
    const actor = {
      kind: "user",
      actor: { userId: owner.id, username: owner.username, ip: "127.0.0.1", requestId: "test" },
    } as const;
    const containers = ["paperless", "tika"].map((name) => containerSnapshot({ name }));
    expect(
      (await runner("HP", "POST", RUNNER_ROUTES.heartbeat, heartbeatWith({ containers, dryRun: false }))).statusCode,
    ).toBe(200);
    const answered = controlPlane.services.jobsService.request(actor, hp.id, "tika", JOB_ACTION.restart, null);
    const handed = controlPlane.services.jobsService.take(hp);
    expect(handed.map(({ id }) => id)).toEqual([answered.id]);
    controlPlane.services.jobsService.complete(hp, answered.id, {
      succeeded: true,
      outcome: "Restarted.",
      output: null,
    });
    const queued = controlPlane.services.jobsService.request(actor, hp.id, "paperless", JOB_ACTION.restart, null);
    await approve(admin, { choice: "restart" });

    await admin.post(apiPath(API_ROUTES.hostRevoke, { hostId: hp.id }));

    const settled = await incident();
    expect(settled.status).toBe("awaiting_approval");
    expect(settled.trace.map((event) => event.kind)).toContain(TRACE.hostRevoked);
    expect(controlPlane.services.jobsService.view(queued.id)).toMatchObject({
      status: JOB_STATUS.expired,
      outcome: JOB_HOST_REVOKED,
    });
    expect(controlPlane.services.jobsService.view(answered.id).status).toBe(JOB_STATUS.succeeded);
    // As if let back in with its token, within both lifetimes: nothing of before is handed over.
    database.update(hosts).set({ status: "active", revokedAt: null }).where(eq(hosts.id, hp.id)).run();
    expect(await work()).toEqual([]);
    expect(controlPlane.services.jobsService.take({ ...hp, status: "active", revokedAt: null })).toEqual([]);
  });

  it("never moves an incident backwards when the runner's own outcome report arrives late", async () => {
    await approve(admin, { choice: "restart" });
    const late = await runner("HP", "POST", apiPath(RUNNER_ROUTES.incidentOutcome, { incidentId }), {
      outcome: "Needs you, nothing was changed.",
      verdict: "needs you",
      executed: false,
    });
    expect(late.statusCode).toBe(204);
    const current = await incident();
    expect(current.status).toBe("approved");
    expect(current.trace.map((event) => event.kind)).toContain("outcome_reported");
    expect(await work()).toHaveLength(1);
  });

  it("closes the incident on dismiss without giving the host anything", async () => {
    await approve(admin, { choice: "dismiss", note: "known issue" });
    expect((await incident()).status).toBe("dismissed");
    expect(await work()).toEqual([]);
  });

  describe("a result that arrives after its approval expired", () => {
    const RESTARTED = { outcome: "Restarted paperless.", verdict: "restarted", executed: true };
    const ESCALATED = { outcome: "Needs you, nothing was changed.", verdict: "needs you", executed: false };
    const settledFields = ({ status, verdict, outcome }: IncidentDetailView) => ({ status, verdict, outcome });
    // Approved, taken by its host, then expired as the host never answered in time.
    const deliveredThenExpired = async () => {
      await approve(admin, { choice: "restart" });
      const [item] = await work();
      controlPlane.clock.now += APPROVAL_EXPIRY_MILLISECONDS;
      expect(await work()).toEqual([]);
      expect((await incident()).status).toBe("awaiting_approval");
      return item!.id;
    };
    const lateResult = async (workItemId: string, result: object) =>
      expect((await runner("HP", "POST", apiPath(RUNNER_ROUTES.workResult, { workItemId }), result)).statusCode).toBe(
        204,
      );

    it.each([
      ["a success", RESTARTED],
      ["an escalation", ESCALATED],
    ])("leaves a dismissal made since as it is on %s, and keeps the result in the trace", async (_case, result) => {
      const workItemId = await deliveredThenExpired();
      expect((await approve(admin, { choice: "dismiss", note: "known issue" })).statusCode).toBe(200);
      const dismissed = settledFields(await incident());

      await lateResult(workItemId, result);

      const current = await incident();
      expect(settledFields(current)).toEqual(dismissed);
      const kinds = current.trace.map((event) => event.kind);
      expect(kinds).toContain("work_completed");
      // A host that acted without asking first is said to have, where what a person decided since stands.
      expect(kinds.includes("work_ran_unconfirmed")).toBe(result.executed);
    });

    it("leaves a newer approval to go ahead", async () => {
      const workItemId = await deliveredThenExpired();
      expect((await approve(admin, { choice: "restart" })).statusCode).toBe(200);

      await lateResult(workItemId, ESCALATED);

      expect((await incident()).status).toBe("approved");
      expect(await work()).toHaveLength(1);
    });

    it("leaves the incident to the newer approval's own result once that one expired too", async () => {
      const older = await deliveredThenExpired();
      const newer = await deliveredThenExpired();

      await lateResult(older, RESTARTED);
      expect((await incident()).status).toBe("awaiting_approval");

      await lateResult(newer, RESTARTED);
      expect((await incident()).status).toBe("resolved");
    });

    it("leaves an incident settled since as it is", async () => {
      const workItemId = await deliveredThenExpired();
      controlPlane.services.incidentsService.settleUnneeded(incidentId, "paperless is running again.");
      const settled = settledFields(await incident());

      await lateResult(workItemId, ESCALATED);

      expect(settledFields(await incident())).toEqual(settled);
    });

    it("decides the incident when nothing came after it", async () => {
      const workItemId = await deliveredThenExpired();

      await lateResult(workItemId, RESTARTED);

      expect(await incident()).toMatchObject({
        status: "resolved",
        verdict: "restarted",
        outcome: "Restarted paperless.",
      });
    });
  });

  // FIX-120: the host asks, as the last thing before it acts, and a yes is kept as the action having started.
  describe("asked by its host just before it acts", () => {
    const start = async (workItemId: string, host = "HP") =>
      (await runner(host, "POST", apiPath(RUNNER_ROUTES.workStart, { workItemId }))).json<{ start: boolean }>().start;
    const RESTARTED = { outcome: "Restarted paperless.", verdict: "restarted", executed: true };
    const collected = async () => {
      await approve(admin, { choice: "restart" });
      return (await work())[0]!.id;
    };

    it("says yes while the approval stands, and from then on it neither expires nor can be decided again", async () => {
      const workItemId = await collected();
      controlPlane.clock.now += APPROVAL_EXPIRY_MILLISECONDS - 1;

      expect(await start(workItemId)).toBe(true);
      controlPlane.clock.now += 25;
      expect(await work()).toEqual([]);

      expect((await incident()).status).toBe("approved");
      expect((await approve(admin, { choice: "dismiss" })).statusCode).toBe(409);
      // Asked again, as after a lost answer: the same yes.
      expect(await start(workItemId)).toBe(true);

      const reported = await runner("HP", "POST", apiPath(RUNNER_ROUTES.workResult, { workItemId }), RESTARTED);
      expect(reported.statusCode).toBe(204);
      const settled = await incident();
      expect(settled).toMatchObject({ status: "resolved", verdict: "restarted" });
      expect(settled.trace.map((event) => event.kind).filter((kind) => kind.startsWith("work_"))).toEqual([
        "work_delivered",
        "work_started",
        "work_completed",
      ]);
    });

    it("says no once the approval expired, and no after a dismissal, which then stands", async () => {
      const workItemId = await collected();
      controlPlane.clock.now += APPROVAL_EXPIRY_MILLISECONDS;

      expect(await start(workItemId)).toBe(false);
      expect((await incident()).status).toBe("awaiting_approval");
      expect((await approve(admin, { choice: "dismiss", note: "known issue" })).statusCode).toBe(200);
      expect(await start(workItemId)).toBe(false);

      // What its host then reports: nothing done.
      const skipped = { outcome: "Nothing was done to paperless.", verdict: "no longer needed", executed: false };
      await runner("HP", "POST", apiPath(RUNNER_ROUTES.workResult, { workItemId }), skipped);
      const after = await incident();
      expect(after.status).toBe("dismissed");
      expect(after.trace.map((event) => event.kind)).not.toContain("work_ran_unconfirmed");
    });

    it("says no to a host the action is not for, and of an action that is not there", async () => {
      const workItemId = await collected();

      expect(await start(workItemId, "Alder")).toBe(false);
      expect(await start("00000000-0000-4000-8000-000000000000")).toBe(false);
      expect(await start(workItemId)).toBe(true);
    });
  });

  it("drops an approval the host did not collect in time and lets a person decide again", async () => {
    await approve(admin, { choice: "restart" });
    controlPlane.clock.now += APPROVAL_EXPIRY_MILLISECONDS;
    expect(await work()).toEqual([]);
    const expired = await incident();
    expect(expired.status).toBe("awaiting_approval");
    expect(expired.trace.map((event) => event.kind)).toContain("work_expired");
    expect((await approve(admin, { choice: "restart" })).statusCode).toBe(200);
    expect(await work()).toHaveLength(1);
  });
});
