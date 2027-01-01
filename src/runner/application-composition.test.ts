import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDockerEngine, exitedContainer } from "../../test/fakes/fake-docker-engine.js";
import { containerSnapshot, heartbeatWith } from "../../test/support/inventory.js";
import { loadRunnerConfig } from "../config/runner-config.js";
import { ownCertificate } from "../control-plane/tls/certificate.js";
import { ServiceProbes } from "./service-probes.js";
import {
  HEARTBEAT_INTERVAL_MILLISECONDS,
  HOST_TERMINAL_HELPER,
  HTTP_HEADERS,
  JOB_ACTION,
  METRICS_INTERVAL_MILLISECONDS,
  RECOVERY_HOLD,
  REPORT_SCOPE,
  RUNNER_UPDATE_REPORT,
  SELF_UPDATE,
  SELF_UPDATE_TEXT,
} from "../shared/constants.js";
import {
  RUNNER_ROUTES,
  heartbeatSchema,
  type ContainerJob,
  type FileRequest,
  type Heartbeat,
  type HostJob,
  type ProbeReport,
} from "../shared/protocol.js";
import { ApplicationBackupJournal } from "./application-backup-journal.js";
import {
  createRuntime,
  createContainerAccess,
  fitted,
  localRunnerPorts,
  startRunner,
  watchEvents,
  widestOf,
  resultsHold,
} from "./application.js";
import { ResultJournal } from "./result-journal.js";
import { DockerClient } from "./docker-client.js";
import { LOCAL_HOST_FILES, type HostFiles } from "./host-files.js";
import { startSystemOnlyRunner } from "./system-only-runner.js";
import { ControlPlaneClient, PinMismatchError } from "./control-plane-client.js";

