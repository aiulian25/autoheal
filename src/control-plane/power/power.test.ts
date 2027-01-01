import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runnerTokenOf,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { containerSnapshot, heartbeatWith, hostHealth, hostMetrics } from "../../../test/support/inventory.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import {
  API_ROUTES,
  apiPath,
  type EnrolledHostView,
  type HostView,
  type JobView,
  type TaskSummaryView,
} from "../../shared/api.js";
import { JOB_OUTCOMES, JOB_STATUS, POWER, POWER_OUTCOMES, POWER_PHASE } from "../../shared/constants.js";
import type { PackageFacts, WorkResponse } from "../../shared/protocol.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";

const BOOT = "8c2f3c1e-5b7a-4d36-9e0f-1a2b3c4d5e6f";
const NEXT_BOOT = "1d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a";
const LATER_BOOT = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
// What a host says of how long it has been up: a day on the boot it was enrolled on, moments after a reboot.
const UP_A_DAY_SECONDS = 86_400;
const JUST_BOOTED_SECONDS = 20;
// All a runner can say of a host job it had taken when it comes up again with no run of it left to follow.
const CUT_SHORT = { succeeded: false, outcome: JOB_OUTCOMES.interruptedByRestart, output: null };
// Its packages only checked: reboot and shutdown do not depend on that.
const facts: PackageFacts = {
  setting: "check",
  unsupported: null,
  unattendedUpgrades: false,
  rebootPackages: [],
  kernelWaiting: null,
  timeZone: "Europe/Lisbon",
  recentChanges: [],
};

