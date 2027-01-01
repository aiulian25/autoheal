import { eq } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { API_ROUTES, apiPath, type EnrolledHostView, type HostControlView } from "../../shared/api.js";
import { MAX_RESTARTS_PER_WINDOW, REPORT_LIMITS } from "../../shared/constants.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";
import type { PolicyRehearsalContext, PolicyRehearsalResult } from "../../shared/recovery-policy-simulator.js";
import { incidents, jobs, workItems, containerControls, hosts } from "../database/schema.js";
import {
  runnerTokenOf,
  startTestControlPlane,
  type TestControlPlane,
  type TestClient,
} from "../../../test/support/control-plane.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { containerSnapshot, heartbeatWith } from "../../../test/support/inventory.js";

describe("deterministic recovery policy rehearsal API", () => {
  let plane: TestControlPlane;
  let admin: TestClient;
  let hostId: string;
  const controlPath = () => apiPath(API_ROUTES.hostControl, { hostId });
  const run = (source: "synthetic" | "history" = "synthetic", extra = {}) =>
    admin.post(API_ROUTES.policyRehearsal, {
      hostId,
      source,
      proposedRestartDefault: "restart",
      ...(source === "synthetic" ? { events: [{ kind: "failure", at: plane.clock.now, name: "app" }] } : {}),
      ...extra,
    });
  beforeEach(async () => {
    plane = await startTestControlPlane();
    admin = (await fullySignedInAdmin(plane)).client;
    const enrolled = (await admin.post(API_ROUTES.hosts, { label: "Rehearsal-lab" })).json<EnrolledHostView>();
    hostId = enrolled.host.id;
    await plane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      headers: { authorization: `Bearer ${runnerTokenOf(enrolled)}` },
      payload: {
        ...heartbeatWith({
          dryRun: false,
          protectedContainers: ["protected"],
          containers: [
            containerSnapshot({ name: "app" }),
            containerSnapshot({ name: "override" }),
            containerSnapshot({ name: "protected" }),
          ],
        }),
        maintenanceGeneration: 0,
      },
    });
    await admin.put(apiPath(API_ROUTES.containerControls, { hostId }), { names: ["override"], restart: "tell" });
  });
  afterEach(async () => {
    await plane.app.close();
    await plane.runnerApp.close();
  });
  it("compares a proposed default without model/work/policy mutations and preserves explicit/locked controls", async () => {
    const context = (
      await admin.get(apiPath(API_ROUTES.policyRehearsalContext, { hostId }))
    ).json<PolicyRehearsalContext>();
    expect(context.containers.find(({ name }) => name === "override")).toMatchObject({
      inherited: false,
      restart: "tell",
    });
    const before = plane.services.databaseHandle.sqlite.prepare("SELECT total_changes() AS count").get();
    const response = await run();
    expect(response.statusCode).toBe(200);
    const result = response.json<PolicyRehearsalResult>();
    expect(result.current.decisions[0]?.reason).toBe("policy-ask");
    expect(result.proposed.decisions[0]?.reason).toBe("allowed");
    expect(result.change.containers).toEqual([{ name: "app", before: "ask", after: "restart" }]);
    expect(plane.services.databaseHandle.sqlite.prepare("SELECT total_changes() AS count").get()).toEqual(before);
    expect(plane.services.databaseHandle.database.select().from(jobs).all()).toEqual([]);
    expect(plane.services.databaseHandle.database.select().from(workItems).all()).toEqual([]);
    expect((await admin.get(controlPath())).json<HostControlView>().restartDefault).toBe("ask");
  });
  it("bounds the request before simulation", async () => {
    expect(
      (
        await run("synthetic", {
          events: Array.from({ length: 501 }, () => ({ kind: "failure", at: plane.clock.now, name: "app" })),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await run("synthetic", {
          events: [
            { kind: "failure", at: plane.clock.now, name: "app" },
            { kind: "failure", at: plane.clock.now + 8 * 86_400_000, name: "app" },
          ],
        })
      ).statusCode,
    ).toBe(400);
    expect((await admin.get(apiPath(API_ROUTES.policyRehearsalContext, { hostId: randomUUID() }))).statusCode).toBe(
      404,
    );
  });
  it("caps captured historical evidence and clearly states incomplete temporal-state assumptions", async () => {
    plane.services.databaseHandle.database
      .insert(incidents)
      .values(
        Array.from({ length: 501 }, (_, index) => ({
          id: randomUUID(),
          hostId,
          containerName: "app",
          image: "example:1",
          triggerEvent: "die" as const,
          status: "resolved" as const,
          detectedAt: plane.clock.now - index * 1000,
          createdAt: plane.clock.now - index * 1000,
          updatedAt: plane.clock.now,
        })),
      )
      .run();
    const response = await run("history");
    expect(response.statusCode).toBe(200);
    const result = response.json<PolicyRehearsalResult>();
    expect(result.evidence.incidentIds).toHaveLength(500);
    expect(result.proposed.decisions).toHaveLength(500);
    expect(result.evidence.assumptions.join(" ")).toContain("not an authoritative reconstruction");
    expect((await admin.get(controlPath())).json<HostControlView>().restartDefault).toBe("ask");
  });
  // FIX-233: a host may protect, and count restarts for, as many containers as it may report.
  describe("on a host that reports as many names as a host may", () => {
    const MOST = REPORT_LIMITS.containers;
    const namesTo = (count: number) => Array.from({ length: count }, (_, index) => `other-${index + 1}`);
    let enrolled: EnrolledHostView;
    beforeEach(async () => {
      enrolled = (await admin.post(API_ROUTES.hosts, { label: "Rehearsal-large" })).json<EnrolledHostView>();
      hostId = enrolled.host.id;
    });
    const reported = (overrides: object) => {
      return plane.runnerApp.inject({
        method: "POST",
        url: RUNNER_ROUTES.heartbeat,
        headers: { authorization: `Bearer ${runnerTokenOf(enrolled)}` },
        payload: {
          ...heartbeatWith({ dryRun: false, containers: [containerSnapshot({ name: "app" })], ...overrides }),
          maintenanceGeneration: 0,
        },
      });
    };
    const failureOf = (name: string) => ({ events: [{ kind: "failure", at: plane.clock.now, name }] });
    const proposedReasons = async (source: "synthetic" | "history", extra = {}) => {
      const response = await run(source, extra);
      expect(response.statusCode, response.body).toBe(200);
      return response.json<PolicyRehearsalResult>().proposed.decisions.map(({ reason }) => reason);
    };
    const incidentFor = (containerName: string) =>
      plane.services.databaseHandle.database
        .insert(incidents)
        .values({
          id: randomUUID(),
          hostId,
          containerName,
          image: "example:1",
          triggerEvent: "die" as const,
          status: "resolved" as const,
          detectedAt: plane.clock.now,
          createdAt: plane.clock.now,
          updatedAt: plane.clock.now,
        })
        .run();

    it.each([513, MOST])("rehearses with %i protected names, the last of them still protected", async (count) => {
      const protectedContainers = namesTo(count);
      expect((await reported({ protectedContainers })).statusCode).toBe(200);

      expect(await proposedReasons("synthetic")).toEqual(["allowed"]);
      expect(await proposedReasons("synthetic", failureOf(protectedContainers.at(-1)!))).toEqual(["protected"]);
    });

    it.each([513, MOST])("rehearses with %i restart counters, the last of them still used up", async (count) => {
      const names = namesTo(count);
      const restartBudget = Object.fromEntries(names.map((name) => [name, 0]));
      restartBudget[names.at(-1)!] = MAX_RESTARTS_PER_WINDOW;
      expect((await reported({ restartBudget })).statusCode).toBe(200);

      expect(await proposedReasons("synthetic")).toEqual(["allowed"]);
      expect(await proposedReasons("synthetic", failureOf(names.at(-1)!))).toEqual(["restart-budget"]);
      expect(await proposedReasons("synthetic", failureOf(names[0]!))).toEqual(["allowed"]);
    });

    it("rehearses past incidents with every protected name too", async () => {
      const protectedContainers = namesTo(MOST);
      expect((await reported({ protectedContainers })).statusCode).toBe(200);
      incidentFor(protectedContainers.at(-1)!);

      expect(await proposedReasons("history")).toEqual(["protected"]);
    });

    it("takes no report of one name more: there is nothing longer to rehearse", async () => {
      expect((await reported({ protectedContainers: namesTo(MOST + 1) })).statusCode).toBe(400);
      const restartBudget = Object.fromEntries(namesTo(MOST + 1).map((name) => [name, 0]));
      expect((await reported({ restartBudget })).statusCode).toBe(400);
    });
  });

  it("preserves configured protections and explicit rules for names absent from current inventory", async () => {
    plane.services.databaseHandle.database
      .update(hosts)
      .set({ protectedContainersJson: JSON.stringify(["protected", "future-protected"]) })
      .where(eq(hosts.id, hostId))
      .run();
    plane.services.databaseHandle.database
      .insert(containerControls)
      .values({
        hostId,
        containerName: "retired",
        restartChoice: "tell",
        updateChoice: "ask",
        changedAt: plane.clock.now,
      })
      .run();
    const result = (
      await run("synthetic", {
        events: [
          { kind: "failure", at: plane.clock.now, name: "future-protected" },
          { kind: "failure", at: plane.clock.now, name: "retired" },
        ],
      })
    ).json<PolicyRehearsalResult>();
    expect(result.proposed.decisions.map(({ reason }) => reason)).toEqual(["protected", "policy-tell"]);
  });
  it("reuses retained maintenance policy and does not turn a rehearsal into a maintenance bypass", async () => {
    const created = await admin.post(apiPath(API_ROUTES.hostMaintenance, { hostId }), {
      containerName: "app",
      reason: "fixture",
      expiresAt: plane.clock.now + 60_000,
    });
    expect(created.statusCode).toBe(200);
    const result = (await run()).json<PolicyRehearsalResult>();
    expect(result.current.decisions[0]?.reason).toBe("maintenance");
    expect(result.proposed.decisions[0]?.reason).toBe("maintenance");
  });
});
