import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeOllama } from "../../../test/fakes/fake-ollama.js";
import {
  runnerTokenOf,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import {
  API_ROUTES,
  apiPath,
  type EnrolledHostView,
  type ResourceAdviceView,
  type TaskSummaryView,
} from "../../shared/api.js";
import {
  BYTES_PER_MEBIBYTE,
  METRICS_FRESH_MILLISECONDS,
  METRICS_INTERVAL_MILLISECONDS,
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_MINUTE,
  RESOURCE_ADVICE,
} from "../../shared/constants.js";
import { TREND } from "../../shared/metric-trends.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";
import { containerUsage, heartbeatWith, containerSnapshot } from "../../../test/support/inventory.js";
import type { ContainerUsageView } from "../../shared/api.js";
import { memoryAdvice, throttleAdvice } from "./resource-advisor.js";

const MEBIBYTES = (count: number) => count * BYTES_PER_MEBIBYTE;

describe("a memory limit from what a container used", () => {
  it("suggests the p99 of its five-minute means with headroom, rounded up, once a day of readings is in", () => {
    // A week of readings: most near 1.2 GiB, and one in two hundred near 1.9 GiB.
    const week = Array.from({ length: 2016 }, (_each, index) =>
      index % 200 === 0 ? MEBIBYTES(1900 + (index % 7)) : MEBIBYTES(1200 + (index % 50)),
    );
    const advice = memoryAdvice(week)!;
    expect(advice.buckets).toBe(2016);
    expect(advice.percentileBytes).toBe(MEBIBYTES(1249));
    const withHeadroom = advice.percentileBytes * RESOURCE_ADVICE.headroom;
    expect(advice.suggestedBytes).toBeGreaterThanOrEqual(withHeadroom);
    expect(advice.suggestedBytes).toBeLessThanOrEqual(withHeadroom * 1.1);
    expect(advice.suggestedBytes % RESOURCE_ADVICE.roundingBytes).toBe(0);

    expect(memoryAdvice(week.slice(0, RESOURCE_ADVICE.minimumBuckets - 1))).toBeNull();
  });
});

describe("a CPU limit that holds a container back", () => {
  const NOW = 1_800_000_000_000;
  // Readings every five seconds over the last `minutes`, each with this limit and throttled this much.
  const readings = (minutes: number, cpuLimitCores: number | null, throttledPercent: number | null) =>
    Array.from({ length: (minutes * MILLISECONDS_PER_MINUTE) / METRICS_INTERVAL_MILLISECONDS + 1 }, (_each, index) => {
      const { name: _name, ...usage } = containerUsage({ cpuLimitCores, throttledPercent });
      return { ...usage, at: NOW - index * METRICS_INTERVAL_MILLISECONDS } satisfies ContainerUsageView;
    }).toReversed();

  it("says its limit, how much of a quarter of an hour it was held back, and a step up to try", () => {
    expect(throttleAdvice(readings(15, 0.5, 40), NOW)).toEqual({
      limitCores: 0.5,
      throttledPercent: 40,
      suggestedCores: 0.75,
    });
    // Rounded up to a quarter of a CPU, never down to the limit it has.
    expect(throttleAdvice(readings(15, 0.7, 90), NOW)?.suggestedCores).toBe(1.25);
    // Half an hour of history is judged on its last quarter only.
    const calmLately = [...readings(30, 0.5, 90).slice(0, 180), ...readings(15, 0.5, 5)];
    expect(throttleAdvice(calmLately, NOW)).toBeNull();
  });

  it("is at its mark from a quarter of the time, and not below it", () => {
    expect(throttleAdvice(readings(15, 0.5, RESOURCE_ADVICE.throttle.percent), NOW)).not.toBeNull();
    expect(throttleAdvice(readings(15, 0.5, RESOURCE_ADVICE.throttle.percent - 1), NOW)).toBeNull();
    expect(throttleAdvice(readings(15, 0.5, 10), NOW)).toBeNull();
  });

  it("waits for readings over most of the quarter of an hour", () => {
    expect(throttleAdvice(readings(5, 0.5, 40), NOW)).toBeNull();
    expect(throttleAdvice(readings(11, 0.5, 40), NOW)).toBeNull();
    expect(throttleAdvice(readings(12, 0.5, 40), NOW)).not.toBeNull();
    expect(throttleAdvice([], NOW)).toBeNull();
  });

  it("says nothing of a container with no limit, or one that had none for part of the time", () => {
    expect(throttleAdvice(readings(15, null, null), NOW)).toBeNull();
    const limitedLately = [...readings(15, null, null).slice(0, 90), ...readings(7, 0.5, 80)];
    expect(throttleAdvice(limitedLately, NOW)).toBeNull();
  });
});

describe("the resource advisor", () => {
  let ollama: FakeOllama;
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let hostId: string;
  let token: string;

  beforeEach(async () => {
    ollama = await FakeOllama.start();
    ollama.handler = () => ({ status: 500, body: {} });
    controlPlane = await startTestControlPlane({ ollamaUrl: ollama.url() });
    admin = (await fullySignedInAdmin(controlPlane)).client;
    const enrolled = (await admin.post(API_ROUTES.hosts, { label: "Alder" })).json<EnrolledHostView>();
    hostId = enrolled.host.id;
    token = runnerTokenOf(enrolled);
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
    await ollama.close();
  });

  const failed = (container: string, daysAgo: number, trigger = "oom") =>
    controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.incidents,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        detectedAt: controlPlane.clock.now - daysAgo * MILLISECONDS_PER_DAY,
        report: {
          containerName: container,
          image: `${container}:16`,
          trigger,
          stateSummary: "status=exited exit_code=137 oom_killed=true",
          healthOutputs: [],
          knownContainers: [container],
          protectedContainers: [],
          logs: "",
        },
      },
    });
  const openTasks = async () => (await admin.get(API_ROUTES.tasks)).json<TaskSummaryView[]>().map((task) => task.title);
  const OOM_LOOP = "pg ran out of memory 3 times in 7 days on Alder";

  // A day of five-minute memory means for pg, as the rollups keep them.
  function rememberMemory(megabytes: number) {
    const sqlite = controlPlane.services.databaseHandle.sqlite;
    sqlite
      .prepare(
        "INSERT INTO metric_series (id, host_id, container_name, identity, last_at, state_json) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run("pg-series", hostId, "pg", "pg-identity", controlPlane.clock.now, "{}");
    const insert = sqlite.prepare(
      "INSERT INTO metric_rollups (series_id, at, identity, excluded, cpu, memory, io, cpu_samples, memory_samples, io_samples) VALUES (?, ?, ?, ?, NULL, ?, NULL, 0, 60, 0)",
    );
    for (let bucket = 0; bucket < RESOURCE_ADVICE.minimumBuckets; bucket += 1) {
      insert.run("pg-series", controlPlane.clock.now - bucket * TREND.interval, "pg-identity", 0, MEBIBYTES(megabytes));
    }
    // Maintenance is left out, however high, and so is what came before the window.
    insert.run("pg-series", controlPlane.clock.now - 1, "pg-identity", 1, MEBIBYTES(9000));
    insert.run("pg-series", controlPlane.clock.now - 8 * MILLISECONDS_PER_DAY, "pg-identity", 0, MEBIBYTES(9000));
  }

  it("opens a task once a container ran out of memory three times in a week, with the limit its readings suggest", async () => {
    rememberMemory(800);
    // Before any pass has swept old readings away, the advice already reads only the window's.
    const before = (
      await admin.get(apiPath(API_ROUTES.containerResourceAdvice, { hostId, containerName: "pg" }))
    ).json<ResourceAdviceView>();
    expect(before.memory?.buckets).toBe(RESOURCE_ADVICE.minimumBuckets);
    for (const days of [10, 6, 3]) expect((await failed("pg", days)).statusCode).toBe(200);
    // Crashes are not running out of memory.
    for (const days of [5, 4]) expect((await failed("pg", days, "die")).statusCode).toBe(200);
    await controlPlane.services.detectorService.run();
    // Two in the week, the third ten days ago: no task yet.
    expect((await openTasks()).some((title) => title.includes("times in 7 days"))).toBe(false);

    expect((await failed("pg", 1)).statusCode).toBe(200);
    await controlPlane.services.detectorService.run();
    expect(await openTasks()).toContain(OOM_LOOP);
    const [task] = (await admin.get(API_ROUTES.tasks))
      .json<TaskSummaryView[]>()
      .filter((each) => each.title === OOM_LOOP);
    expect(task).toMatchObject({ priority: "high" });
    const detail = (await admin.get(apiPath(API_ROUTES.task, { taskId: task!.id }))).json<{ description: string }>();
    expect(detail.description).toContain("a limit of 1.1 GB (mem_limit: 1024m) leaves room");

    const advice = (
      await admin.get(apiPath(API_ROUTES.containerResourceAdvice, { hostId, containerName: "pg" }))
    ).json<ResourceAdviceView>();
    expect(advice).toEqual({
      memory: { percentileBytes: MEBIBYTES(800), suggestedBytes: MEBIBYTES(1024), buckets: 288 },
      oomKills: 3,
      cpu: null,
    });

    // A week later the kills have aged out of the window, and the task closes by itself. The session has expired by
    // then, so the open tasks are asked of the service.
    const oomLoopKey = `oom-loop:${hostId}:pg`;
    expect(controlPlane.services.tasksService.openDetectorKeys()).toContain(oomLoopKey);
    controlPlane.clock.now += 7 * MILLISECONDS_PER_DAY;
    await controlPlane.services.detectorService.run();
    expect(controlPlane.services.tasksService.openDetectorKeys()).not.toContain(oomLoopKey);
  });

  it("waits for a day of readings before suggesting a limit", async () => {
    const advice = (
      await admin.get(apiPath(API_ROUTES.containerResourceAdvice, { hostId, containerName: "pg" }))
    ).json<ResourceAdviceView>();
    expect(advice).toEqual({ memory: null, oomKills: 0, cpu: null });
  });

  describe("with a container its CPU limit holds back", () => {
    const HELD_BACK = "burn on Alder is held back by its CPU limit";
    // How often the detectors look, as they do in a running dashboard.
    const HALF_A_MINUTE = MILLISECONDS_PER_MINUTE / 2;
    const cpuLimitKey = () => `cpu-limit:${hostId}:burn`;
    const runner = (url: string, payload: object) =>
      controlPlane.runnerApp.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload });
    // A reading as often as still counts as fresh, for so many minutes, the host reporting itself as it does: fewer
    // than a runner sends, which the runner API would count as too many from one test.
    const readFor = async (minutes: number, containers: ReturnType<typeof containerUsage>[]) => {
      const beat = heartbeatWith({
        dryRun: false,
        containers: containers.map(({ name }) => containerSnapshot({ name })),
      });
      for (let passed = 0; passed <= minutes * MILLISECONDS_PER_MINUTE; passed += METRICS_FRESH_MILLISECONDS) {
        if (passed % MILLISECONDS_PER_MINUTE === 0)
          expect((await runner(RUNNER_ROUTES.heartbeat, beat)).statusCode).toBe(200);
        const sent = await runner(RUNNER_ROUTES.metrics, { host: null, containers });
        expect(sent.statusCode).toBeLessThan(300);
        controlPlane.clock.now += METRICS_FRESH_MILLISECONDS;
      }
      controlPlane.clock.now -= METRICS_FRESH_MILLISECONDS;
    };
    const burn = containerUsage({ name: "burn", cpuLimitCores: 0.25, throttledPercent: 96 });
    const calm = containerUsage({ name: "calm", cpuLimitCores: 2, throttledPercent: 0 });
    const openKeys = () => controlPlane.services.tasksService.openDetectorKeys();

    it("opens a low task once it was held back for a quarter of an hour, and says it in its advice", async () => {
      await readFor(10, [burn, calm]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).not.toContain(cpuLimitKey());

      await readFor(6, [burn, calm]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).toContain(cpuLimitKey());
      expect(openKeys()).not.toContain(`cpu-limit:${hostId}:calm`);
      const [task] = (await admin.get(API_ROUTES.tasks))
        .json<TaskSummaryView[]>()
        .filter((each) => each.title === HELD_BACK);
      expect(task).toMatchObject({ priority: "low" });
      const detail = (await admin.get(apiPath(API_ROUTES.task, { taskId: task!.id }))).json<{ description: string }>();
      expect(detail.description).toContain("its limit of 0.25 CPUs held it back 96% of the time");
      expect(detail.description).toContain("Try 0.5 CPUs (cpus: 0.5)");
      const advice = (
        await admin.get(apiPath(API_ROUTES.containerResourceAdvice, { hostId, containerName: "burn" }))
      ).json<ResourceAdviceView>();
      expect(advice.cpu).toEqual({ limitCores: 0.25, throttledPercent: 96, suggestedCores: 0.5 });
    });

    it("closes once the container is gone, or its limit no longer holds it back", async () => {
      await readFor(16, [burn]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).toContain(cpuLimitKey());
      // Gone: the host still reports, without it.
      await readFor(1, [calm]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).not.toContain(cpuLimitKey());

      await readFor(16, [burn]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).toContain(cpuLimitKey());
      await readFor(16, [{ ...burn, cpuLimitCores: 1, throttledPercent: 2 }]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).not.toContain(cpuLimitKey());
    });

    it("keeps the task through a gap in readings, looked at every half minute for longer than the window", async () => {
      await readFor(16, [burn]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).toContain(cpuLimitKey());
      for (let passed = 0; passed <= 16 * MILLISECONDS_PER_MINUTE; passed += HALF_A_MINUTE) {
        controlPlane.clock.now += HALF_A_MINUTE;
        await controlPlane.services.detectorService.run();
        expect(openKeys()).toContain(cpuLimitKey());
      }
    });

    it("closes after such a gap only once fresh readings reach back far enough to say it is no longer held back", async () => {
      await readFor(16, [burn]);
      await controlPlane.services.detectorService.run();
      controlPlane.clock.now += 20 * MILLISECONDS_PER_MINUTE;
      const easy = { ...burn, cpuLimitCores: 1, throttledPercent: 2 };

      await readFor(1, [easy]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).toContain(cpuLimitKey());

      await readFor(12, [easy]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).not.toContain(cpuLimitKey());
    });

    it("keeps the task while its host sends no readings: silence says nothing of the container", async () => {
      await readFor(16, [burn]);
      await controlPlane.services.detectorService.run();
      expect(openKeys()).toContain(cpuLimitKey());
      controlPlane.clock.now += 60 * MILLISECONDS_PER_MINUTE;
      await controlPlane.services.detectorService.run();
      expect(openKeys()).toContain(cpuLimitKey());
    });
  });
});