describe("a reboot or a shutdown, followed from what the host shows", () => {
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let token: string;
  let hostId: string;

  let databasePath: string;
  beforeEach(async () => {
    databasePath = join(mkdtempSync(join(tmpdir(), "power-")), "test.sqlite");
    controlPlane = await startTestControlPlane({ databasePath });
    admin = (await fullySignedInAdmin(controlPlane)).client;
    const enrolled = (await admin.post(API_ROUTES.hosts, { label: "Alder" })).json<EnrolledHostView>();
    token = runnerTokenOf(enrolled);
    hostId = enrolled.host.id;
    await report(BOOT);
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  async function report(bootId: string, uptimeSeconds = UP_A_DAY_SECONDS) {
    const response = await controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      payload: heartbeatWith({ dryRun: false, host: hostHealth({ bootId, uptimeSeconds, packages: facts }) }),
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
  }
  const takeWork = async () =>
    (
      await controlPlane.runnerApp.inject({
        method: "GET",
        url: RUNNER_ROUTES.work,
        headers: { authorization: `Bearer ${token}` },
      })
    ).json<WorkResponse>().jobs;
  const ask = async (action: string) => {
    const asked = await admin.post(apiPath(API_ROUTES.hostActions, { hostId }), { action });
    expect(asked.statusCode, asked.body).toBe(200);
    return asked.json<JobView>();
  };
  const host = async () => (await admin.get(API_ROUTES.hosts)).json<HostView[]>().find(({ id }) => id === hostId)!;
  const job = async (id: string) => (await admin.get(apiPath(API_ROUTES.job, { jobId: id }))).json<JobView>();
  const later = (milliseconds: number) => {
    controlPlane.clock.now += milliseconds;
  };
  const answerWith = (url: string, payload: object) =>
    controlPlane.runnerApp.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${token}` } });
  const answer = (jobId: string, result: object) => answerWith(apiPath(RUNNER_ROUTES.jobResult, { jobId }), result);

  it("waits for a stopped service on the new boot without starting it", async () => {
    const reboot = await ask("reboot");
    await takeWork();
    await answer(reboot.id, { succeeded: true, outcome: "Reboot requested", output: null });
    expect((await job(reboot.id)).status).toBe(JOB_STATUS.delivered);
    await controlPlane.runnerApp.close();
    await controlPlane.app.close();
    controlPlane = await startTestControlPlane({ databasePath });
    const browser = controlPlane.client();
    browser.sessionToken = admin.sessionToken;
    browser.csrfToken = admin.csrfToken;
    admin = browser;
    later(90000);
    const response = await controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      headers: { authorization: "Bearer " + token },
      payload: heartbeatWith({
        dryRun: false,
        containers: [containerSnapshot({ state: "exited", health: "none" })],
        host: hostHealth({ bootId: NEXT_BOOT, uptimeSeconds: 30, packages: facts }),
      }),
    });
    expect(response.statusCode).toBe(200);
    expect((await host()).power?.recovery).toContain("paperless");
    expect((await job(reboot.id)).status).toBe(JOB_STATUS.delivered);
    await controlPlane.services.detectorService.run();
    const tasks = (await admin.get(API_ROUTES.tasks + "?status=open")).json<TaskSummaryView[]>();
    expect(tasks.some((t) => t.title.includes("service recovery pending"))).toBe(true);
    expect(await takeWork()).toEqual([]);
    later(10000);
    await report(NEXT_BOOT, 40);
    expect((await host()).power?.phase).toBe(POWER_PHASE.ready);
    expect((await job(reboot.id)).status).toBe(JOB_STATUS.succeeded);
  });

  it("reboots a host whose packages are only checked: going down, offline, then ready on its new boot", async () => {
    const reboot = await ask("reboot");
    expect((await host()).power).toMatchObject({ action: "reboot", phase: POWER_PHASE.asked, requestedBy: "admin" });
    expect((await takeWork()).map(({ action }) => action)).toEqual(["reboot"]);
    expect((await host()).power?.phase).toBe(POWER_PHASE.goingDown);

    later(POWER.silentAfterMilliseconds + 1_000);
    expect((await host()).power?.phase).toBe(POWER_PHASE.offline);
    // Quiet on purpose: no "stopped reporting" task.
    later(5 * 60_000);
    await controlPlane.services.detectorService.run();
    expect((await admin.get(`${API_ROUTES.tasks}?status=open`)).json<TaskSummaryView[]>()).toEqual([]);

    await report(NEXT_BOOT, JUST_BOOTED_SECONDS);
    expect((await host()).power?.phase).toBe(POWER_PHASE.ready);
    expect(await job(reboot.id)).toMatchObject({
      status: JOB_STATUS.succeeded,
      outcome: expect.stringMatching(/^Rebooted/),
    });
    later(POWER.shownMilliseconds + 1_000);
    await report(NEXT_BOOT, JUST_BOOTED_SECONDS + (POWER.shownMilliseconds + 1_000) / 1_000);
    expect((await host()).power).toBeUndefined();
  });

  it("does not take a boot the host was already on for the reboot it has yet to do", async () => {
    // Asked of a host that hung. Its power was cycled by hand, and its runner collected the reboot before its first
    // report on that boot got through: the boot it shows next began before the reboot was handed over.
    const reboot = await ask("reboot");
    await takeWork();
    later(30_000);
    await report(NEXT_BOOT, 120);
    expect(await job(reboot.id)).toMatchObject({ status: JOB_STATUS.delivered });
    expect((await host()).power?.phase).toBe(POWER_PHASE.goingDown);

    // The reboot it was asked for: a boot begun since.
    later(90_000);
    await report(LATER_BOOT, JUST_BOOTED_SECONDS);
    expect(await job(reboot.id)).toMatchObject({
      status: JOB_STATUS.succeeded,
      outcome: expect.stringMatching(/^Rebooted/),
    });
    expect((await host()).power?.phase).toBe(POWER_PHASE.ready);
  });

  describe("a job its runner, up again, can only call cut short by its restart", () => {
    // Handed over, then a minute on: the runner that took it is back, and says so before the host reports.
    const cutShort = async (action: string) => {
      const asked = await ask(action);
      await takeWork();
      later(60_000);
      expect((await answer(asked.id, CUT_SHORT)).statusCode).toBe(204);
      expect(await job(asked.id)).toMatchObject({ status: JOB_STATUS.failed, outcome: CUT_SHORT.outcome });
      return asked;
    };

    it("is a reboot done after all, once the host shows the boot that restart was", async () => {
      const reboot = await cutShort("reboot");
      // Its live figures come in before its report: the host is heard from, and has yet to say which boot it is on.
      const figures = await answerWith(RUNNER_ROUTES.metrics, { host: hostMetrics(), containers: [] });
      expect(figures.statusCode).toBe(204);
      expect((await host()).power?.phase).toBe(POWER_PHASE.goingDown);

      await report(NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(await job(reboot.id)).toMatchObject({
        status: JOB_STATUS.succeeded,
        outcome: "Rebooted: the host was back 1 min later.",
      });
      expect((await host()).power?.phase).toBe(POWER_PHASE.ready);
    });

    it("is a shutdown done after all, once the host is powered on again", async () => {
      const shutdown = await cutShort("shutdown");
      await report(NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(await job(shutdown.id)).toMatchObject({ status: JOB_STATUS.succeeded, outcome: POWER_OUTCOMES.shutDown });
    });

    it("stays failed where the host is on the boot it had: its runner restarted, the host did not", async () => {
      const reboot = await cutShort("reboot");
      await report(BOOT, UP_A_DAY_SECONDS + 60);
      expect(await job(reboot.id)).toMatchObject({ status: JOB_STATUS.failed, outcome: CUT_SHORT.outcome });
      expect((await host()).power).toMatchObject({ phase: POWER_PHASE.failed, outcome: CUT_SHORT.outcome });
    });

    it("stays failed where the host boots again only later, for a reason of its own", async () => {
      const reboot = await cutShort("reboot");
      await report(BOOT, UP_A_DAY_SECONDS + 60);
      later(30 * 60_000);
      await report(NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(await job(reboot.id)).toMatchObject({ status: JOB_STATUS.failed, outcome: CUT_SHORT.outcome });
    });
  });

  it("shuts a host down: going down, then off once it is quiet, its job done, and off for as long as it stays so", async () => {
    const shutdown = await ask("shutdown");
    await takeWork();
    expect((await host()).power?.phase).toBe(POWER_PHASE.goingDown);

    later(POWER.silentAfterMilliseconds + 1_000);
    controlPlane.services.power.tick();
    expect(await job(shutdown.id)).toMatchObject({ status: JOB_STATUS.succeeded, outcome: POWER_OUTCOMES.shutDown });
    // Long after (within the session's hour), still off.
    later(50 * 60_000);
    expect((await host()).power).toMatchObject({ action: "shutdown", phase: POWER_PHASE.off });
    await controlPlane.services.detectorService.run();
    expect((await admin.get(`${API_ROUTES.tasks}?status=open`)).json<TaskSummaryView[]>()).toEqual([]);

    // Powered on again: a new boot, and nothing more to follow.
    await report(NEXT_BOOT, JUST_BOOTED_SECONDS);
    expect((await host()).power).toBeUndefined();
  });
});