describe("application backup runner composition", () => {
  let engine: FakeDockerEngine, root: string;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    root = mkdtempSync(join(tmpdir(), "autoheal-app-compose-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const configuration = () => ({
    ...loadRunnerConfig(
      { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
      join(root, "no-join"),
    ),
    containerAccess: true,
    dryRun: false,
    hostPackages: "apply" as const,
  });
  async function seed() {
    const app = exitedContainer("app", { Id: "source-app" });
    engine.add(app);
    const journal = new ApplicationBackupJournal(new DockerClient(engine.socketPath));
    await journal.initialize();
    const record = await journal.save({
      version: 1,
      id: randomUUID(),
      attempt: 0,
      revision: 0,
      operation: "restore",
      phase: "restoring",
      artifactId: randomUUID(),
      members: [{ name: "app", id: app.Id!, running: true, restartPolicy: { Name: "always", MaximumRetryCount: 0 } }],
      blocked: true,
      result: null,
    });
    return { app, record };
  }
  it("loads interrupted recovery before jobs/healing, preserving the block in standalone mode", async () => {
    const { app, record } = await seed();
    const runtime = await createRuntime(configuration());
    expect(runtime.controlPlane).toBeNull();
    expect(runtime.applicationBackups.hasPendingRecovery()).toBe(true);
    expect(runtime.guard.externalRecoveryBlocked("app")).toBe(true);
    expect(runtime.guard.externalRecoveryBlocked("renamed", app.Id)).toBe(true);
    expect(runtime.applicationBackups.journal.records.get(record.id)?.result).toMatchObject({
      ok: false,
      recoveryRequired: true,
    });
    const job: ContainerJob = {
      id: randomUUID(),
      containerName: "app",
      action: "start",
      requestedBy: "admin",
      expiresAt: Date.now() + 60_000,
    };
    expect(await runtime.jobs!.run(job)).toMatchObject({
      succeeded: false,
      outcome: expect.stringContaining("Application data recovery is incomplete"),
    });
    expect(engine.restarts).toEqual([]);
    await runtime.applicationBackups.flush();
    expect(runtime.applicationBackups.hasPendingRecovery()).toBe(true);
  });
  it("fails startup on an unreadable application journal before any mutation can run", async () => {
    engine.volumes.set("invalid-application-record", {
      Name: "invalid-application-record",
      Labels: { "autoheal.application-backup.journal": "1", "autoheal.application-backup.record": "not-json" },
    });
    await expect(createRuntime(configuration())).rejects.toThrow("Application recovery journal is unreadable");
    expect(engine.restarts).toEqual([]);
  });
  it("wires host mutations to pending application recovery in the real approved-work composition", async () => {
    await seed();
    for (const path of ["usr/bin", "run/systemd/system", "run/dbus"]) mkdirSync(join(root, path), { recursive: true });
    writeFileSync(join(root, "usr/bin/apt-get"), "");
    writeFileSync(join(root, "run/dbus/system_bus_socket"), "");
    const job: HostJob = {
      id: randomUUID(),
      containerName: "",
      action: "reboot",
      packages: [],
      requestedBy: "admin",
      expiresAt: Date.now() + 60_000,
    };
    vi.spyOn(ControlPlaneClient.prototype, "takeWork").mockResolvedValue({ items: [], jobs: [job] });
    const reported = vi.spyOn(ControlPlaneClient.prototype, "reportJobResult").mockResolvedValue({});
    const runtime = await createRuntime({
      ...configuration(),
      controlPlane: { url: "https://localhost:1", token: "fixture", pin: null },
    });
    await runtime.approvedWork!.runOnce();
    await runtime.approvedWork!.settled();
    await vi.waitFor(() => expect(runtime.approvedWork!.pendingResults).toBe(1));
    await runtime.approvedWork!.flush();
    expect(reported).toHaveBeenCalledWith(
      job.id,
      expect.objectContaining({
        succeeded: false,
        outcome: expect.stringContaining("application backup recovery is incomplete"),
      }),
    );
  });
  it("rechecks file access after waiting for the writer lock instead of touching partially restored data", async () => {
    const app = exitedContainer("app", { Id: "source-app" });
    engine.add(app);
    const runtime = await createRuntime({
      ...configuration(),
      controlPlane: { url: "https://localhost:1", token: "fixture", pin: null },
    });
    const access = createContainerAccess(runtime)!;
    const lease = await runtime.guard.operations.acquire(["name:app"]);
    const request: FileRequest = {
      id: randomUUID(),
      containerName: "app",
      operation: "write",
      path: "/data/value",
      to: null,
      content: Buffer.from("fixture").toString("base64"),
      requestedBy: "admin",
    };
    const answer = access.dependencies.files.answer(request);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await runtime.applicationBackups.journal.save({
      version: 1,
      id: randomUUID(),
      attempt: 0,
      revision: 0,
      operation: "restore",
      phase: "restoring",
      artifactId: randomUUID(),
      members: [{ name: "app", id: app.Id!, running: false, restartPolicy: { Name: "no", MaximumRetryCount: 0 } }],
      blocked: true,
      result: null,
    });
    lease.release();
    expect(await answer).toMatchObject({ error: expect.stringContaining("Application data recovery is incomplete") });
    expect(engine.execs.size).toBe(0);
  });
});

describe("what a runner says it can do", () => {
  let engine: FakeDockerEngine, root: string, server: Server | null;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    root = mkdtempSync(join(tmpdir(), "autoheal-capabilities-"));
    server = null;
  });
  afterEach(async () => {
    server?.closeAllConnections();
    server?.close();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  const configuration = () => ({
    ...loadRunnerConfig(
      { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
      join(root, "no-join"),
    ),
    containerAccess: true,
    dryRun: false,
  });
  // A dashboard of its own: it answers what a starting runner asks, and keeps what each heartbeat named and said.
  // `answer`: what each heartbeat is answered with, such as checks to make.
  async function dashboard(answer: object = {}) {
    const material = ownCertificate(join(root, "tls"), ["127.0.0.1"], Date.now()).material;
    const heartbeats: { named: string[]; heartbeat: Heartbeat }[] = [];
    const answerTo = (url: string | undefined) => {
      if (url === RUNNER_ROUTES.work) return { items: [], jobs: [] };
      return url === RUNNER_ROUTES.heartbeat ? answer : {};
    };
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      // Held, as a long poll is, until the runner stops.
      if (request.url === RUNNER_ROUTES.containerAccess) return;
      void buffer(request).then((body) => {
        if (request.url === RUNNER_ROUTES.heartbeat) {
          const header = String(request.headers[HTTP_HEADERS.runnerCapabilities] ?? "");
          heartbeats.push({
            named: header.split(",").filter((name) => name !== ""),
            heartbeat: JSON.parse(String(body)),
          });
        }
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(answerTo(request.url)));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return { connection: { url, token: "fixture", pin: material.pin }, heartbeats };
  }

  it("reports a container's change while the checks a report gave are still being made", async () => {
    engine.add(exitedContainer("paperless", { State: { Status: "running", Running: true, ExitCode: 0 } }));
    const probe = { id: "p1", generation: "g1", body: {} };
    const { connection, heartbeats } = await dashboard({ probes: [probe] });
    const runtime = await createRuntime({ ...configuration(), controlPlane: connection });
    let finishChecks!: () => void;
    const checking = vi.spyOn(runtime.serviceProbes!.checks, "run").mockImplementation(
      () =>
        new Promise((resolve) => {
          finishChecks = () => resolve([]);
        }),
    );
    const stop = await startRunner(runtime);
    await vi.waitFor(() => expect(checking).toHaveBeenCalled(), { timeout: 5_000 });
    await engine.waitForEventStream();
    const reportedBefore = heartbeats.length;
    engine.emit({ Type: "container", Action: "die", Actor: { Attributes: { name: "paperless" } } });

    // The checks still run: the containers go on their own report all the same.
    await vi.waitFor(
      () => expect(heartbeats.slice(reportedBefore).some(({ heartbeat }) => heartbeat.host === null)).toBe(true),
      { timeout: 3_000 },
    );
    finishChecks();
    await stop();
  });

  describe("the look at what broke while nobody listened, on a runner of a control plane", () => {
    const POLICY_DELAY_MILLISECONDS = 50;
    const policyAt = (observedAt: number) => ({ control: { maintenance: { generation: 0, observedAt, windows: [] } } });
    // A runner started with a container that died before it came up, and each look it makes at what was missed.
    const startedWith = async (
      answer: () => object,
      holdFirstReport: boolean,
      prepare: (runtime: Runtime) => void = () => undefined,
    ) => {
      engine.add(exitedContainer("paperless"));
      const { connection } = await dashboard({});
      const runtime = await createRuntime({ ...configuration(), controlPlane: connection });
      prepare(runtime);
      const looks: { asOf: number; streamLostAt: number | null; policyTaken: boolean }[] = [];
      const catchUp = runtime.watcher.catchUp.bind(runtime.watcher);
      vi.spyOn(runtime.watcher, "catchUp").mockImplementation((snapshots, asOf, streamLostAt) => {
        looks.push({ asOf, streamLostAt, policyTaken: runtime.maintenance!.ready });
        return catchUp(snapshots, asOf, streamLostAt);
      });
      const reports = holdReports(runtime);
      const send = vi.mocked(runtime.controlPlane!.heartbeat).getMockImplementation()!;
      vi.mocked(runtime.controlPlane!.heartbeat).mockImplementation(async (payload) => {
        const sent = await send(payload);
        return sent === null ? null : ({ ...sent, ...answer() } as typeof sent);
      });
      if (holdFirstReport) reports.hold();
      const stop = await startRunner(runtime);
      await engine.waitForEventStream();
      return { runtime, looks, reports, stop };
    };

    it("waits for the first policy when the event stream connects before it, then looks once", async () => {
      const { runtime, looks, reports, stop } = await startedWith(() => policyAt(Date.now()), true);
      await vi.waitFor(() => expect(runtime.catchUpOwed).not.toBeNull(), { timeout: 3_000 });
      // Made now, every claim would be refused for want of a policy, and nothing would ask again.
      expect(looks).toEqual([]);

      await new Promise((resolve) => setTimeout(resolve, POLICY_DELAY_MILLISECONDS));
      const policyCameAt = Date.now();
      reports.release();
      await vi.waitFor(() => expect(looks).toHaveLength(1), { timeout: 5_000 });

      expect(looks[0]).toMatchObject({ streamLostAt: null, policyTaken: true });
      // The hour it looks back over ends when the stream connected, not when the policy came.
      expect(looks[0]!.asOf).toBeLessThan(policyCameAt);
      expect(runtime.catchUpOwed).toBeNull();
      // And it is made once: the reports that follow owe nothing more.
      engine.emit({ Type: "container", Action: "start", Actor: { Attributes: { name: "other" } } });
      await new Promise((resolve) => setTimeout(resolve, POLICY_DELAY_MILLISECONDS));
      expect(looks).toHaveLength(1);
      await stop();
    });

    // FIX-098: a policy taken long ago refuses every container as none does; a look made on it finds nothing to do.
    it("keeps the look owed while the policy it holds is past its time, through reports that do not renew it, and makes it once", async () => {
      let pastItsTime = true;
      const { runtime, looks, stop } = await startedWith(
        () => policyAt(Date.now()),
        false,
        (made) => vi.spyOn(made.maintenance!, "fresh", "get").mockImplementation(() => !pastItsTime),
      );
      await vi.waitFor(() => expect(runtime.catchUpOwed).not.toBeNull(), { timeout: 3_000 });
      // Reports come and go, each still leaving a policy that cannot be acted on.
      engine.emit({ Type: "container", Action: "start", Actor: { Attributes: { name: "other" } } });
      // Waited for, not timed: on a busy machine the first report can take longer than any fixed pause.
      await vi.waitFor(() => expect(runtime.maintenance!.ready).toBe(true), { timeout: 5_000 });
      await new Promise((resolve) => setTimeout(resolve, POLICY_DELAY_MILLISECONDS));
      expect(looks).toEqual([]);
      expect(runtime.catchUpOwed).not.toBeNull();

      pastItsTime = false;
      engine.emit({ Type: "container", Action: "start", Actor: { Attributes: { name: "other" } } });

      await vi.waitFor(() => expect(looks).toHaveLength(1), { timeout: 5_000 });
      expect(runtime.catchUpOwed).toBeNull();
      engine.emit({ Type: "container", Action: "start", Actor: { Attributes: { name: "other" } } });
      await new Promise((resolve) => setTimeout(resolve, POLICY_DELAY_MILLISECONDS));
      expect(looks).toHaveLength(1);
      await stop();
    });

    it("keeps waiting while the policy it is given cannot be taken, and looks once one can", async () => {
      const LONG_AGO = 0;
      let observedAt = LONG_AGO;
      const { runtime, looks, stop } = await startedWith(() => policyAt(observedAt), false);
      await vi.waitFor(() => expect(runtime.maintenanceProblem).not.toBeNull(), { timeout: 5_000 });
      expect(looks).toEqual([]);
      expect(runtime.catchUpOwed).not.toBeNull();

      observedAt = Date.now();
      engine.emit({ Type: "container", Action: "start", Actor: { Attributes: { name: "other" } } });

      await vi.waitFor(() => expect(looks).toHaveLength(1), { timeout: 5_000 });
      expect(looks[0]!.policyTaken).toBe(true);
      await stop();
    });
  });

  describe("where it can make a service check from", () => {
    const probe = { id: "p1", generation: "g1", body: {} };
    // What its reports say it can do, and how often it ran a check, once it has reported and been given one.
    const reportedWith = async (onItsHost: boolean) => {
      engine.add(exitedContainer("paperless", { State: { Status: "running", Running: true, ExitCode: 0 } }));
      const { connection, heartbeats } = await dashboard({ probes: [probe] });
      const config = { ...configuration(), controlPlane: connection };
      const ports = { ...localRunnerPorts(config), ...(onItsHost ? {} : { localHost: null }) };
      const checked = vi.spyOn(ServiceProbes.prototype, "run").mockResolvedValue([]);
      const runtime = await createRuntime(config, ports);
      const stop = await startRunner(runtime);
      await settled(heartbeats);
      await stop();
      return { heartbeats: heartbeats.map(({ heartbeat }) => heartbeat), checked: checked.mock.calls.length };
    };

    it("says it can, and makes the checks it is given, on the host it runs on", async () => {
      const { heartbeats, checked } = await reportedWith(true);

      expect(heartbeats[0]).toMatchObject({ serviceProbes: true, probeAttempts: true });
      expect(checked).toBeGreaterThan(0);
    });

    it("says nothing of checks, and makes none, for a host it only reaches over SSH", async () => {
      const { heartbeats, checked } = await reportedWith(false);

      expect(heartbeats.length).toBeGreaterThan(0);
      for (const heartbeat of heartbeats) {
        expect(heartbeat).not.toHaveProperty("serviceProbes");
        expect(heartbeat).not.toHaveProperty("probeAttempts");
        expect(heartbeat).not.toHaveProperty("probeResults");
      }
      expect(checked).toBe(0);
    });
  });

  describe("whom a shell on its host logs in as", () => {
    const reportedBy = async (settings: { hostTerminal: boolean; hostTerminalUser: string | null }) => {
      const { connection, heartbeats } = await dashboard();
      const config = { ...configuration(), ...settings, controlPlane: connection };
      const stop = await startRunner(await createRuntime(config, localRunnerPorts(config)));
      await settled(heartbeats);
      await stop();
      return heartbeats.map(({ heartbeat }) => heartbeat.hostTerminalUser);
    };

    it.each([
      ["root, where its .env names nobody", { hostTerminal: true, hostTerminalUser: null }, "root"],
      ["the login its .env names", { hostTerminal: true, hostTerminalUser: "alex" }, "alex"],
      ["nobody, where its terminal is off", { hostTerminal: false, hostTerminalUser: "alex" }, undefined],
    ])("says %s", async (_, settings, login) => {
      expect(new Set(await reportedBy(settings))).toEqual(new Set([login]));
    });
  });

  type Runtime = Awaited<ReturnType<typeof createRuntime>>;
  // From `hold` on, the runner's reports wait on their way until let go; each is answered once it goes.
  function holdReports(runtime: Runtime) {
    const controlPlane = runtime.controlPlane!;
    const send = controlPlane.heartbeat.bind(controlPlane);
    let gate: Promise<void> | null = null;
    let open = () => undefined as void;
    let waiting = 0;
    vi.spyOn(controlPlane, "heartbeat").mockImplementation(async (payload) => {
      if (gate !== null) {
        waiting++;
        await gate;
      }
      return send(payload);
    });
    return {
      hold: () => {
        gate = new Promise<void>((resolve) => {
          open = resolve;
        });
      },
      release: () => {
        gate = null;
        open();
      },
      waiting: () => waiting,
    };
  }
  const running = () => exitedContainer("paperless", { State: { Status: "running", Running: true, ExitCode: 0 } });
  const died = { Type: "container", Action: "die", Actor: { Attributes: { name: "paperless" } } };
  // Started, with its first report and the one that says Docker's events reach it both sent.
  const settled = async (heartbeats: { heartbeat: Heartbeat }[]) => {
    await engine.waitForEventStream();
    await vi.waitFor(
      () => {
        expect(heartbeats.length).toBeGreaterThanOrEqual(2);
        expect(heartbeats.at(-1)?.heartbeat.eventStreamConnected).toBe(true);
      },
      { timeout: 5_000 },
    );
  };

  it("sends a container's change asked for while a report is on its way right after it, still on its own", async () => {
    engine.add(running());
    const { connection, heartbeats } = await dashboard();
    const runtime = await createRuntime({ ...configuration(), controlPlane: connection });
    const reports = holdReports(runtime);
    const stop = await startRunner(runtime);
    await settled(heartbeats);
    reports.hold();
    engine.emit(died);
    await vi.waitFor(() => expect(reports.waiting()).toBe(1), { timeout: 3_000 });
    engine.emit({ ...died, Action: "start" });
    await vi.waitFor(() => expect(runtime.pendingReport).toBe(REPORT_SCOPE.containers), { timeout: 3_000 });
    const reportedBefore = heartbeats.length;
    reports.release();

    await vi.waitFor(() => expect(heartbeats.length).toBe(reportedBefore + 2), { timeout: 3_000 });
    expect(heartbeats.slice(reportedBefore).map(({ heartbeat }) => heartbeat.host)).toEqual([null, null]);
    await stop();
  });

  it("delivers the results waiting after each report, one delivery at a time", async () => {
    engine.add(running());
    const { connection, heartbeats } = await dashboard();
    const runtime = await createRuntime({ ...configuration(), controlPlane: connection });
    let holding = true;
    let finish = () => undefined as void;
    let underWay = 0;
    let mostAtOnce = 0;
    const delivering = vi.spyOn(runtime.decider, "flushOutbox").mockImplementation(async () => {
      underWay += 1;
      mostAtOnce = Math.max(mostAtOnce, underWay);
      if (holding) {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
      underWay -= 1;
    });
    const stop = await startRunner(runtime);
    await vi.waitFor(() => expect(delivering).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    await settled(heartbeats);
    const reportedBefore = heartbeats.length;
    engine.emit(died);
    await vi.waitFor(() => expect(heartbeats.length).toBeGreaterThan(reportedBefore), { timeout: 3_000 });
    // Reported again while the first delivery runs: one more after it, never one beside it.
    expect(delivering).toHaveBeenCalledTimes(1);
    holding = false;
    finish();

    await vi.waitFor(() => expect(delivering.mock.calls.length).toBeGreaterThan(1), { timeout: 3_000 });
    await stop();
    // A report answered only after the first delivery ended brings a delivery of its own, so how many there were is
    // not said here: one for each report at most, with the one a runner makes as it stops, and never two at once.
    expect(delivering.mock.calls.length).toBeLessThanOrEqual(heartbeats.length + 1);
    expect(mostAtOnce).toBe(1);
  });

  it("sends what the checks found while a report was on its way with the report after it", async () => {
    engine.add(running());
    const probe = { id: "p1", generation: "g1", body: {} };
    const { connection, heartbeats } = await dashboard({ probes: [probe] });
    const runtime = await createRuntime({ ...configuration(), controlPlane: connection });
    let finishFirst = (_found: ProbeReport[]) => undefined as void;
    let finishLater = () => undefined as void;
    const later = new Promise<ProbeReport[]>((resolve) => {
      finishLater = () => resolve([]);
    });
    const checking = vi.spyOn(runtime.serviceProbes!.checks, "run").mockImplementation(() =>
      checking.mock.calls.length === 1
        ? new Promise((resolve) => {
            finishFirst = resolve;
          })
        : later,
    );
    const reports = holdReports(runtime);
    const stop = await startRunner(runtime);
    await vi.waitFor(() => expect(checking).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    await settled(heartbeats);
    reports.hold();
    engine.emit(died);
    await vi.waitFor(() => expect(reports.waiting()).toBe(1), { timeout: 3_000 });
    const found = { id: probe.id, generation: probe.generation } as ProbeReport;
    finishFirst([found]);
    await vi.waitFor(() => expect(runtime.serviceProbes!.reports).toEqual([found]), { timeout: 3_000 });
    reports.release();

    await vi.waitFor(
      () =>
        expect(heartbeats.some(({ heartbeat }) => heartbeat.probeResults?.some(({ id }) => id === probe.id))).toBe(
          true,
        ),
      { timeout: 3_000 },
    );
    finishLater();
    await stop();
  });

  it("reports what a check of images found so far while the rest of them are still asked", async () => {
    const { connection, heartbeats } = await dashboard();
    const runtime = await createRuntime({ ...configuration(), controlPlane: connection });
    const stop = await startRunner(runtime);
    await settled(heartbeats);
    const reportedBefore = heartbeats.length;
    // What the checker is told as a batch of its registry questions is answered.
    (runtime.updates as unknown as { batchChecked: () => void }).batchChecked();

    await vi.waitFor(
      () => expect(heartbeats.slice(reportedBefore).some(({ heartbeat }) => heartbeat.host === null)).toBe(true),
      { timeout: 3_000 },
    );
    await stop();
  });

  it.each([
    [null, REPORT_SCOPE.containers, REPORT_SCOPE.containers],
    [null, REPORT_SCOPE.full, REPORT_SCOPE.full],
    [REPORT_SCOPE.containers, REPORT_SCOPE.containers, REPORT_SCOPE.containers],
    [REPORT_SCOPE.containers, REPORT_SCOPE.full, REPORT_SCOPE.full],
    [REPORT_SCOPE.full, REPORT_SCOPE.containers, REPORT_SCOPE.full],
  ] as const)("waiting for %s, asked for %s: the next report covers %s", (pending, asked, next) => {
    expect(widestOf(pending, asked)).toBe(next);
  });

  it("reports a reboot the host now needs within seconds, not at its next full report", async () => {
    const { connection, heartbeats } = await dashboard();
    const runtime = await createRuntime({ ...configuration(), controlPlane: connection });
    const stop = await startRunner(runtime);
    await vi.waitFor(() => expect(heartbeats.some(({ heartbeat }) => heartbeat.host !== null)).toBe(true), {
      timeout: 5_000,
    });
    const reportedBefore = heartbeats.length;
    mkdirSync(join(root, "run"), { recursive: true });
    writeFileSync(join(root, "run/reboot-required"), "*** System restart required ***\n");

    await vi.waitFor(
      () => expect(heartbeats.slice(reportedBefore).some(({ heartbeat }) => heartbeat.host?.rebootRequired)).toBe(true),
      { timeout: METRICS_INTERVAL_MILLISECONDS * 2 },
    );
    await stop();
  });

  it("says at once when Docker's events reach it and when they stop, not at its next full report", async () => {
    const { connection, heartbeats } = await dashboard();
    const runtime = await createRuntime({ ...configuration(), controlPlane: connection });
    const stop = await startRunner(runtime);
    // Its first report, and the one that says the stream connected.
    await vi.waitFor(() => expect(heartbeats.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });
    expect(heartbeats.at(-1)?.heartbeat.eventStreamConnected).toBe(true);
    const reportedBefore = heartbeats.length;
    engine.endEventStreams();

    await vi.waitFor(
      () =>
        expect(heartbeats.slice(reportedBefore).some(({ heartbeat }) => !heartbeat.eventStreamConnected)).toBe(true),
      { timeout: 3_000 },
    );
    await stop();
  });

  it("takes up the host's runs an earlier runner left going before it settles what was cut short", async () => {
    const { connection } = await dashboard();
    const runtime = await createRuntime({ ...configuration(), controlPlane: connection });
    const order: string[] = [];
    const settle = runtime.results.settleInterrupted.bind(runtime.results);
    runtime.results.settleInterrupted = async () => {
      order.push("settle what was cut short");
      await settle();
    };
    const resume = runtime.approvedWork!.resumeHostRuns.bind(runtime.approvedWork);
    runtime.approvedWork!.resumeHostRuns = async () => {
      order.push("take up the host's runs");
      await resume();
    };

    const stop = await startRunner(runtime);
    await stop();

    expect(order).toEqual(["take up the host's runs", "settle what was cut short"]);
  });

  it.each([
    ["everything a tag change needs on", {}, true],
    ["container access off", { containerAccess: false }, false],
    ["installs off", { hostDeploy: false }, false],
    ["no data kept aside before an update", { checkpointLimitBytes: 0 }, false],
    ["dry-run", { dryRun: true }, false],
  ])("names the same in its requests as in its heartbeat, with %s", async (_settings, settings, changesTags) => {
    const { connection, heartbeats } = await dashboard();
    const runtime = await createRuntime({ ...configuration(), ...settings, controlPlane: connection });
    const stop = await startRunner(runtime);
    await vi.waitFor(() => expect(heartbeats.length).toBeGreaterThan(0), { timeout: 5_000 });
    await stop();
    const [{ named, heartbeat }] = heartbeats as [(typeof heartbeats)[number]];
    // As old dashboards read them: these names, and these fields.
    const always = ["application-backups", "application-boot-drills", "operation-previews", "rollouts"];
    expect(named.toSorted()).toEqual([...always, ...(changesTags ? ["tag-changes"] : [])].toSorted());
    expect(heartbeat).toMatchObject({
      applicationBackups: true,
      operationPreviews: true,
      rollouts: true,
      serviceProbes: true,
      probeAttempts: true,
      tagChanges: changesTags,
    });
  });
});

describe("a runner whose control plane shows another key than its join code names", () => {
  const FIXTURES = join(import.meta.dirname, "../../test/fixtures/tls");
  const WORK = { items: [], jobs: [] };
  let engine: FakeDockerEngine, root: string, server: Server;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    root = mkdtempSync(join(tmpdir(), "autoheal-authorities-"));
    const certificate = {
      key: readFileSync(join(FIXTURES, "server-key.pem")),
      cert: readFileSync(join(FIXTURES, "server.pem")),
    };
    server = createServer(certificate, (_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(WORK));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  afterEach(async () => {
    server.closeAllConnections();
    server.close();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });
  // Its certificate is under the fixtures' authority: the runner's configuration was given that authority, or not.
  const runtimeGiven = (givenAuthorities: string[]) =>
    createRuntime({
      ...loadRunnerConfig(
        { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
        join(root, "no-join"),
      ),
      controlPlane: {
        url: `https://localhost:${(server.address() as AddressInfo).port}`,
        token: "fixture",
        pin: ownCertificate(join(root, "tls"), ["localhost"], Date.now()).material.pin,
      },
      givenAuthorities,
    });

  it("goes on reporting where its configuration was given the authority that certificate is under", async () => {
    const runtime = await runtimeGiven([readFileSync(join(FIXTURES, "trusted-ca.pem"), "utf8")]);
    await expect(runtime.controlPlane!.takeWork()).resolves.toEqual(WORK);
  });

  it("refuses it where its configuration was given none, though Node itself trusts that authority", async () => {
    const runtime = await runtimeGiven([]);
    await expect(runtime.controlPlane!.takeWork()).rejects.toBeInstanceOf(PinMismatchError);
  });
});

describe("a sidecar runner updating itself", () => {
  let engine: FakeDockerEngine, root: string;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    root = mkdtempSync(join(tmpdir(), "autoheal-runner-update-"));
  });
  afterEach(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("finds its Docker socket where DOCKER_SOCKET_PATH puts it, and gives the helper that socket's group", async () => {
    const RELEASE = "ghcr.io/example/autoheal:1.2.0";
    const NEW = `sha256:${"2".repeat(64)}`;
    const HOST_SOCKET = "/run/user/1000/docker.sock";
    // Its socket is not at /var/run/docker.sock in its container: the engine's own, wherever that is.
    const config = loadRunnerConfig(
      { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
      join(root, "no-join"),
    );
    engine.add(
      exitedContainer(config.selfContainerName, {
        Id: "runner-id",
        Image: `sha256:${"1".repeat(64)}`,
        Config: { Image: "ghcr.io/example/autoheal:1.0.0", Tty: false, Env: [] },
        Mounts: [{ Type: "bind", Source: HOST_SOCKET, Destination: engine.socketPath, RW: true }],
      }),
    );
    engine.imageIds.set(RELEASE, NEW);
    engine.imageLabels.set(NEW, {});
    const runtime = await createRuntime(config);
    runtime.fromControlPlane = { release: { image: RELEASE } } as never;
    const job: ContainerJob = {
      id: randomUUID(),
      containerName: "",
      action: JOB_ACTION.updateRunner,
      requestedBy: "admin",
      expiresAt: Date.now() + 60_000,
    };
    expect(await runtime.jobs!.run(job)).toMatchObject({ succeeded: true });
    const helper = engine.creations.find(({ name }) => name === SELF_UPDATE.helperName)!.specification;
    expect(helper.HostConfig).toMatchObject({
      Binds: [`${HOST_SOCKET}:/var/run/docker.sock`, `${SELF_UPDATE.runnerVolume}:/data`],
      GroupAdd: [String(statSync(engine.socketPath).gid)],
    });
  });
});

describe("private registries a runner is allowed", () => {
  let engine: FakeDockerEngine, root: string;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    root = mkdtempSync(join(tmpdir(), "autoheal-registries-"));
  });
  afterEach(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("pulls a covered image with the credential the control plane allowed, and others with none", async () => {
    const runtime = await createRuntime(
      loadRunnerConfig(
        { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
        join(root, "no-join"),
      ),
    );
    expect(runtime.registries.allowed).toEqual([]);

    // What the answer to its heartbeat carries.
    runtime.registries.allowed = [
      { registry: "ghcr.io", repository: "owner/app", username: "owner", password: "a-token" },
    ];
    await runtime.docker.pull("ghcr.io/owner/app:2");
    await runtime.docker.pull("ghcr.io/someone/else:2");
    await runtime.docker.pull("nginx:1.27");

    expect(engine.pullCredentials.get("ghcr.io/owner/app:2")).toEqual({
      username: "owner",
      password: "a-token",
      serveraddress: "ghcr.io",
    });
    expect(engine.pullCredentials.has("ghcr.io/someone/else:2")).toBe(false);
    expect(engine.pullCredentials.has("nginx:1.27")).toBe(false);
  });

  it("stops using a credential the control plane no longer allows", async () => {
    const runtime = await createRuntime(
      loadRunnerConfig(
        { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
        join(root, "no-join"),
      ),
    );
    runtime.registries.allowed = [
      { registry: "ghcr.io", repository: "owner/app", username: "owner", password: "a-token" },
    ];
    await runtime.docker.pull("ghcr.io/owner/app:2");

    runtime.registries.allowed = [];
    await runtime.docker.pull("ghcr.io/owner/app:3");

    expect(engine.pullCredentials.has("ghcr.io/owner/app:2")).toBe(true);
    expect(engine.pullCredentials.has("ghcr.io/owner/app:3")).toBe(false);
  });
});

describe("Docker's event stream, once it falls silent", () => {
  // Looks at the container listing this often, where a runner looks every 30 s.
  const LOOK_EVERY = 50;
  let engine: FakeDockerEngine, root: string;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    engine.add(exitedContainer("paperless", { State: { Status: "running", Running: true, ExitCode: 0 } }));
    root = mkdtempSync(join(tmpdir(), "autoheal-silent-events-"));
  });
  afterEach(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  // A runner of its own, following the stream until the test is done with it.
  async function following() {
    const runtime = await createRuntime(
      loadRunnerConfig(
        { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
        join(root, "no-join"),
      ),
    );
    const caughtUp = vi.spyOn(runtime.watcher, "catchUp");
    const stopping = new AbortController();
    const listedBefore = engine.listings;
    const watching = watchEvents(runtime, stopping.signal, LOOK_EVERY);
    // Caught up on connecting, and a first look at the listing taken.
    await vi.waitFor(() => expect(engine.listings).toBeGreaterThanOrEqual(listedBefore + 2));
    const stop = async () => {
      stopping.abort();
      await watching;
      runtime.watcher.stop();
      await Promise.all([runtime.watcher.settled(), runtime.lifecycle.settled()]);
      clearTimeout(runtime.reportTimer ?? undefined);
    };
    return { caughtUp, stop };
  }
  const dies = (diedAt: number) =>
    engine.add(
      exitedContainer("paperless", {
        State: { Status: "exited", Running: false, ExitCode: 1, FinishedAt: new Date(diedAt).toISOString() },
      }),
    );

  it("connects again when a container went down and the stream said nothing, catching up from its last word", async () => {
    const { caughtUp, stop } = await following();
    const diedAt = Date.now();
    dies(diedAt);

    await vi.waitFor(() => expect(caughtUp).toHaveBeenCalledTimes(2), { timeout: 5_000 });
    expect(engine.eventStreamsOpened).toBe(2);
    const [snapshots, , since] = caughtUp.mock.calls[1]!;
    expect(snapshots.find((snapshot) => snapshot.name === "paperless")).toMatchObject({ state: "exited" });
    // From when it last knew the stream worked, not from when it noticed: the container went down in between.
    expect(since).toBeLessThanOrEqual(diedAt);
    await stop();
  });

  it("keeps a stream that is only quiet, and one that tells of the container going down", async () => {
    const { caughtUp, stop } = await following();
    const quiet = engine.listings;
    await vi.waitFor(() => expect(engine.listings).toBeGreaterThanOrEqual(quiet + 3));
    dies(Date.now());
    engine.emit({ Type: "container", Action: "die", Actor: { Attributes: { name: "paperless" } } });
    const looked = engine.listings;
    await vi.waitFor(() => expect(engine.listings).toBeGreaterThanOrEqual(looked + 4));

    expect(engine.eventStreamsOpened).toBe(1);
    expect(caughtUp).toHaveBeenCalledTimes(1);
    await stop();
  });
});

describe("a runner whose clock is off from the control plane's", () => {
  const TEN_MINUTES = 10 * 60 * 1000;
  let engine: FakeDockerEngine, root: string, server: Server | null;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    engine.add(exitedContainer("paperless", { State: { Status: "running", Running: true, ExitCode: 0 } }));
    root = mkdtempSync(join(tmpdir(), "autoheal-clock-off-"));
    server = null;
  });
  afterEach(async () => {
    server?.closeAllConnections();
    server?.close();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("keeps automatic recovery paused, still takes the rest of every answer, and says how far off it is", async () => {
    const material = ownCertificate(join(root, "tls"), ["127.0.0.1"], Date.now()).material;
    const heartbeats: Heartbeat[] = [];
    const receivedAt: number[] = [];
    const settings = {
      publicBaseUrl: "https://autoheal.example.test",
      ollama: { url: "https://ollama.example.test", model: "qwen3:4b-instruct", contextTokens: 16_384 },
    };
    // A control plane whose clock is ten minutes behind this runner's.
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      if (request.url === RUNNER_ROUTES.containerAccess) return;
      void buffer(request).then((body) => {
        if (request.url === RUNNER_ROUTES.heartbeat) {
          heartbeats.push(JSON.parse(String(body)));
          receivedAt.push(Date.now());
        }
        const maintenance = { generation: 1, observedAt: Date.now() - TEN_MINUTES, windows: [] };
        const answers: Record<string, unknown> = {
          [RUNNER_ROUTES.heartbeat]: { ...settings, control: { maintenance } },
          [RUNNER_ROUTES.work]: { items: [], jobs: [] },
        };
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(answers[request.url ?? ""] ?? {}));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const runtime = await createRuntime({
      ...loadRunnerConfig(
        { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
        join(root, "no-join"),
      ),
      controlPlane: { url, token: "fixture", pin: material.pin },
    });
    const stop = await startRunner(runtime);
    await vi.waitFor(() => expect(runtime.fromControlPlane).not.toBeNull(), { timeout: 5_000 });
    // A container that changes is reported at once: a report after the first answer.
    await engine.waitForEventStream();
    engine.emit({ Type: "container", Action: "start", Actor: { Attributes: { name: "paperless" } } });
    await vi.waitFor(() => expect(heartbeats.some((heartbeat) => heartbeat.host === null)).toBe(true), {
      timeout: 5_000,
    });
    await stop();

    // Its full reports carry its own clock as they leave, which the control plane sets against its own; a report of
    // its containers alone carries none.
    expect(Math.abs(heartbeats[0]!.hostClock! - receivedAt[0]!)).toBeLessThan(5_000);
    for (const report of heartbeats) expect(report.hostClock === undefined).toBe(report.host === null);
    expect(runtime.fromControlPlane).toMatchObject(settings);
    expect(runtime.reachingControlPlane).toBe(true);
    expect(runtime.maintenance!.held("paperless")).toBe(true);
    expect(heartbeats[0]!.clockSkewSeconds).toBeUndefined();
    expect(Math.abs(heartbeats.at(-1)!.clockSkewSeconds! - TEN_MINUTES / 1000)).toBeLessThanOrEqual(1);
  });

  // Within the minute that healing goes on with, and the first answer it hears: it has none before to go by.
  it.each([
    { off: "behind", aheadSeconds: -45 },
    { off: "ahead of", aheadSeconds: 45 },
  ])(
    "counts the restarts since an admin's reset and none before, that clock $off its own",
    async ({ aheadSeconds }) => {
      const SECOND = 1000;
      const savedAt = Date.now() / SECOND;
      const saved = {
        version: 1,
        revision: 0,
        bootId: "an-earlier-boot",
        savedAt,
        uptime: 0,
        uncertainAt: null,
        entries: [{ name: "paperless", killed: null, handled: null, restarts: [savedAt - 40, savedAt - 10] }],
      };
      engine.volumes.set("autoheal-guard-0", {
        Name: "autoheal-guard-0",
        Labels: { "autoheal.guard.state": "1", "autoheal.guard.record": JSON.stringify(saved) },
      });
      const runtime = await createRuntime({
        ...loadRunnerConfig(
          { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
          join(root, "no-join"),
        ),
        controlPlane: { url: "https://localhost:1", token: "fixture", pin: null },
      });
      expect(runtime.guard.restartsUsed()).toEqual({ paperless: 2 });
      const controlPlaneNow = () => Date.now() + aheadSeconds * SECOND;
      const resetAt = controlPlaneNow() - 25 * SECOND;
      vi.spyOn(runtime.controlPlane!, "heartbeat").mockImplementation(async () => ({
        publicBaseUrl: "https://autoheal.example.test",
        ollama: { url: "https://ollama.example.test", model: "qwen3:4b-instruct", contextTokens: 16_384 },
        control: {
          maintenance: { generation: 1, observedAt: controlPlaneNow(), windows: [] },
          restartByDefault: true,
          restart: {},
          clearBuildCache: false,
          restartsResetAt: { paperless: resetAt },
        },
      }));

      const stop = await startRunner(runtime);
      await vi.waitFor(() => expect(runtime.fromControlPlane).not.toBeNull(), { timeout: 5_000 });

      expect(runtime.guard.restartsUsed()).toEqual({ paperless: 1 });
      await stop();
    },
  );
});

describe("a runner whose Docker cannot list its containers for a moment", () => {
  let engine: FakeDockerEngine, root: string, server: Server | null;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    engine.add(exitedContainer("paperless", { State: { Status: "running", Running: true, ExitCode: 0 } }));
    root = mkdtempSync(join(tmpdir(), "autoheal-stale-list-"));
    server = null;
  });
  afterEach(async () => {
    server?.closeAllConnections();
    server?.close();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("sends the last list it had, saying so, and says no more once Docker answers again", async () => {
    const material = ownCertificate(join(root, "tls"), ["127.0.0.1"], Date.now()).material;
    const heartbeats: Heartbeat[] = [];
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      if (request.url === RUNNER_ROUTES.containerAccess) return;
      void buffer(request).then((body) => {
        if (request.url === RUNNER_ROUTES.heartbeat) heartbeats.push(JSON.parse(String(body)));
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(request.url === RUNNER_ROUTES.work ? { items: [], jobs: [] } : {}));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const runtime = await createRuntime({
      ...loadRunnerConfig(
        { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
        join(root, "no-join"),
      ),
      controlPlane: { url, token: "fixture", pin: material.pin },
    });
    const stop = await startRunner(runtime);
    await vi.waitFor(() => expect(heartbeats.length).toBeGreaterThan(0), { timeout: 5_000 });
    await engine.waitForEventStream();
    // A container that changes is reported at once.
    const changes = () =>
      engine.emit({ Type: "container", Action: "start", Actor: { Attributes: { name: "paperless" } } });

    // Which report is which is told by what each says: one that Docker's events reach the runner may come between.
    const saysStale = (heartbeat: Heartbeat) => heartbeat.containersStale === true;
    engine.failListings = true;
    changes();
    await vi.waitFor(() => expect(heartbeats.some(saysStale)).toBe(true), { timeout: 5_000 });
    engine.failListings = false;
    changes();
    await vi.waitFor(() => expect(saysStale(heartbeats.at(-1)!)).toBe(false), { timeout: 5_000 });
    await stop();

    const fresh = heartbeats[0]!;
    const stale = heartbeats.find(saysStale)!;
    const again = heartbeats.at(-1)!;
    expect(fresh.containersStale).toBeUndefined();
    expect(fresh.containers.map((container) => container.name)).toEqual(["paperless"]);
    expect(stale).toMatchObject({ containersStale: true, containers: fresh.containers });
    expect(again.containersStale).toBeUndefined();
  });
});

describe("a runner on its own whose safety state could not be saved", () => {
  let engine: FakeDockerEngine, root: string;

  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    root = mkdtempSync(join(tmpdir(), "autoheal-app-alone-"));
    // The heartbeat's timer alone: the engine answers over a real socket.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("tries again at its next heartbeat, though there is no control plane to send one to", async () => {
    const runtime = await createRuntime(
      loadRunnerConfig(
        { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
        join(root, "no-join"),
      ),
    );
    const stop = await startRunner(runtime);
    // Docker takes each volume and then does not have it, as with its disk full.
    const diskFull = vi.spyOn(engine.volumes, "set").mockReturnValue(engine.volumes);
    runtime.guard.noteKill("paperless");
    await runtime.guard.persisted().catch(() => undefined);
    expect(runtime.guard.recoveryHold()).toMatchObject({ reason: RECOVERY_HOLD.saveFailed });

    diskFull.mockRestore();
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MILLISECONDS);

    // What is left is the first hour of a runner that had no saved state.
    await vi.waitFor(() => expect(runtime.guard.recoveryHold()).toMatchObject({ reason: RECOVERY_HOLD.noSavedState }));
    await stop();
  });
});

describe("a runner with no Docker, stopped while work is on its way", () => {
  const JOB = randomUUID();
  let root: string, server: Server | null;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "autoheal-system-only-"));
    server = null;
  });
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    rmSync(root, { recursive: true, force: true });
  });

  // A dashboard whose first answer to a poll waits until `polled` is let go, and whose taking of each result waits
  // until `taken` is: what the runner asked, and the results it sent, in order.
  async function dashboard(jobs: object[]) {
    const material = ownCertificate(join(root, "tls"), ["127.0.0.1"], Date.now()).material;
    const gate = () => {
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { open, opened };
    };
    const polled = gate();
    const taken = gate();
    const asked = gate();
    const polls: number[] = [];
    const results: string[] = [];
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      if (request.url === RUNNER_ROUTES.containerAccess) return;
      void buffer(request).then(async () => {
        const json = (body: object) => {
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(body));
        };
        if (request.url === RUNNER_ROUTES.work) {
          polls.push(polls.length);
          if (polls.length > 1) return json({ items: [], jobs: [] });
          asked.open();
          await polled.opened;
          return json({ items: [], jobs });
        }
        if (request.url === RUNNER_ROUTES.resultDelivery) return json({ version: 1 });
        if (request.url?.endsWith("/result")) {
          results.push(request.url);
          await taken.opened;
          response.statusCode = 204;
          return response.end();
        }
        return json({});
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    return { connection: { url, token: "fixture", pin: material.pin }, polled, taken, asked, polls, results };
  }
  const configWith = (connection: object) => ({
    ...loadRunnerConfig({ OLLAMA_URL: "https://localhost:1", HOST_ROOT: root }, join(root, "no-join")),
    controlPlane: connection as never,
  });
  const hostJob = { id: JOB, containerName: "", action: JOB_ACTION.checkPackages, requestedBy: "admin", packages: [] };

  it("runs and reports what a poll still out brings, refused or not, and takes no more, before it is done", async () => {
    const { connection, polled, taken, asked, polls, results } = await dashboard([
      hostJob,
      { id: randomUUID(), containerName: "paperless", action: JOB_ACTION.restart, requestedBy: "admin" },
    ]);
    const stop = startSystemOnlyRunner(configWith(connection), {
      hostFiles: LOCAL_HOST_FILES,
      hostCommand: async () => "",
      packageUnits: null,
      hostShell: null,
    });
    await asked.opened;
    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    polled.open();

    await vi.waitFor(() => expect(results).toHaveLength(1), { timeout: 5_000 });
    expect(stopped).toBe(false);
    taken.open();
    await stopping;

    expect(results).toHaveLength(2);
    expect(results.filter((url) => url.includes(JOB))).toHaveLength(1);
    expect(polls).toHaveLength(1);
  });

  it("reports a refusal a poll still out brings, with no run behind it, before it is done", async () => {
    const restart = { id: randomUUID(), containerName: "paperless", action: JOB_ACTION.restart, requestedBy: "admin" };
    const { connection, polled, taken, asked, results } = await dashboard([restart]);
    taken.open();
    const stop = startSystemOnlyRunner(configWith(connection), {
      hostFiles: LOCAL_HOST_FILES,
      hostCommand: async () => "",
      packageUnits: null,
      hostShell: null,
    });
    await asked.opened;
    const stopping = stop();
    polled.open();
    await stopping;

    expect(results).toEqual([`/runner/v1/jobs/${restart.id}/result`]);
  });

  it("follows to its end a run its look for runs still going finds as it stops, and reports it", async () => {
    const { connection, taken, results } = await dashboard([]);
    let found!: () => void;
    const looked = new Promise<void>((resolve) => (found = resolve));
    let asked!: () => void;
    const looking = new Promise<void>((resolve) => (asked = resolve));
    const files: HostFiles = {
      ...LOCAL_HOST_FILES,
      exists: async () => true,
      modifiedAt: async () => Date.now(),
      list: async () => {
        asked();
        await looked;
        return [`${JOB}-check.log`];
      },
      readEnd: async (path) =>
        path.endsWith(".log")
          ? "== upgrade\n0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n== exit 0\n"
          : "success exited 0",
    };
    const stop = startSystemOnlyRunner(configWith(connection), {
      hostFiles: files,
      hostCommand: async () => "",
      packageUnits: async () => undefined as never,
      hostShell: null,
    });
    await looking;
    let stopped = false;
    const stopping = stop().then(() => (stopped = true));
    found();

    await vi.waitFor(() => expect(results).toHaveLength(1), { timeout: 5_000 });
    expect(results[0]).toContain(JOB);
    expect(stopped).toBe(false);
    taken.open();
    await stopping;
    expect(results).toHaveLength(1);
  });

  it("takes no more work once stopping, though a poll was sending earlier results when it began", async () => {
    const restart = { id: randomUUID(), containerName: "paperless", action: JOB_ACTION.restart, requestedBy: "admin" };
    const { connection, polled, taken, polls, results } = await dashboard([restart]);
    polled.open();
    const stop = startSystemOnlyRunner(configWith(connection), {
      hostFiles: LOCAL_HOST_FILES,
      hostCommand: async () => "",
      packageUnits: null,
      hostShell: null,
    });
    // The next poll sends the refusal the first brought, before it asks for more.
    await vi.waitFor(() => expect(results).toHaveLength(1), { timeout: 5_000 });
    const stopping = stop();
    taken.open();
    await stopping;

    expect(polls).toHaveLength(1);
    expect(results).toHaveLength(1);
  });
});

describe("a heartbeat too large for the runner API", () => {
  const LIMIT = 1024 * 1024;
  const bulk = (characters: number) => "x".repeat(characters);
  const base = heartbeatWith({ containers: [containerSnapshot({ name: "paperless" })] });

  it("goes as it is while it fits", () => {
    expect(fitted(base, LIMIT)).toBe(base);
  });

  it("leaves out the least needed first, only what it carries, until it fits, and says what", () => {
    const oversized = {
      ...base,
      topology: { filler: bulk(LIMIT) } as never,
      networks: [{ filler: bulk(LIMIT / 2) }] as never,
      volumes: [{ filler: bulk(LIMIT / 2) }] as never,
    };
    const sent = fitted(oversized, LIMIT);
    expect(sent.trimmed).toEqual(["topology", "networks"]);
    expect(sent.topology).toBeUndefined();
    expect(sent.networks).toBeUndefined();
    expect(sent.volumes).toEqual(oversized.volumes);
    expect(sent.containers).toEqual(base.containers);
    expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThanOrEqual(LIMIT);
  });

  it("keeps its containers whatever else goes, its system facts last", () => {
    const sent = fitted({ ...base, volumes: [{ filler: bulk(2 * LIMIT) }] as never }, LIMIT);
    expect(sent.trimmed).toEqual(["volumes"]);
    expect(sent.host).toEqual(base.host);
    // Its containers stay while leaving out everything else makes it fit.
    const containers = Array.from({ length: 3 }, (_, index) => containerSnapshot({ name: `app-${index}` }));
    const crowded = { ...base, containers, volumes: [{ filler: bulk(LIMIT) }] as never };
    const room = Buffer.byteLength(JSON.stringify({ ...base, containers, host: null, trimmed: ["volumes", "host"] }));
    const kept = fitted(crowded, room);
    expect(kept.trimmed).toEqual(["volumes", "host"]);
    expect(kept.host).toBeNull();
    expect(kept.containers).toEqual(containers);
    expect(kept.containersStale).toBeUndefined();
  });

  // FIX-235: a report the control plane would refuse unread is never sent as it is.
  describe("where its containers alone are too much", () => {
    const published = Array.from({ length: 64 }, (_, index) => ({
      published: 20_000 + index,
      target: 10_000 + index,
      protocol: "tcp" as const,
    }));
    const hostWith = (count: number) =>
      heartbeatWith({
        containers: Array.from({ length: count }, (_, index) =>
          containerSnapshot({ name: `app-${String(index).padStart(4, "0")}`, ports: published }),
        ),
      });
    const bytesOf = (report: Heartbeat) => Buffer.byteLength(JSON.stringify(report));
    // The most of these containers a whole report holds, found by weighing.
    const most = (() => {
      let count = 1;
      while (bytesOf(hostWith(count + 1)) <= LIMIT) count += 1;
      return count;
    })();

    it("sends every container while the report fits to the byte, and says nothing is stale", () => {
      const atTheLimit = hostWith(most);
      expect(bytesOf(atTheLimit)).toBeLessThanOrEqual(LIMIT);
      expect(fitted(atTheLimit, LIMIT)).toBe(atTheLimit);
      // One byte less room than it weighs: what else it carries goes first, its containers stay whole.
      const sent = fitted(atTheLimit, bytesOf(atTheLimit) - 1);
      expect(sent.containers).toHaveLength(most);
      expect(sent.containersStale).toBeUndefined();
      expect(bytesOf(sent)).toBeLessThan(bytesOf(atTheLimit));
    });

    it("sends none of them once they alone are past the limit: the report fits, and says its list is not current", () => {
      const alone = { ...hostWith(most + 40), host: null };
      expect(bytesOf(alone)).toBeGreaterThan(LIMIT);

      const sent = fitted(hostWith(most + 40), LIMIT);

      expect(bytesOf(sent)).toBeLessThanOrEqual(LIMIT);
      expect(sent).toMatchObject({ containers: [], containersStale: true, host: null });
      expect(sent.trimmed).toContain("host");
      // What the control plane reads it with still takes it.
      expect(heartbeatSchema.safeParse(JSON.parse(JSON.stringify(sent))).success).toBe(true);
    });

    it("sends nothing where even that does not fit, saying how large it is", () => {
      expect(() => fitted(base, 100)).toThrow(/was not sent/);
    });
  });
});

describe("a report made because containers changed", () => {
  let engine: FakeDockerEngine, root: string, server: Server | null;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    engine.add(exitedContainer("paperless", { State: { Status: "running", Running: true, ExitCode: 0 } }));
    root = mkdtempSync(join(tmpdir(), "autoheal-change-report-"));
    server = null;
  });
  afterEach(async () => {
    server?.closeAllConnections();
    server?.close();
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("carries the containers alone, the rest left to the full report as the dashboard keeps it", async () => {
    // How its last update went, as the helper left it: in the full report only.
    const FINISHED = "2026-11-09T16:35:50.123456789Z";
    engine.add(
      exitedContainer(SELF_UPDATE.helperName, {
        State: { Status: "exited", Running: false, ExitCode: 1, FinishedAt: FINISHED },
        Config: { Image: "ghcr.io/example/autoheal:1.2.0", Labels: { [SELF_UPDATE.label]: "1" } },
      }),
      `${SELF_UPDATE_TEXT.started}\n${SELF_UPDATE_TEXT.notHealthy}\n`,
    );
    const material = ownCertificate(join(root, "tls"), ["127.0.0.1"], Date.now()).material;
    const heartbeats: Heartbeat[] = [];
    server = createServer({ key: material.key, cert: material.certificate }, (request, response) => {
      if (request.url === RUNNER_ROUTES.containerAccess) return;
      void buffer(request).then((body) => {
        if (request.url === RUNNER_ROUTES.heartbeat) heartbeats.push(JSON.parse(String(body)));
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(request.url === RUNNER_ROUTES.work ? { items: [], jobs: [] } : {}));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const runtime = await createRuntime({
      ...loadRunnerConfig(
        { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
        join(root, "no-join"),
      ),
      controlPlane: { url, token: "fixture", pin: material.pin },
    });
    const stop = await startRunner(runtime);
    await vi.waitFor(() => expect(heartbeats.length).toBeGreaterThan(0), { timeout: 5_000 });
    await engine.waitForEventStream();
    engine.emit({ Type: "container", Action: "start", Actor: { Attributes: { name: "paperless" } } });
    await vi.waitFor(() => expect(heartbeats.length).toBeGreaterThan(1), { timeout: 5_000 });
    await stop();

    const [full, change] = heartbeats as [Heartbeat, Heartbeat];
    expect(full.volumes).toBeDefined();
    expect(full.unusedImages).toBeDefined();
    expect(full.runnerUpdate).toEqual({
      state: RUNNER_UPDATE_REPORT.state.failed,
      finishedAt: Date.parse(FINISHED),
      message: SELF_UPDATE_TEXT.notHealthy,
    });
    expect(full.containers.map((container) => container.name)).not.toContain(SELF_UPDATE.helperName);
    expect(change.containers.map((container) => container.name)).toEqual(["paperless"]);
    expect(change).toMatchObject({ host: null });
    for (const part of ["volumes", "unusedImages", "networks", "topology", "stackDrift", "runnerUpdate"] as const) {
      expect(change[part]).toBeUndefined();
    }
  });
});

describe("a runner starting where an earlier one stopped mid-shell", () => {
  let engine: FakeDockerEngine, root: string;
  beforeEach(async () => {
    engine = await FakeDockerEngine.start();
    root = mkdtempSync(join(tmpdir(), "autoheal-left-helpers-"));
  });
  afterEach(async () => {
    await engine.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("removes the privileged helper that runner left before it starts anything", async () => {
    const left = exitedContainer(`${HOST_TERMINAL_HELPER.containerPrefix}left`, {
      Config: {
        Image: "sha256:autoheal",
        Tty: false,
        Env: [],
        Labels: { [HOST_TERMINAL_HELPER.label]: HOST_TERMINAL_HELPER.labelValue },
      },
    });
    engine.add({ ...left, State: { ...left.State, Status: "running", Running: true } });
    engine.add(exitedContainer("paperless"));
    const runtime = await createRuntime(
      loadRunnerConfig(
        { OLLAMA_URL: "https://localhost:1", DOCKER_SOCKET_PATH: engine.socketPath, HOST_ROOT: root },
        join(root, "no-join"),
      ),
    );
    const stop = await startRunner(runtime);
    await stop();
    const removed = engine.removals.map((removal) => removal.split("?")[0]);
    expect(removed).toContain(`${HOST_TERMINAL_HELPER.containerPrefix}left`);
    expect(removed).not.toContain("paperless");
  });
});

// FIX-255: the heartbeat says a full result journal holds every action, beside the guard's own holds.
it("reports a full result journal as a hold until room is made", async () => {
  const results = new ResultJournal(null, 1);
  expect(resultsHold(results)).toBeNull();
  expect(await results.reserve("handled", "alder", "alder")).toBe(true);
  expect(resultsHold(results)).toEqual({ reason: RECOVERY_HOLD.resultsFull, until: null });
});
