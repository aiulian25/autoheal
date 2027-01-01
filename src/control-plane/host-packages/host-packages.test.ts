import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startTestControlPlane,
  runnerTokenOf,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { containerSnapshot, heartbeatWith, hostHealth, hostMetrics } from "../../../test/support/inventory.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import {
  API_ROUTES,
  apiPath,
  countPackages,
  type EnrolledHostView,
  type HostPackageSummaryView,
  type HostPackagesView,
  type HostUpdateSettingsView,
  type JobView,
  type TaskDetailView,
  type TaskSummaryView,
} from "../../shared/api.js";
import type { Heartbeat, PackageCheck, PackageFacts, WorkResponse } from "../../shared/protocol.js";
import {
  HOST_PACKAGE_OUTCOMES,
  LIVE_EVENT,
  HOST_HEALTH_STALE_AFTER_MILLISECONDS,
  HOST_PACKAGE_FIRST_CHECK_RETRY_MILLISECONDS,
  HOST_PACKAGE_QUIET_MILLISECONDS,
  HOST_SILENT_AFTER_MILLISECONDS,
  POWER,
  TASK_ABOUT,
  HOST_PACKAGE_ANSWER_MILLISECONDS,
  type PackageCheckEvery,
} from "../../shared/constants.js";
import { jobs, users } from "../database/schema.js";
import { DISTRIBUTION_LIFECYCLE } from "./distribution-lifecycle.js";
import { windowClosesAt, windowOpenedAt } from "./host-packages-service.js";
import { osUpdatesTaskKey } from "../tasks/detectors.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";

const BOOT = "8c2f3c1e-5b7a-4d36-9e0f-1a2b3c4d5e6f";
const NEXT_BOOT = "1d2e3f4a-5b6c-4d7e-8f9a-0b1c2d3e4f5a";
// How long a host says it has been up when it reports moments after a reboot.
const JUST_BOOTED_SECONDS = 20;
// 21 October 2026, 03:30 in London: inside the default window.
const IN_WINDOW = Date.UTC(2026, 9, 21, 2, 30);
// The next day's window, for a test whose clock starts at noon before it.
const IN_WINDOW_LATER = Date.UTC(2026, 9, 21, 2, 45);
// The same night an hour later: 03:30 by UTC, which a host is read in when its own zone is not known.
const IN_WINDOW_BY_UTC = Date.UTC(2026, 9, 21, 3, 30);
// As a runner on newer time-zone data may name one: nothing this machine has heard of.
const ZONE_NOT_KNOWN_HERE = "Mars/Jezero";

const facts = (overrides: Partial<PackageFacts> = {}): PackageFacts => ({
  setting: "apply",
  unsupported: null,
  unattendedUpgrades: false,
  rebootPackages: [],
  kernelWaiting: null,
  timeZone: "Europe/Lisbon",
  recentChanges: [],
  ...overrides,
});

const pending = (name: string, origin: string) => ({ name, installed: "1.0", candidate: "1.1", origins: [origin] });
const CHECK: PackageCheck = {
  refreshed: true,
  refreshProblem: null,
  needsRepair: false,
  upgradable: [
    pending("openssl", "Debian-Security:13/stable-security"),
    pending("curl", "Debian:13.1/stable"),
    pending("containerd.io", "Docker CE:trixie/stable"),
    pending("postgresql-17", "Debian:13.1/stable"),
    pending("linux-image-amd64", "Debian-Security:13/stable-security"),
  ],
  keptBack: [pending("systemd", "Debian:13.1/stable")],
  removable: [],
  rebootRequired: null,
};
const OLD_KERNEL = { name: "linux-image-6.12.48+deb13-amd64", installed: "6.12.48-1" };
const NOTHING: PackageCheck = { ...CHECK, upgradable: [], keptBack: [] };

describe("a host's own packages", () => {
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
    await report();
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  async function report(packages: Partial<PackageFacts> = {}, bootId = BOOT, uptimeSeconds = 86_400) {
    const response = await controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      payload: heartbeatWith({
        dryRun: false,
        host: hostHealth({ bootId, uptimeSeconds, packages: facts(packages) }),
      }),
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
  }
  const runner = (method: "GET" | "POST", url: string, payload?: object) =>
    controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const takeWork = async () => (await runner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().jobs;
  const answer = (jobId: string, result: object) => runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId }), result);
  const progress = async (jobId: string, output: string) =>
    (await runner("POST", apiPath(RUNNER_ROUTES.jobProgress, { jobId }), { output })).statusCode;
  const ask = (payload: object) => admin.post(apiPath(API_ROUTES.hostActions, { hostId }), payload);
  const view = async () => (await admin.get(apiPath(API_ROUTES.hostPackages, { hostId }))).json<HostPackagesView>();
  const openTasks = async () => (await admin.get(`${API_ROUTES.tasks}?status=open`)).json<TaskSummaryView[]>();
  const detect = () => controlPlane.services.detectorService.run();
  // A night later the admin's session has long expired: read what the dashboard would show directly.
  const nightlyComments = () => {
    const task = controlPlane.services.tasksService.openFor(osUpdatesTaskKey(hostId));
    return JSON.stringify(controlPlane.services.tasksService.detail(task!.id));
  };

  async function checked(check: PackageCheck = CHECK) {
    expect((await ask({ action: "check_packages" })).statusCode).toBe(200);
    const [job] = await takeWork();
    expect(job).toMatchObject({ action: "check_packages", containerName: "", packages: [] });
    expect(
      (await answer(job!.id, { succeeded: true, outcome: "Checked.", output: null, packages: check })).statusCode,
    ).toBe(204);
  }

  it("blocks both reboot paths, upgrade and removal until dpkg is verified", async () => {
    await report({ kernelWaiting: "7.0.0-56-generic" });
    await checked({ ...CHECK, needsRepair: true, affectedPackages: ["linux-modules-nvidia-580-7.0.0-56-generic"] });
    for (const request of [
      { action: "reboot" },
      { action: "reboot", onlyIfNeeded: true },
      { action: "upgrade_packages", packages: ["curl"] },
      { action: "autoremove_packages" },
    ]) {
      expect((await ask(request)).statusCode).toBe(409);
    }
    expect(await takeWork()).toEqual([]);
    await detect();
    expect((await openTasks()).filter((t) => t.title.includes("package repair"))).toHaveLength(1);
    await checked(NOTHING);
    await detect();
    expect((await openTasks()).some((t) => t.title.includes("package repair"))).toBe(false);
  });

  // FIX-258: a person told what is half-installed, and of which kernel, may still reboot; nothing else is let through.
  describe("a reboot while packages are half-installed", () => {
    const KERNEL_MODULE = "linux-modules-nvidia-580-7.0.0-56-generic";

    it("is refused first, naming the next boot's kernel's own package, then carried out once asked again", async () => {
      await report({ kernelWaiting: "7.0.0-56-generic" });
      await checked({ ...CHECK, needsRepair: true, affectedPackages: [KERNEL_MODULE, "alder-tools"] });

      const refused = await ask({ action: "reboot" });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toEqual({
        error: "package_unsafe",
        affectedPackages: [KERNEL_MODULE, "alder-tools"],
        bootKernel: "7.0.0-56-generic",
        ofBootKernel: [KERNEL_MODULE],
        unverified: false,
        rebootAnyway: true,
      });
      // A reminder's reboot, and an upgrade, are not let through so.
      expect((await ask({ action: "reboot", onlyIfNeeded: true, despiteHalfInstalled: true })).statusCode).toBe(409);
      expect(
        (await ask({ action: "upgrade_packages", packages: ["curl"], despiteHalfInstalled: true })).statusCode,
      ).toBe(409);
      expect(await takeWork()).toEqual([]);

      expect((await ask({ action: "reboot", despiteHalfInstalled: true })).statusCode).toBe(200);
      expect(await takeWork()).toEqual([expect.objectContaining({ action: "reboot", despiteHalfInstalled: true })]);

      await detect();
      const repair = (await openTasks()).find((task) => task.title.includes("package repair"));
      const said = JSON.stringify(controlPlane.services.tasksService.detail(repair!.id));
      expect(said).toContain(`${KERNEL_MODULE} belongs to kernel 7.0.0-56-generic, which the next boot starts`);
      expect(said).toContain("from a terminal on the host");
    });

    it("names no kernel when only an unrelated package is half-installed", async () => {
      await report({ kernelWaiting: "7.0.0-56-generic" });
      await checked({ ...CHECK, needsRepair: true, affectedPackages: ["alder-tools"] });

      expect((await ask({ action: "reboot" })).json()).toMatchObject({
        ofBootKernel: [],
        affectedPackages: ["alder-tools"],
      });
      await detect();
      const repair = (await openTasks()).find((task) => task.title.includes("package repair"));
      expect(JSON.stringify(controlPlane.services.tasksService.detail(repair!.id))).not.toContain(
        "which the next boot starts",
      );
    });

    it("never lets Autoheal's own reminder reboot through so", async () => {
      await report({ kernelWaiting: "7.0.0-56-generic" });
      await checked({ ...CHECK, needsRepair: true, affectedPackages: [KERNEL_MODULE] });
      expect(() =>
        controlPlane.services.hostPackages.requestRebootDespiteHalfInstalled(
          { kind: "agent", agent: "autoheal" } as never,
          hostId,
        ),
      ).toThrow("package_unsafe");
    });

    it("needs no such asking on a clean host, and sends no such word", async () => {
      await report({ kernelWaiting: "7.0.0-56-generic" });
      await checked(NOTHING);
      expect((await ask({ action: "reboot" })).statusCode).toBe(200);
      const [job] = await takeWork();
      expect(job).toMatchObject({ action: "reboot" });
      expect(job).not.toHaveProperty("despiteHalfInstalled");
    });
  });

  // HPU-002: the last confirmed evidence is kept, and an answer older than it never replaces it.
  describe("the evidence kept of a host's packages", () => {
    const names = async () => (await view()).packages.map(({ name }) => name);
    const askCheck = async () => {
      expect((await ask({ action: "check_packages" })).statusCode).toBe(200);
      const [job] = await takeWork();
      return job!;
    };
    const answerCheck = (jobId: string, check: PackageCheck) =>
      answer(jobId, { succeeded: true, outcome: "Checked.", output: null, packages: check });

    it("keeps the lists and their time when a later check could not refresh them, saying when it tried (E08)", async () => {
      await checked();
      const confirmed = (await view()).checkedAt;
      controlPlane.clock.now += 3_000;
      const failed = await askCheck();
      const empty = { ...NOTHING, refreshed: false, refreshProblem: "Temporary failure resolving 'deb.example.test'" };
      expect((await answerCheck(failed.id, empty)).statusCode).toBe(204);

      const after = await view();
      expect(after.packages.map(({ name }) => name)).toEqual(CHECK.upgradable.map(({ name }) => name));
      expect(after).toMatchObject({
        checkedAt: confirmed,
        attemptedAt: controlPlane.clock.now,
        attemptProblem: "Temporary failure resolving 'deb.example.test'",
        coverage: "complete",
      });
    });

    it("lets a late answer to an older check stay with its job, the newer evidence standing (E09)", async () => {
      const older = await askCheck();
      controlPlane.clock.now += HOST_PACKAGE_ANSWER_MILLISECONDS + 60_000;
      controlPlane.services.jobsService.expireStale();
      // Hours on, the admin's sign-in has lapsed: read and asked here as the dashboard's own services would.
      const { jobsService, hostPackages } = controlPlane.services;
      jobsService.request({ kind: "agent", agent: "autoheal" }, hostId, "", "check_packages", null);
      const [newer] = await takeWork();
      expect((await answerCheck(newer!.id, CHECK)).statusCode).toBe(204);
      const confirmed = hostPackages.view(hostId).checkedAt;
      controlPlane.clock.now += 3_000;

      await answerCheck(older.id, NOTHING);

      const after = hostPackages.view(hostId);
      expect(after.packages.map(({ name }) => name)).toEqual(CHECK.upgradable.map(({ name }) => name));
      expect(after.checkedAt).toBe(confirmed);
      expect(jobsService.view(older.id).outcome).toBe("Checked.");
    });

    it("keeps an upgrade's packages out of the lists until a check confirms it, offering none of them again", async () => {
      await checked();
      expect((await ask({ action: "upgrade_packages", packages: ["curl"] })).statusCode).toBe(200);
      const [upgrade] = await takeWork();
      await answer(upgrade!.id, { succeeded: true, outcome: "Upgraded curl.", output: null });

      const waiting = await view();
      expect(waiting.verifying).toEqual(["curl"]);
      expect(await names()).not.toContain("curl");
      expect((await ask({ action: "upgrade_packages", packages: ["curl"] })).statusCode).toBe(409);
      // The evidence itself was never edited: the check after it has the last word.
      const confirming = (await takeWork()).find(({ action }) => action === "check_packages")!;
      await answerCheck(confirming.id, CHECK);
      expect((await view()).verifying).toEqual([]);
      expect(await names()).toContain("curl");
    });

    // HPU-003: what apt lists but neither simulation installs is seen and never offered; a partial check is said.
    it("shows a listed-only candidate as not offered, refuses to install it, and keeps a partial check partial", async () => {
      const listed = {
        name: "linux-image-generic-hwe-24.04",
        installed: "7.0.0-44.44~24.04.1",
        candidate: "7.0.0-56.56~24.04.1",
        architecture: "amd64",
        origins: ["noble-updates", "noble-security"],
      };
      await checked({ ...CHECK, listedOnly: [listed], gaps: [] });
      const shown = await view();
      expect(shown.keptBack.map(({ name }) => name)).toContain(listed.name);
      expect(shown.packages.map(({ name }) => name)).not.toContain(listed.name);
      expect(shown.coverage).toBe("complete");
      expect((await ask({ action: "upgrade_packages", packages: [listed.name] })).json()).toEqual({
        error: "packages_not_offered",
      });

      const partial = await askCheck();
      await answerCheck(partial.id, { ...CHECK, keptBack: [], gaps: ["dist-upgrade"] });
      const after = await view();
      expect(after.coverage).toBe("partial");
      expect(after.keptBack.map(({ name }) => name)).toEqual(
        expect.arrayContaining([...CHECK.keptBack.map(({ name }) => name), listed.name]),
      );
    });

    it("says evidence kept before completeness was recorded is of unknown completeness, its time unchanged", async () => {
      await checked();
      const confirmed = (await view()).checkedAt;
      controlPlane.services.databaseHandle.sqlite
        .prepare("UPDATE host_package_checks SET coverage = NULL, sequence = NULL")
        .run();
      expect(await view()).toMatchObject({ coverage: null, checkedAt: confirmed });
    });
  });

  // HPU-005: one result everywhere: the counts every list goes by, and a word to the dashboards once it is kept.
  describe("one result across the application", () => {
    it("counts every checked host's packages as its own view does, in one read, and leaves out one never checked", async () => {
      expect((await admin.get(API_ROUTES.hostPackageSummaries)).json()).toEqual([]);
      await report();
      await checked();
      const own = await view();
      const [summary] = (await admin.get(API_ROUTES.hostPackageSummaries)).json<HostPackageSummaryView[]>();
      expect(summary).toEqual({
        hostId,
        revision: own.revision,
        checkedAt: own.checkedAt,
        coverage: own.coverage,
        counts: countPackages(own.packages, own.keptBack),
        forPerson: own.forPerson.length,
        rebootNeeded: false,
      });
      // Each package once: systemd, listed apart, is one of six.
      expect(summary!.counts).toMatchObject({ available: 6, offered: 5, notOffered: 1, security: 2 });
    });

    it("tells the dashboards of a kept change with its revision, only once kept, and of none undone", async () => {
      const told: unknown[] = [];
      controlPlane.services.live.subscribe((event) => told.push(event));
      await report();
      await checked();
      const { revision } = await view();
      expect(told).toContainEqual({ kind: LIVE_EVENT.packages, hostId, revision });

      // A change undone with the work around it tells nothing.
      expect((await ask({ action: "check_packages" })).statusCode).toBe(200);
      const [fresh] = await takeWork();
      told.length = 0;
      const sqlite = controlPlane.services.databaseHandle.sqlite;
      expect(() =>
        sqlite.transaction(() => {
          controlPlane.services.hostPackages.afterResult(
            controlPlane.services.hostsService.authenticate(token)!,
            fresh!.id,
            {
              succeeded: true,
              outcome: "Checked.",
              output: null,
              packages: NOTHING,
            },
          );
          throw new Error("undone");
        })(),
      ).toThrow("undone");
      expect(told.filter((event) => (event as { kind: string }).kind === LIVE_EVENT.packages)).toEqual([]);
    });
  });

  // HPU-006: one opt-in notice for each new batch, through the delivery queue, never a repeat.
  describe("notices of new package updates", () => {
    const security = (name: string, candidate = "1.1") => ({
      name,
      installed: "1.0",
      candidate,
      origins: ["Debian-Security:13/stable-security"],
    });
    const other = (name: string) => pending(name, "Debian:13.1/stable");
    const notices = () =>
      controlPlane.services.databaseHandle.sqlite
        .prepare(
          "SELECT e.id, e.message_json AS message, group_concat(d.channel || ':' || d.status) AS deliveries " +
            "FROM notification_events e LEFT JOIN notification_deliveries d ON d.event_id = e.id " +
            "WHERE e.kind = 'package_notice' GROUP BY e.id ORDER BY e.created_at, e.rowid",
        )
        .all() as { id: string; message: string; deliveries: string }[];
    const changingJobs = () =>
      controlPlane.services.databaseHandle.sqlite
        .prepare("SELECT count(*) AS count FROM jobs WHERE action != 'check_packages'")
        .get() as { count: number };
    const mode = (notices: "tasks" | "security" | "all") => {
      const owner = controlPlane.services.databaseHandle.database.select().from(users).get()!;
      controlPlane.services.hostPackages.saveSettings(
        { userId: owner.id, username: owner.username, ip: "127.0.0.1", requestId: "test" },
        { securityInWindow: true, windowStart: "03:00", windowEnd: "05:00", notices },
      );
    };
    const two = [security("openssl"), security("libssl3")];
    const three = [other("curl"), other("vim"), other("jq")];

    // Two channels set up, on made-up names: nothing here sends, and nothing could leave this machine.
    beforeEach(async () => {
      for (const [kind, settings] of [
        ["gotify", { url: "https://gotify.example.test", token: "made-up-gotify-token" }],
        ["ntfy", { url: "https://ntfy.example.test", topic: "made-up" }],
      ] as const) {
        expect((await admin.put(apiPath(API_ROUTES.integration, { kind }), settings)).statusCode).toBe(204);
      }
      await report();
    });
    it("tells of two security fixes and three others once, after an empty baseline, and grants nothing", async () => {
      mode("security");
      await checked(NOTHING);
      expect(notices()).toEqual([]);
      const before = changingJobs().count;
      await checked({ ...NOTHING, upgradable: [...two, ...three] });
      const [notice] = notices();
      expect(notices()).toHaveLength(1);
      expect(JSON.parse(notice!.message)).toMatchObject({
        // The security mode tells of the security fixes: the others are on the host's page.
        title: expect.stringContaining("2 new package updates, 2 security"),
        link: expect.stringContaining(`/hosts/${hostId}#updates`),
      });
      expect(changingJobs().count).toBe(before);
      // The same packages again, checked again: nothing more.
      await checked({ ...NOTHING, upgradable: [...three, ...two].reverse() });
      expect(notices()).toHaveLength(1);
    });

    it("makes nothing of the packages there when first turned on, and stays quiet in the tasks' own mode", async () => {
      await checked({ ...NOTHING, upgradable: [...two, ...three] });
      mode("all");
      await checked({ ...NOTHING, upgradable: [...two, ...three] });
      expect(notices()).toEqual([]);
      mode("tasks");
      await checked({ ...NOTHING, upgradable: [...two, ...three, other("git")] });
      expect(notices()).toEqual([]);
    });

    it("tells a changed version in the place of a notice still waiting, and of nothing once sent", async () => {
      mode("security");
      await checked(NOTHING);
      await checked({ ...NOTHING, upgradable: two });
      // A newer version before the first went anywhere, as through quiet hours: one message for both, the first off.
      await checked({ ...NOTHING, upgradable: [security("openssl", "1.2"), security("libssl3")] });
      const [first, second] = notices();
      expect(first!.deliveries.split(",").sort()).toEqual(["gotify:cancelled", "ntfy:cancelled"]);
      expect(JSON.parse(second!.message).title).toContain("2 new package updates, 2 security");

      // On its way: ntfy took it, as a delivery records it; Gotify still waits for its retry.
      controlPlane.services.databaseHandle.sqlite
        .prepare(
          "UPDATE notification_deliveries SET status = 'accepted', attempts = 1, accepted_at = ? " +
            "WHERE event_id = ? AND channel = 'ntfy'",
        )
        .run(controlPlane.clock.now, second!.id);

      // Once on its way, the same packages are old news, and another changed version is news again.
      await checked({ ...NOTHING, upgradable: [security("openssl", "1.2"), security("libssl3")] });
      expect(notices()).toHaveLength(2);
      await checked({ ...NOTHING, upgradable: [security("openssl", "1.3"), security("libssl3")] });
      expect(notices()).toHaveLength(3);
      expect(JSON.parse(notices()[2]!.message).title).toContain("1 new package update, 1 security");
    });

    it("never changes a notice on a check that did not refresh, and calls off one made obsolete", async () => {
      mode("security");
      await checked(NOTHING);
      await checked({ ...NOTHING, upgradable: two });
      await checked({ ...NOTHING, refreshed: false, refreshProblem: "a source failed", upgradable: [] });
      expect(notices()[0]!.deliveries).not.toContain("cancelled");
      // Nor on one whose package database needs repair: what it lists is not known to be all.
      await checked({ ...NOTHING, needsRepair: true, upgradable: [] });
      expect(notices()[0]!.deliveries).not.toContain("cancelled");
      // Confirmed gone before it went anywhere: not told as news.
      await checked(NOTHING);
      expect(notices()[0]!.deliveries.split(",").sort()).toEqual(["gotify:cancelled", "ntfy:cancelled"]);
    });
  });

  // HPU-004: every online host checked within its interval, and another updater's refresh seen within minutes.
  describe("checks besides the night", () => {
    // The test clock starts at noon, outside the window; hours pass here, longer than a sign-in lasts idle, so what is
    // read and saved goes through the dashboard's own services.
    const NOON = Date.UTC(2026, 9, 20, 12);
    const MINUTE = 60_000;
    const every = async (checkEvery: PackageCheckEvery) => {
      const owner = controlPlane.services.databaseHandle.database.select().from(users).get()!;
      const actor = { userId: owner.id, username: owner.username, ip: "127.0.0.1", requestId: "test" };
      controlPlane.services.hostPackages.saveSettings(actor, {
        securityInWindow: true,
        windowStart: "03:00",
        windowEnd: "05:00",
        checkEvery,
      });
    };
    const shown = () => controlPlane.services.hostPackages.view(hostId);
    // What the host's runner says, kept from one report to the next.
    let said: Partial<PackageFacts> = { databaseChangedAt: 1 };
    const says = async (facts: Partial<PackageFacts>) => {
      said = { databaseChangedAt: 1, ...facts };
      await report(said);
    };
    const passes = async (minutes: number) => {
      controlPlane.clock.now += minutes * MINUTE;
      await report(said);
      controlPlane.services.hostPackages.tick();
    };
    const asked = () =>
      controlPlane.services.databaseHandle.sqlite
        .prepare(
          "SELECT package_check_mode AS mode, package_check_cause AS cause FROM jobs " +
            "WHERE action = 'check_packages' ORDER BY rowid",
        )
        .all() as { mode: string | null; cause: string | null }[];

    it("checks an online host once an hour though nothing on it changed, and not more often (E01)", async () => {
      await every("1h");
      await checked(NOTHING);
      const before = asked().length;
      await passes(30);
      expect(asked()).toHaveLength(before);
      await passes(40);
      expect(asked()).toHaveLength(before + 1);
      await passes(1);
      expect(asked()).toHaveLength(before + 1);
      expect(shown().nextCheckAt).toBeGreaterThan(controlPlane.clock.now);
    });

    // HPU-007: why each check was asked stays with it, so an old or missing result can be explained.
    it("keeps why Autoheal asked each check, and none for a person's", async () => {
      await every("1h");
      await checked(NOTHING);
      await passes(70);
      expect(asked().map(({ cause }) => cause)).toEqual([null, "routine"]);
      expect(shown().recent[0]).toMatchObject({ action: "check_packages", checkCause: "routine" });
    });

    it("asks nothing by itself at night-only, as before, and says when the next check is due otherwise", async () => {
      await checked(NOTHING);
      const before = asked().length;
      await passes(11 * 60);
      expect(asked()).toHaveLength(before);
      expect(shown().nextCheckAt).toBeNull();
      await every("3h");
      expect(shown().nextCheckAt).toBeGreaterThan(controlPlane.clock.now - 11 * 60 * MINUTE);
    });

    it("tries again within minutes after a check that brought nothing, not an hour on", async () => {
      await every("1h");
      await checked(NOTHING);
      await passes(70);
      const [failing] = await takeWork();
      await answer(failing!.id, { succeeded: false, outcome: "the host could not be reached", output: null });
      const before = asked().length;
      await passes(7);
      expect(asked()).toHaveLength(before + 1);
    });

    it("checks the lists another updater refreshed once, as they are, and never again for Autoheal's own", async () => {
      // Autoheal's own check refreshes the lists a moment after it is asked: what it read is that refresh.
      await checked({ ...NOTHING, listsGeneration: NOON + MINUTE });
      const before = asked().length;
      await says({ listsChangedAt: NOON + MINUTE, rescans: true });
      await passes(5);
      expect(asked()).toHaveLength(before);
      // Another updater refreshed: one check of the lists as they are, once quiet, however often the minute ticks.
      await says({ listsChangedAt: NOON + 6 * MINUTE, rescans: true });
      controlPlane.services.hostPackages.tick();
      await passes(2);
      await passes(1);
      expect(asked().slice(before)).toEqual([{ mode: "rescan", cause: "lists_changed" }]);
      const [rescan] = await takeWork();
      expect(rescan).toMatchObject({ action: "check_packages", rescan: true });
      await answer(rescan!.id, {
        succeeded: true,
        outcome: "Checked.",
        output: null,
        packages: { ...NOTHING, refreshed: false, rescanned: true, listsGeneration: NOON + 6 * MINUTE },
      });
      await passes(5);
      expect(asked()).toHaveLength(before + 1);
      // Its lists are read, but the sources were last refreshed by the check before it.
      const after = shown();
      expect(after.checkedAt).toBe(controlPlane.clock.now - 5 * MINUTE);
      expect(after.sourcesRefreshedAt).toBeLessThan(after.checkedAt!);
    });

    it("has at most two routine checks under way across hosts, the rest due in turn", async () => {
      await every("1h");
      await checked(NOTHING);
      // Two more hosts, each checked once.
      const others: string[] = [];
      for (const label of ["Birch", "Cedar"]) {
        const enrolled = (await admin.post(API_ROUTES.hosts, { label })).json<EnrolledHostView>();
        const theirs = runnerTokenOf(enrolled);
        const send = (method: "GET" | "POST", url: string, payload?: object) =>
          controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${theirs}` } });
        await send(
          "POST",
          RUNNER_ROUTES.heartbeat,
          heartbeatWith({ dryRun: false, host: hostHealth({ packages: facts() }) }),
        );
        controlPlane.services.hostPackages.tick();
        const [first] = (await send("GET", RUNNER_ROUTES.work)).json<WorkResponse>().jobs;
        await send("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: first!.id }), {
          succeeded: true,
          outcome: "Checked.",
          output: null,
          packages: NOTHING,
        });
        others.push(enrolled.host.id);
      }
      const routine = () =>
        controlPlane.services.databaseHandle.sqlite
          .prepare(
            "SELECT count(*) AS count FROM jobs WHERE action = 'check_packages' AND status IN ('pending', 'delivered')",
          )
          .get() as { count: number };
      controlPlane.clock.now += 70 * MINUTE;
      for (const other of others) {
        controlPlane.services.databaseHandle.sqlite
          .prepare("UPDATE hosts SET last_heartbeat_at = ? WHERE id = ?")
          .run(controlPlane.clock.now, other);
      }
      await report(said);
      controlPlane.services.hostPackages.tick();
      expect(routine().count).toBe(2);
    });

    it("never takes a check of the lists as they were, inside the window, for tonight's check of the sources", async () => {
      await checked({ ...NOTHING, listsGeneration: NOON - 10 * MINUTE });
      controlPlane.clock.now = IN_WINDOW_LATER;
      await says({ listsChangedAt: IN_WINDOW_LATER - 2 * MINUTE, rescans: true });
      controlPlane.services.hostPackages.tick();
      const modes = asked().map(({ mode }) => mode);
      // Tonight's check that refreshes the sources is asked all the same.
      expect(modes.at(-1)).toBeNull();
    });

    it("asks a runner that cannot check the lists as they are for the check that refreshes them", async () => {
      await checked({ ...NOTHING, listsGeneration: NOON - 10 * MINUTE });
      await says({ listsChangedAt: NOON + MINUTE, rescans: false });
      await passes(3);
      const [check] = await takeWork();
      expect(check).toMatchObject({ action: "check_packages" });
      expect(check).not.toHaveProperty("rescan");
    });
  });

  it("rechecks the package database when collecting a queued reboot", async () => {
    await report({ manager: "apt" });
    await checked(NOTHING);
    expect((await ask({ action: "reboot" })).statusCode).toBe(200);
    controlPlane.clock.now += 2000;
    await report({ manager: "apt", databaseChangedAt: controlPlane.clock.now });
    expect(await takeWork()).toEqual([]);
  });

  it("requires review for a new marker naming the running kernel", async () => {
    const response = await runner(
      "POST",
      RUNNER_ROUTES.heartbeat,
      heartbeatWith({
        dryRun: false,
        host: hostHealth({
          bootId: NEXT_BOOT,
          uptimeSeconds: 340,
          kernel: "7.0.0-56-generic",
          rebootRequired: true,
          packages: facts({
            rebootPackages: ["linux-image-7.0.0-56-generic", "linux-base"],
            rebootMarkerAt: controlPlane.clock.now - 30000,
          }),
        }),
      }),
    );
    expect(response.statusCode).toBe(200);
    expect((await view()).rebootReview).toContain("running kernel");
    expect((await ask({ action: "reboot", onlyIfNeeded: true })).statusCode).toBe(409);
  });

  it("shows what the host's files say before any check, and that nothing is pending yet", async () => {
    expect(await view()).toMatchObject({
      facts: { setting: "apply", unsupported: null, timeZone: "Europe/Lisbon" },
      checkedAt: null,
      packages: [],
      running: null,
      window: { securityInWindow: true, windowStart: "03:00", windowEnd: "05:00" },
    });
  });

  it("sorts what a check found: Autoheal's security fixes, and what the rules hold for a person", async () => {
    await checked();

    const packages = await view();

    expect(packages.checkedAt).toBe(controlPlane.clock.now);
    expect(
      Object.fromEntries(packages.packages.map(({ name, kind, security, held }) => [name, { kind, security, held }])),
    ).toEqual({
      openssl: { kind: "routine", security: true, held: false },
      curl: { kind: "routine", security: false, held: false },
      "containerd.io": { kind: "container_runtime", security: false, held: true },
      "postgresql-17": { kind: "keeps_data", security: false, held: true },
      "linux-image-amd64": { kind: "kernel", security: true, held: false },
    });
    expect(packages.automatic).toEqual(["openssl", "linux-image-amd64"]);
    expect(packages.forPerson).toEqual(["curl", "containerd.io", "postgresql-17"]);
    expect(packages.keptBack.map(({ name }) => name)).toEqual(["systemd"]);
    expect(packages.recent[0]).toMatchObject({ action: "check_packages", status: "succeeded" });
  });

  it("leaves the distribution's security fixes to unattended-upgrades where it is on", async () => {
    await report({ unattendedUpgrades: true });
    await checked();

    expect(await view()).toMatchObject({
      automatic: [],
      unattended: ["openssl", "linux-image-amd64"],
      forPerson: ["curl", "containerd.io", "postgresql-17"],
    });
  });

  it("opens one task for what waits, saying what Autoheal does tonight, and closes it once nothing is pending", async () => {
    await checked();
    await detect();

    const [task] = await openTasks();
    expect(task).toMatchObject({
      title: "OS updates on Alder: 5, 2 security",
      priority: "low",
      about: TASK_ABOUT.osUpdates,
    });
    const { description } = (await admin.get(apiPath(API_ROUTES.task, { taskId: task!.id }))).json<TaskDetailView>();
    expect(description).toContain(
      "Autoheal installs these security fixes in tonight's window: openssl, linux-image-amd64.",
    );
    expect(description).toContain("Held for you: containerd.io, postgresql-17.");
    expect(description).toContain("Waiting for you: curl.");

    await checked(NOTHING);
    await detect();
    expect(await openTasks()).toEqual([]);
  });

  it("makes the task medium when a security fix waits for a person", async () => {
    await report({ setting: "check" });
    await checked();
    await detect();

    expect((await openTasks())[0]).toMatchObject({ priority: "medium" });
  });

  it("asks a reboot of the host when a newer kernel waits, saying what for", async () => {
    await report({ kernelWaiting: "6.12.57+deb13-amd64", rebootPackages: ["linux-base"] });
    await detect();

    const [task] = await openTasks();
    expect(task?.title).toBe("Alder needs a reboot");
    const { description } = (await admin.get(apiPath(API_ROUTES.task, { taskId: task!.id }))).json<TaskDetailView>();
    expect(description).toBe(
      "It waits for linux-base. Kernel 6.12.57+deb13-amd64 starts at the next boot. Rebooting is yours: Autoheal never reboots a host by itself.",
    );
  });

  it("upgrades only what the last check offered, one package job at a time", async () => {
    expect((await ask({ action: "upgrade_packages", packages: ["curl"] })).json()).toMatchObject({
      error: "packages_not_offered",
    });
    await checked();

    expect((await ask({ action: "upgrade_packages", packages: ["curl", "not-offered"] })).statusCode).toBe(422);
    const upgrade = (await ask({ action: "upgrade_packages", packages: ["curl"] })).json<JobView>();
    expect(upgrade).toMatchObject({ action: "upgrade_packages", status: "pending" });
    expect((await ask({ action: "check_packages" })).json()).toMatchObject({ error: "host_packages_busy" });
    for (const action of ["upgrade_packages", "repair_packages", "autoremove_packages", "reboot"]) {
      expect((await ask({ action, packages: ["curl"] })).json()).toMatchObject({ error: "host_packages_busy" });
    }

    const [job] = await takeWork();
    expect(job).toMatchObject({ id: upgrade.id, packages: ["curl"] });
    for (const action of ["upgrade_packages", "repair_packages", "autoremove_packages", "reboot"]) {
      expect((await ask({ action, packages: ["curl"] })).json()).toMatchObject({ error: "host_packages_busy" });
    }
    expect((await view()).running).toMatchObject({ id: upgrade.id, status: "delivered" });
  });

  it.each([
    [{ setting: "off" as const }, { action: "upgrade_packages", packages: ["openssl"] }, "host_packages_not_allowed"],
    // Any admin may reboot or shut down whatever the setting; only a host whose systemd can't be asked refuses.
    [{ unsupported: "no_systemd" as const }, { action: "reboot" }, "host_packages_unsupported"],
    [{ setting: "off" as const }, { action: "autoremove_packages" }, "host_packages_not_allowed"],
    [{ setting: "off" as const }, { action: "check_packages" }, "host_packages_not_allowed"],
    [{ unsupported: "no_systemd" as const }, { action: "check_packages" }, "host_packages_unsupported"],
  ])("refuses what the host's own .env or its system does not allow (%o)", async (hostFacts, payload, error) => {
    await checked();
    await report(hostFacts);

    const refused = await ask(payload);

    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error });
  });

  it("lets a person install what is listed on a host set to check, but never Autoheal or Ollama by themselves", async () => {
    await checked();
    await report({ setting: "check" });

    const upgrade = await ask({ action: "upgrade_packages", packages: ["curl"] });

    expect(upgrade.json()).toMatchObject({ action: "upgrade_packages", status: "pending" });
    expect(() => controlPlane.services.hostPackages.requireUpgrade(hostId, ["openssl"])).toThrow();
  });

  it("checks again by itself after an upgrade, so the page and the task follow at once", async () => {
    await checked();
    const upgrade = (await ask({ action: "upgrade_packages", packages: ["curl"] })).json<JobView>();
    await takeWork();

    await answer(upgrade.id, { succeeded: true, outcome: "Upgraded curl.", output: null });

    expect(await takeWork()).toEqual([expect.objectContaining({ action: "check_packages", requestedBy: "Autoheal" })]);
  });

  describe("an upgrade that ends while a maintenance window holds the host", () => {
    const WINDOW_MILLISECONDS = 60_000;
    // A runner that knows maintenance, then a window on the whole host, or on one container.
    const maintained = async (containerName: string | null = null) => {
      const supported = await controlPlane.runnerApp.inject({
        method: "POST",
        url: RUNNER_ROUTES.heartbeat,
        payload: {
          ...heartbeatWith({
            dryRun: false,
            host: hostHealth({ bootId: BOOT, uptimeSeconds: 86_400, packages: facts() }),
          }),
          maintenanceGeneration: 0,
        },
        headers: { authorization: `Bearer ${token}` },
      });
      expect(supported.statusCode).toBe(200);
      const opened = await admin.post(apiPath(API_ROUTES.hostMaintenance, { hostId }), {
        containerName,
        reason: "Planned work on the host",
        expiresAt: controlPlane.clock.now + WINDOW_MILLISECONDS,
      });
      expect(opened.statusCode).toBe(200);
    };
    const upgradedDuringMaintenance = async (containerName: string | null = null) => {
      await checked();
      const upgrade = (await ask({ action: "upgrade_packages", packages: ["curl"] })).json<JobView>();
      await takeWork();
      await maintained(containerName);
      const result = { succeeded: true, outcome: "Upgraded curl.", output: null };
      return { upgrade, result, receipt: await answer(upgrade.id, result) };
    };
    const hostJobs = async () => (await admin.get(`${API_ROUTES.jobs}?hostId=${hostId}`)).json<JobView[]>();
    const jobOf = async (jobId: string) => (await hostJobs()).find(({ id }) => id === jobId);

    it("keeps the result, and asks for no check while the window lasts", async () => {
      const { upgrade, receipt } = await upgradedDuringMaintenance();

      expect(receipt.statusCode).toBe(204);
      expect(await jobOf(upgrade.id)).toMatchObject({ status: "succeeded", outcome: "Upgraded curl." });
      expect((await view()).packages.map(({ name }) => name)).not.toContain("curl");
      controlPlane.services.hostPackages.tick();
      expect(await takeWork()).toEqual([]);
    });

    // FIX-253: one container's window holds no look at the host's packages.
    it("checks at once after it when the window is for one container only", async () => {
      const { receipt } = await upgradedDuringMaintenance("web");

      expect(receipt.statusCode).toBe(204);
      controlPlane.services.hostPackages.tick();
      expect((await takeWork()).map(({ action }) => action)).toContain("check_packages");
    });

    it("takes the same result again without a second job, then checks once when the window is over", async () => {
      const { upgrade, result } = await upgradedDuringMaintenance();

      expect((await answer(upgrade.id, result)).statusCode).toBe(204);
      expect(await takeWork()).toEqual([]);
      controlPlane.clock.now += WINDOW_MILLISECONDS + 1;
      controlPlane.services.hostPackages.tick();
      controlPlane.services.hostPackages.tick();

      const work = await takeWork();
      expect(work.map(({ action }) => action)).toEqual(["check_packages"]);
      // Answered, it is not asked for again each minute.
      await answer(work[0]!.id, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });
      controlPlane.services.hostPackages.tick();
      expect(await takeWork()).toEqual([]);
      expect((await hostJobs()).filter(({ action }) => action === "upgrade_packages")).toHaveLength(1);
    });

    // FIX-085: an upgrade that failed after its host took it may have changed some packages before it stopped.
    describe("an upgrade that failed while the window held the host", () => {
      const FAILED = { succeeded: false, outcome: "Could not upgrade curl: dpkg was interrupted.", output: null };
      const failedDuringMaintenance = async () => {
        await checked();
        const upgrade = (await ask({ action: "upgrade_packages", packages: ["curl"] })).json<JobView>();
        await takeWork();
        await maintained();
        expect((await answer(upgrade.id, FAILED)).statusCode).toBe(204);
        controlPlane.services.hostPackages.tick();
        expect(await takeWork()).toEqual([]);
        return upgrade;
      };
      const windowOver = () => {
        controlPlane.clock.now += WINDOW_MILLISECONDS + 1;
      };
      const actionsAsked = async () => (await takeWork()).map(({ action }) => action);
      const upgradesAsked = async () => (await hostJobs()).filter(({ action }) => action === "upgrade_packages");

      it("is followed by one check once the window is over, however often the minute ticks, and never tried again", async () => {
        await failedDuringMaintenance();
        windowOver();
        controlPlane.services.hostPackages.tick();
        controlPlane.services.hostPackages.tick();

        const work = await takeWork();
        expect(work.map(({ action }) => action)).toEqual(["check_packages"]);
        await answer(work[0]!.id, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });
        controlPlane.services.hostPackages.tick();

        expect(await takeWork()).toEqual([]);
        expect(await upgradesAsked()).toHaveLength(1);
      });

      it("asks for no check of its own where a person has asked for one since", async () => {
        await failedDuringMaintenance();
        windowOver();
        expect((await ask({ action: "check_packages" })).statusCode).toBe(200);
        const [asked] = await takeWork();
        await answer(asked!.id, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });

        controlPlane.services.hostPackages.tick();
        controlPlane.services.hostPackages.tick();

        expect(await actionsAsked()).toEqual([]);
      });

      it("asks for none after one its host never took, which changed nothing", async () => {
        await checked();
        const upgrade = (await ask({ action: "upgrade_packages", packages: ["curl"] })).json<JobView>();
        await maintained();
        // Never collected: it ends where it was asked, with nothing done on the host.
        const { database } = controlPlane.services.databaseHandle;
        database
          .update(jobs)
          .set({ status: "failed", completedAt: controlPlane.clock.now, outcome: "Not handed to the host." })
          .where(eq(jobs.id, upgrade.id))
          .run();
        windowOver();

        controlPlane.services.hostPackages.tick();
        controlPlane.services.hostPackages.tick();

        expect(await actionsAsked()).toEqual([]);
      });
    });

    it("still refuses a result for another reason, rather than taking every refusal for maintenance", async () => {
      await checked();
      const upgrade = (await ask({ action: "upgrade_packages", packages: ["curl"] })).json<JobView>();
      await takeWork();
      vi.spyOn(controlPlane.services.jobsService, "request").mockImplementation(() => {
        throw new Error("the database is full");
      });

      const receipt = await answer(upgrade.id, { succeeded: true, outcome: "Upgraded curl.", output: null });
      vi.restoreAllMocks();

      expect(receipt.statusCode).toBe(500);
      expect(await jobOf(upgrade.id)).toMatchObject({ status: "delivered" });
    });
  });

  it("drops what an upgrade installed as it ends, before the check after it answers", async () => {
    await checked();
    const before = (await view()).packages.map(({ name }) => name);
    expect(before).toContain("curl");
    const upgrade = (await ask({ action: "upgrade_packages", packages: ["curl"] })).json<JobView>();
    await takeWork();

    await answer(upgrade.id, { succeeded: true, outcome: "Upgraded curl.", output: null });

    expect((await view()).packages.map(({ name }) => name)).toEqual(before.filter((name) => name !== "curl"));
  });

  it("keeps the list as it was when an upgrade fails", async () => {
    await checked();
    const before = (await view()).packages.map(({ name }) => name);
    const upgrade = (await ask({ action: "upgrade_packages", packages: ["curl"] })).json<JobView>();
    await takeWork();

    await answer(upgrade.id, { succeeded: false, outcome: "Could not upgrade curl.", output: null });

    expect((await view()).packages.map(({ name }) => name)).toEqual(before);
  });

  it("keeps the last check when the next could not list the host's packages, and clears it after a real empty one", async () => {
    await checked();
    const before = (await view()).packages.map(({ name }) => name);
    expect(before.length).toBeGreaterThan(0);
    expect((await ask({ action: "check_packages" })).statusCode).toBe(200);
    const [incomplete] = await takeWork();

    const outcome = HOST_PACKAGE_OUTCOMES.checkIncomplete("upgrade", "E: The package lists are damaged");
    await answer(incomplete!.id, { succeeded: false, outcome, output: "E: The package lists are damaged" });

    expect((await view()).packages.map(({ name }) => name)).toEqual(before);
    await checked({ ...CHECK, upgradable: [], keptBack: [], removable: [] });
    expect((await view()).packages).toEqual([]);
  });

  it("lists what nothing needs any more, removes it when asked, and checks again", async () => {
    await checked({ ...CHECK, removable: [OLD_KERNEL] });
    expect((await view()).removable).toEqual([OLD_KERNEL]);

    const removal = (await ask({ action: "autoremove_packages", packages: ["ignored"] })).json<JobView>();
    const [job] = await takeWork();
    expect(job).toMatchObject({ id: removal.id, action: "autoremove_packages", packages: [] });
    await answer(removal.id, {
      succeeded: true,
      outcome: "Removed the packages nothing needed any more.",
      output: null,
    });

    expect((await view()).removable).toEqual([]);
    expect(await takeWork()).toEqual([expect.objectContaining({ action: "check_packages", requestedBy: "Autoheal" })]);
  });

  it("shows a running job's output as it comes, until its result replaces it", async () => {
    await checked();
    const upgrade = (await ask({ action: "upgrade_packages", packages: ["curl"] })).json<JobView>();
    expect(await progress(upgrade.id, "not delivered yet")).toBe(404);
    await takeWork();

    expect(await progress(upgrade.id, "Unpacking curl ...\n")).toBe(204);
    expect((await view()).running).toMatchObject({ id: upgrade.id, output: "Unpacking curl ...\n" });

    await answer(upgrade.id, { succeeded: true, outcome: "Upgraded curl.", output: "Setting up curl ...\n" });
    expect(await progress(upgrade.id, "too late")).toBe(404);
    const done = (await admin.get(apiPath(API_ROUTES.job, { jobId: upgrade.id }))).json<JobView>();
    expect(done.output).toBe("Setting up curl ...\n");
  });

  it("takes dnf's word that a reboot is needed, until the host boots again", async () => {
    await report({ manager: "dnf" });
    await checked({ ...CHECK, rebootRequired: true });
    expect((await view()).rebootRequired).toBe(true);
    await detect();
    expect((await openTasks()).map(({ title, about }) => ({ title, about }))).toContainEqual({
      title: "Alder needs a reboot",
      about: TASK_ABOUT.reboot,
    });

    controlPlane.clock.now += 10 * 60_000;
    await report({ manager: "dnf" }, NEXT_BOOT, 60);

    expect((await view()).rebootRequired).toBe(false);
  });

  it.each([
    [{ id: "debian", versionId: "13" }, false, null],
    [
      { id: "debian", versionId: "12" },
      true,
      { title: "Proxmox VE 8 on Alder gets no security fixes any more", priority: "high" },
    ],
  ])("says how long %o gets security fixes, a task once they end (Proxmox: %s)", async (release, proxmox, task) => {
    await report({ release, proxmox });
    await detect();

    const lifecycle = (await view()).lifecycle;
    expect(lifecycle?.status).toBe(task === null ? "supported" : "unsupported");
    const titles = (await openTasks()).filter(({ title }) => title.includes("security fixes"));
    expect(titles).toEqual(task === null ? [] : [expect.objectContaining({ ...task, about: TASK_ABOUT.lifecycle })]);
  });

  // FIX-231: a date in the catalog that cannot be read is no evidence that support goes on.
  it("keeps a release's warning open, and gives its page no dates, once the catalog's date for it cannot be read", async () => {
    const kept = DISTRIBUTION_LIFECYCLE.fedora;
    const release = { id: "fedora", versionId: "43" };
    const warnings = async () => (await openTasks()).filter(({ about }) => about === TASK_ABOUT.lifecycle);
    try {
      DISTRIBUTION_LIFECYCLE.fedora = [{ cycle: "43", eol: "2020-01-01", extendedSupport: false }];
      await report({ release });
      await detect();
      expect((await view()).lifecycle?.status).toBe("unsupported");
      expect(await warnings()).toHaveLength(1);

      DISTRIBUTION_LIFECYCLE.fedora = [{ cycle: "43", eol: "TBD", extendedSupport: false }];
      await report({ release });
      await detect();

      expect((await view()).lifecycle).toBeNull();
      expect(await warnings()).toHaveLength(1);
    } finally {
      DISTRIBUTION_LIFECYCLE.fedora = kept!;
    }
  });

  it("in the host's window checks first, then takes the security fixes it may, once a night", async () => {
    await checked();
    await detect();
    controlPlane.clock.now = IN_WINDOW;
    await report();

    controlPlane.services.hostPackages.tick();
    const [nightlyCheck] = await takeWork();
    expect(nightlyCheck).toMatchObject({ action: "check_packages", requestedBy: "Autoheal" });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);

    await answer(nightlyCheck!.id, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });
    controlPlane.services.hostPackages.tick();
    const [fixes] = await takeWork();
    expect(fixes).toMatchObject({ action: "upgrade_packages", packages: ["openssl", "linux-image-amd64"] });

    await answer(fixes!.id, { succeeded: true, outcome: "Upgraded openssl, linux-image-amd64.", output: null });
    expect(nightlyComments()).toContain(
      "Tonight's security fixes, in the host's window: Upgraded openssl, linux-image-amd64.",
    );

    // The check after it, then nothing more tonight.
    const [after] = await takeWork();
    await answer(after!.id, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);
  });

  describe("tonight's window, known by when it opened", () => {
    // The host reports, the schedule looks, and what it asked for is taken.
    const nightlyAt = async (moment: number) => {
      controlPlane.clock.now = moment;
      await report();
      controlPlane.services.hostPackages.tick();
      return takeWork();
    };
    const checkedAs = (jobId: string) =>
      answer(jobId, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });
    const windowFrom = (windowStart: string, windowEnd: string) =>
      admin.put(API_ROUTES.hostUpdateSettings, { securityInWindow: true, windowStart, windowEnd });
    // Autoheal's first look at a host without a check: one that finds fixes it could take.
    const checkedFirstAt = async (moment: number) => {
      const [first] = await nightlyAt(moment);
      expect(first).toMatchObject({ action: "check_packages", requestedBy: "Autoheal" });
      await checkedAs(first!.id);
    };
    const expectCheckFirst = async (moment: number) => {
      const [tonight, ...more] = await nightlyAt(moment);
      expect(tonight).toMatchObject({ action: "check_packages", requestedBy: "Autoheal" });
      expect(more).toEqual([]);
      return tonight!;
    };

    it("takes no check from before it as tonight's, however recent, and fixes once from its own", async () => {
      // 02:00 in Lisbon, an hour before the default window.
      await checkedFirstAt(Date.UTC(2026, 9, 21, 1, 0));
      const tonight = await expectCheckFirst(Date.UTC(2026, 9, 21, 2, 1));
      await checkedAs(tonight.id);

      const [fixes] = await nightlyAt(Date.UTC(2026, 9, 21, 2, 2));
      expect(fixes).toMatchObject({ action: "upgrade_packages", packages: ["openssl", "linux-image-amd64"] });
      await answer(fixes!.id, { succeeded: true, outcome: "Upgraded openssl, linux-image-amd64.", output: null });
      const [after] = await takeWork();
      await checkedAs(after!.id);
      expect(await nightlyAt(Date.UTC(2026, 9, 21, 2, 30))).toEqual([]);
    });

    it("knows a window past midnight by the evening it opened", async () => {
      await windowFrom("23:00", "02:00");
      // 22:00 in Lisbon on the 21st, an hour before it opens; then half past midnight, inside it.
      await checkedFirstAt(Date.UTC(2026, 9, 21, 21, 0));
      const tonight = await expectCheckFirst(Date.UTC(2026, 9, 21, 23, 30));
      await checkedAs(tonight.id);
      expect(await nightlyAt(Date.UTC(2026, 9, 21, 23, 31))).toMatchObject([{ action: "upgrade_packages" }]);
    });

    it("keeps tonight's check as the clocks go back inside the window, and fixes from it", async () => {
      await windowFrom("00:00", "03:00");
      // 25 October: open since midnight summer time, 23:00 UTC; a check at 23:10 is tonight's.
      await checkedFirstAt(Date.UTC(2026, 9, 24, 23, 10));
      // 02:30 winter time: three and a half hours on, yet the same window.
      expect(await nightlyAt(Date.UTC(2026, 9, 25, 2, 30))).toMatchObject([{ action: "upgrade_packages" }]);
    });

    it("takes no check from before it as the clocks go forward inside the window", async () => {
      await windowFrom("00:00", "03:00");
      // 28 March 2027: a check at 23:30 on the 27th is before midnight; 02:30 summer time is 01:30 UTC.
      await checkedFirstAt(Date.UTC(2027, 2, 27, 23, 30));
      await expectCheckFirst(Date.UTC(2027, 2, 28, 1, 30));
    });
  });

  // FIX-119: an upgrade Autoheal schedules starts only while the host's own clock reads inside its window.
  describe("a scheduled upgrade and the host's clock", () => {
    const at = (month: number, day: number, hour: number, minute: number, second = 0, year = 2026) =>
      Date.UTC(year, month - 1, day, hour, minute, second);
    const windowFrom = (windowStart: string, windowEnd: string) =>
      admin.put(API_ROUTES.hostUpdateSettings, { securityInWindow: true, windowStart, windowEnd });
    const lookAt = async (moment: number, packages: Partial<PackageFacts> = {}) => {
      controlPlane.clock.now = moment;
      await report(packages);
      controlPlane.services.hostPackages.tick();
    };
    const nightlyAt = async (moment: number, packages: Partial<PackageFacts> = {}) => {
      await lookAt(moment, packages);
      return takeWork();
    };
    const checkedAs = (jobId: string) =>
      answer(jobId, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });
    // The first look at a host with no check yet, then the window's own check, both answered.
    const checkedInWindowAt = async (before: number, inside: number, packages: Partial<PackageFacts> = {}) => {
      const [first] = await nightlyAt(before, packages);
      await checkedAs(first!.id);
      const [tonight, ...more] = await nightlyAt(inside, packages);
      expect(tonight).toMatchObject({ action: "check_packages", requestedBy: "Autoheal" });
      expect(more).toEqual([]);
      await checkedAs(tonight!.id);
    };
    const upgradesAsked = () =>
      controlPlane.services.databaseHandle.database
        .select()
        .from(jobs)
        .where(eq(jobs.action, "upgrade_packages"))
        .all();

    // 25 October 2026 in Lisbon: at 01:00 UTC the clocks go from 02:00 back to 01:00, so 01:30 to 01:45 comes twice,
    // at 00:30 and at 01:30 UTC, with 01:50 and then 01:10 on the host's clock in between.
    describe("where the clocks go back and the window comes twice", () => {
      beforeEach(async () => {
        await windowFrom("01:30", "01:45");
      });

      it("asks for nothing while the host's clock reads outside the window between its two readings", async () => {
        await checkedInWindowAt(at(10, 24, 22, 0), at(10, 25, 0, 32));
        // Tonight's check answered as the first reading closed: nothing was asked in it.
        expect(await nightlyAt(at(10, 25, 0, 50))).toEqual([]);
        expect(await nightlyAt(at(10, 25, 1, 10))).toEqual([]);
        expect(upgradesAsked()).toEqual([]);
      });

      it("upgrades in the second reading from the first reading's check, by its close", async () => {
        await checkedInWindowAt(at(10, 24, 22, 0), at(10, 25, 0, 44));
        expect(await nightlyAt(at(10, 25, 0, 50))).toEqual([]);

        const fixes = await nightlyAt(at(10, 25, 1, 31));

        expect(fixes).toMatchObject([{ action: "upgrade_packages", packages: ["openssl", "linux-image-amd64"] }]);
        expect(fixes[0]).toMatchObject({ startBy: at(10, 25, 1, 45) });
      });

      it("upgrades once: what the first reading asked for is not asked again in the second", async () => {
        await checkedInWindowAt(at(10, 24, 22, 0), at(10, 25, 0, 32));
        const [fixes] = await nightlyAt(at(10, 25, 0, 33));
        // Its latest start is the first reading's close, not the last close of the night.
        expect(fixes).toMatchObject({ action: "upgrade_packages", startBy: at(10, 25, 0, 45) });
        await answer(fixes!.id, { succeeded: true, outcome: "Upgraded openssl, linux-image-amd64.", output: null });
        const [after] = await takeWork();
        await checkedAs(after!.id);

        expect(await nightlyAt(at(10, 25, 0, 50))).toEqual([]);
        expect(await nightlyAt(at(10, 25, 1, 31))).toEqual([]);
        expect(await nightlyAt(at(10, 25, 1, 44))).toEqual([]);
        expect(upgradesAsked()).toHaveLength(1);
      });
    });

    // 1 November 2026, an ordinary night.
    it("does not hand out an upgrade asked in the window and collected after its close, nor ask again", async () => {
      await windowFrom("01:30", "01:45");
      await checkedInWindowAt(at(10, 31, 22, 0), at(11, 1, 1, 31));
      await lookAt(at(11, 1, 1, 44));
      expect(upgradesAsked()).toMatchObject([{ status: "pending", startBy: at(11, 1, 1, 45) }]);

      controlPlane.clock.now = at(11, 1, 1, 45, 10);
      await report();
      expect(await takeWork()).toEqual([]);

      expect(upgradesAsked()).toMatchObject([
        { status: "failed", deliveredAt: null, outcome: HOST_PACKAGE_OUTCOMES.windowClosed },
      ]);
      controlPlane.services.hostPackages.tick();
      expect(await takeWork()).toEqual([]);
      expect(upgradesAsked()).toHaveLength(1);
    });

    it("hands out an upgrade a person asked for outside the window: no window holds it", async () => {
      const narrow = { securityInWindow: true, windowStart: "01:30", windowEnd: "01:45" };
      await admin.put(API_ROUTES.hostUpdateSettings, narrow);
      await checked();
      expect(windowClosesAt(narrow, "Europe/Lisbon", controlPlane.clock.now)).toBeNull();
      expect((await ask({ action: "upgrade_packages", packages: ["openssl"] })).statusCode).toBe(200);

      controlPlane.clock.now += 5 * 60_000;
      const [asked] = await takeWork();

      expect(asked).toMatchObject({ action: "upgrade_packages", packages: ["openssl"] });
      expect(asked).not.toHaveProperty("startBy");
      expect(upgradesAsked()).toMatchObject([{ status: "delivered", startBy: null }]);
    });

    // 28 March 2027 in Lisbon: at 01:00 UTC the clocks jump from 01:00 to 02:00, so 00:30 to 01:30 ends at the jump.
    it("ends the window where the clocks jump over the rest of it", async () => {
      await windowFrom("00:30", "01:30");
      await checkedInWindowAt(at(3, 27, 22, 0, 0, 2027), at(3, 28, 0, 40, 0, 2027));

      const [fixes] = await nightlyAt(at(3, 28, 0, 41, 0, 2027));

      expect(fixes).toMatchObject({ action: "upgrade_packages", startBy: at(3, 28, 1, 0, 0, 2027) });
    });

    it("asks for nothing once the clocks have jumped past the window, however lately it opened", async () => {
      await windowFrom("00:30", "01:30");
      await checkedInWindowAt(at(3, 27, 22, 0, 0, 2027), at(3, 28, 0, 58, 0, 2027));
      // 02:10 on the host's clock, forty minutes after a window an hour long opened.
      expect(await nightlyAt(at(3, 28, 1, 10, 0, 2027))).toEqual([]);
      expect(upgradesAsked()).toEqual([]);
    });

    it("lets a window past midnight run to its close on the next day", async () => {
      await windowFrom("23:00", "02:00");
      // Summer time in Lisbon: 23:00 is 22:00 UTC, and 02:00 the next day is 01:00 UTC.
      await checkedInWindowAt(at(10, 21, 21, 0), at(10, 21, 23, 30));
      const [fixes] = await nightlyAt(at(10, 21, 23, 31));
      expect(fixes).toMatchObject({ action: "upgrade_packages", startBy: at(10, 22, 1, 0) });
    });

    it("counts the window by UTC for a host whose time zone this machine does not know", async () => {
      const elsewhere = { timeZone: ZONE_NOT_KNOWN_HERE };
      await checkedInWindowAt(at(10, 21, 1, 0), at(10, 21, 3, 30), elsewhere);
      const [fixes] = await nightlyAt(at(10, 21, 3, 31), elsewhere);
      expect(fixes).toMatchObject({ action: "upgrade_packages", startBy: at(10, 21, 5, 0) });
    });
  });

  // Lord Howe Island's clocks go back half an hour: on 4 April 2027, 02:00 becomes 01:30, at 15:00 UTC on the 3rd.
  describe("until when a window stays open, by the clock's own readings", () => {
    const LORD_HOWE = "Australia/Lord_Howe";
    const window = { securityInWindow: true, windowStart: "01:40", windowEnd: "01:50" };
    const utc = (hour: number, minute: number) => Date.UTC(2027, 3, 3, hour, minute);

    it("closes each reading of a window a half-hour change repeats at its own end, and is shut between them", () => {
      expect(windowClosesAt(window, LORD_HOWE, utc(14, 45))).toBe(utc(14, 50));
      expect(windowClosesAt(window, LORD_HOWE, utc(14, 55))).toBeNull();
      expect(windowClosesAt(window, LORD_HOWE, utc(15, 5))).toBeNull();
      expect(windowClosesAt(window, LORD_HOWE, utc(15, 15))).toBe(utc(15, 20));
      expect(windowClosesAt(window, LORD_HOWE, utc(15, 25))).toBeNull();
    });

    it("names both readings by the one first opening, so the night is one night", () => {
      expect(windowOpenedAt(window, LORD_HOWE, utc(14, 45))).toBe(utc(14, 40));
      expect(windowOpenedAt(window, LORD_HOWE, utc(15, 15))).toBe(utc(14, 40));
    });

    it("gives an ordinary window its close, the last minute included, and none to a moment outside", () => {
      const usual = { securityInWindow: true, windowStart: "03:00", windowEnd: "05:00" };
      expect(windowClosesAt(usual, "UTC", Date.UTC(2026, 9, 21, 3, 0))).toBe(Date.UTC(2026, 9, 21, 5, 0));
      expect(windowClosesAt(usual, "UTC", Date.UTC(2026, 9, 21, 4, 59, 59))).toBe(Date.UTC(2026, 9, 21, 5, 0));
      expect(windowClosesAt(usual, "UTC", Date.UTC(2026, 9, 21, 5, 0))).toBeNull();
      expect(windowClosesAt(usual, "UTC", Date.UTC(2026, 9, 21, 2, 59, 59))).toBeNull();
    });
  });

  it("opens the window by UTC for a host that names a time zone this machine does not know", async () => {
    await checked();
    await report({ timeZone: ZONE_NOT_KNOWN_HERE });

    controlPlane.clock.now = IN_WINDOW;
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);

    controlPlane.clock.now = IN_WINDOW_BY_UTC;
    await report({ timeZone: ZONE_NOT_KNOWN_HERE });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toMatchObject([{ action: "check_packages", requestedBy: "Autoheal" }]);
  });

  it("outside the window, or when the owner said no, takes nothing by itself", async () => {
    await checked();
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);

    const saved = await admin.put(API_ROUTES.hostUpdateSettings, {
      securityInWindow: false,
      windowStart: "03:00",
      windowEnd: "05:00",
    });
    // HPU-004: settings sent without an interval keep the night alone, as before.
    expect(saved.json<HostUpdateSettingsView>()).toEqual({
      securityInWindow: false,
      windowStart: "03:00",
      windowEnd: "05:00",
      checkEvery: "nightly",
      notices: "tasks",
    });
    controlPlane.clock.now = IN_WINDOW;
    await report();
    controlPlane.services.hostPackages.tick();
    const [nightlyCheck] = await takeWork();
    await answer(nightlyCheck!.id, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });
    controlPlane.services.hostPackages.tick();

    expect(await takeWork()).toEqual([]);
    expect(controlPlane.services.hostPackages.view(hostId).automatic).toEqual([]);
  });

  it("checks a host as soon as its .env allows it, not at night, and an hour apart while that fails", async () => {
    controlPlane.services.hostPackages.tick();
    const [first] = await takeWork();
    expect(first).toMatchObject({ action: "check_packages", requestedBy: "Autoheal" });
    await answer(first!.id, { succeeded: false, outcome: "It failed: E: Temporary failure resolving", output: null });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);

    controlPlane.clock.now += HOST_PACKAGE_FIRST_CHECK_RETRY_MILLISECONDS + 60_000;
    await report();
    controlPlane.services.hostPackages.tick();
    const [again] = await takeWork();
    await answer(again!.id, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });
    // An hour later the admin's session has expired: what the page would show, read directly.
    expect(controlPlane.services.hostPackages.view(hostId).packages.map(({ name }) => name)).toContain("openssl");

    // Checked once: the nightly check does the rest.
    controlPlane.clock.now += HOST_PACKAGE_FIRST_CHECK_RETRY_MILLISECONDS + 60_000;
    await report();
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);
  });

  it("keeps the confirmed inventory through lock contention and coalesces a local change with a manual check", async () => {
    await checked(CHECK);
    const before = await view();
    controlPlane.clock.now += 120000;
    await report({ databaseChangedAt: controlPlane.clock.now - 90000 });
    await checked({ ...NOTHING, refreshed: false, refreshProblem: "E: Could not get lock /var/lib/apt/lists/lock" });
    expect(await view()).toMatchObject({
      checkedAt: before.checkedAt,
      packages: before.packages,
      keptBack: before.keptBack,
      needsRepair: false,
      refreshed: false,
    });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);
    controlPlane.clock.now += 1000;
    await checked(NOTHING);
    expect(await view()).toMatchObject({
      checkedAt: controlPlane.clock.now,
      refreshed: true,
      packages: [],
      needsRepair: false,
    });
  });

  it("checks again by itself once packages changed on the host, after its package database is left alone", async () => {
    await checked();
    controlPlane.clock.now += 10 * 60_000;
    const byHand = controlPlane.clock.now;
    // An upgrade in a terminal, on its way: the lists wait for it.
    await report({ databaseChangedAt: byHand });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);

    // Left alone a while: one check, and one only for that change, whatever came of it.
    controlPlane.clock.now = byHand + HOST_PACKAGE_QUIET_MILLISECONDS;
    await report({ databaseChangedAt: byHand });
    controlPlane.services.hostPackages.tick();
    const [check] = await takeWork();
    expect(check).toMatchObject({ action: "check_packages", requestedBy: "Autoheal" });
    await answer(check!.id, { succeeded: false, outcome: "It failed: E: Temporary failure resolving", output: null });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);

    // Never while a package job is on its way; the check after Autoheal's own upgrade covers what it changed.
    controlPlane.clock.now += 60_000;
    expect((await ask({ action: "upgrade_packages", packages: ["openssl"] })).statusCode).toBe(200);
    const [upgrade] = await takeWork();
    const upgraded = controlPlane.clock.now;
    controlPlane.clock.now += HOST_PACKAGE_QUIET_MILLISECONDS;
    await report({ databaseChangedAt: upgraded });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);
    await answer(upgrade!.id, { succeeded: true, outcome: "Upgraded openssl.", output: null });
    const [after] = await takeWork();
    await answer(after!.id, { succeeded: true, outcome: "Checked.", output: null, packages: NOTHING });
    controlPlane.clock.now += HOST_PACKAGE_QUIET_MILLISECONDS;
    await report({ databaseChangedAt: upgraded });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);
  });

  it("checks nothing on a host whose .env keeps its packages off", async () => {
    await report({ setting: "off" });
    controlPlane.services.hostPackages.tick();
    expect(await takeWork()).toEqual([]);
  });

  it("takes window times as HH:MM only", async () => {
    const refused = await admin.put(API_ROUTES.hostUpdateSettings, {
      securityInWindow: true,
      windowStart: "3am",
      windowEnd: "05:00",
    });
    expect(refused.statusCode).toBe(400);
  });

  it("refuses a window that ends when it starts, which would never open, and keeps one past midnight", async () => {
    const window = (windowStart: string, windowEnd: string) =>
      admin.put(API_ROUTES.hostUpdateSettings, { securityInWindow: true, windowStart, windowEnd });

    expect((await window("03:00", "03:00")).statusCode).toBe(400);
    expect((await window("23:00", "01:00")).statusCode).toBe(200);
  });

  describe("a reboot a reminder asks for", () => {
    const REMINDED = { action: "reboot", packages: [], onlyIfNeeded: true };
    const REFUSED = { error: "reboot_not_confirmed" };
    const needy = { kernelWaiting: "6.12.57+deb13-amd64" };
    const rebootsWaiting = async () => (await takeWork()).filter(({ action }) => action === "reboot").length;

    it("is taken only while the host says it needs one, and a person's own at any time", async () => {
      expect(await view()).toMatchObject({ rebootRequired: false, rebootUnconfirmed: false });
      const refused = await ask(REMINDED);
      expect([refused.statusCode, refused.json()]).toEqual([409, expect.objectContaining(REFUSED)]);
      expect(await rebootsWaiting()).toBe(0);

      expect((await ask({ action: "reboot" })).statusCode).toBe(200);
      expect(await rebootsWaiting()).toBe(1);
    });

    it("is taken once for one need: not again while the host goes down, is away, or is back clean", async () => {
      await report(needy);
      expect(await view()).toMatchObject({ rebootRequired: true, rebootUnconfirmed: false });
      expect((await ask(REMINDED)).statusCode).toBe(200);
      expect((await ask(REMINDED)).json()).toMatchObject({ error: "host_packages_busy" });
      const [job] = await takeWork();
      await answer(job!.id, { succeeded: true, outcome: "Rebooting the host now.", output: null });

      controlPlane.clock.now += 5_000;
      await report(needy);
      expect(await view()).toMatchObject({ rebootRequired: true, rebootUnconfirmed: true });
      expect((await ask(REMINDED)).json()).toMatchObject(REFUSED);

      controlPlane.clock.now += HOST_SILENT_AFTER_MILLISECONDS + 1;
      expect((await ask(REMINDED)).json()).toMatchObject(REFUSED);

      await report({}, NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(await view()).toMatchObject({ rebootRequired: false, rebootUnconfirmed: false });
      expect((await ask(REMINDED)).json()).toMatchObject(REFUSED);
      expect(await rebootsWaiting()).toBe(0);
    });

    // FIX-236: a reboot's services are judged on the containers its host ran, not on what else a report left out.
    describe("a reboot asked after a report that left something out to fit", () => {
      const app = containerSnapshot({ name: "app", state: "running", health: "healthy" });
      const reportAs = async (overrides: Partial<Heartbeat>, bootId = BOOT, uptimeSeconds = 86_400) => {
        const response = await controlPlane.runnerApp.inject({
          method: "POST",
          url: RUNNER_ROUTES.heartbeat,
          payload: heartbeatWith({
            dryRun: false,
            containers: [app],
            host: hostHealth({ bootId, uptimeSeconds, packages: facts() }),
            ...overrides,
          }),
          headers: { authorization: `Bearer ${token}` },
        });
        expect(response.statusCode, response.body).toBe(200);
      };
      const rebootJob = () => {
        const { database } = controlPlane.services.databaseHandle;
        return database.select().from(jobs).where(eq(jobs.action, "reboot")).all().at(-1)!;
      };
      // Asked, handed to the host, acknowledged by its runner, and the host back from a new boot with the app well.
      const rebootedAfter = async (lastReport: Partial<Heartbeat>) => {
        await checked();
        await reportAs({});
        await reportAs(lastReport);
        expect((await ask({ action: "reboot" })).statusCode).toBe(200);
        const [reboot] = await takeWork();
        await answer(reboot!.id, { succeeded: true, outcome: "Rebooting the host now.", output: null });
        expect(rebootJob().status).toBe("delivered");
        controlPlane.clock.now += 60_000;
        await reportAs({}, NEXT_BOOT, JUST_BOOTED_SECONDS);
      };

      it("ends well at the host's first report after the boot when only what depends on what was left out", async () => {
        await rebootedAfter({ topology: undefined, trimmed: ["topology"] });
        expect(rebootJob()).toMatchObject({ status: "succeeded" });
      });

      it("ends the same way as one asked after a whole report", async () => {
        await rebootedAfter({});
        expect(rebootJob()).toMatchObject({ status: "succeeded" });
      });

      it("is not called recovered when the list of containers before it was not that moment's", async () => {
        await rebootedAfter({ containersStale: true });
        expect(rebootJob().status).not.toBe("succeeded");
        expect(JSON.parse(rebootJob().rebootServices!)).toMatchObject({
          expected: null,
          missing: ["inventory unverified"],
        });
      });
    });

    // FIX-228: asked for one need on one boot, and handed out only while that still stands as the host collects it.
    describe("collected a while after it was asked", () => {
      const lastReboot = () => {
        const { database } = controlPlane.services.databaseHandle;
        return database.select().from(jobs).where(eq(jobs.action, "reboot")).all().at(-1)!;
      };
      const askedThenLater = async () => {
        await report(needy);
        expect((await ask(REMINDED)).statusCode).toBe(200);
        controlPlane.clock.now += 90_000;
      };

      it.each([
        ["rebooted by hand since, and back clean", {}, HOST_PACKAGE_OUTCOMES.rebootedSince],
        ["rebooted by hand since, and back needing one again", needy, HOST_PACKAGE_OUTCOMES.rebootedSince],
      ])("is not handed to a host %s", async (_how, packages, outcome) => {
        await askedThenLater();
        await report(packages, NEXT_BOOT, JUST_BOOTED_SECONDS);

        expect(await rebootsWaiting()).toBe(0);
        expect(lastReboot()).toMatchObject({ status: "failed", deliveredAt: null, outcome });
      });

      it("is not handed to a host that no longer says it needs one, on the same boot", async () => {
        await askedThenLater();
        await report({});

        expect(await rebootsWaiting()).toBe(0);
        expect(lastReboot()).toMatchObject({ status: "failed", outcome: HOST_PACKAGE_OUTCOMES.rebootNoLongerNeeded });
      });

      it("is not handed out on a reading that does not say either way", async () => {
        await askedThenLater();
        // The names with no marker: a reading made halfway.
        await report({ rebootPackages: ["libc6"] });

        expect(await rebootsWaiting()).toBe(0);
        expect(lastReboot()).toMatchObject({ status: "failed", outcome: HOST_PACKAGE_OUTCOMES.rebootNeedUnknown });
      });

      it("is handed out, once, to a host on the same boot that still needs it", async () => {
        await askedThenLater();
        await report(needy);

        expect(await rebootsWaiting()).toBe(1);
        expect(await rebootsWaiting()).toBe(0);
        expect(lastReboot()).toMatchObject({ status: "delivered", neededOnBoot: BOOT });
      });

      it("leaves a person's own reboot alone, whatever the host needs", async () => {
        expect((await ask({ action: "reboot" })).statusCode).toBe(200);
        controlPlane.clock.now += 90_000;
        await report({}, NEXT_BOOT, JUST_BOOTED_SECONDS);

        expect(lastReboot().neededOnBoot).toBeNull();
        expect(await rebootsWaiting()).toBe(1);
      });
    });

    it("is taken between reports while the host's live stats show it is there", async () => {
      await report(needy);
      controlPlane.clock.now += POWER.silentAfterMilliseconds;
      await runner("POST", RUNNER_ROUTES.metrics, { host: hostMetrics(), containers: [] });
      expect((await ask(REMINDED)).statusCode).toBe(200);
    });

    it("is not left waiting for a host that went down by hand: it would take it down again once back", async () => {
      await report(needy);
      controlPlane.clock.now += POWER.silentAfterMilliseconds;
      // Its page still shows it online, by a report that is no older than most.
      expect(await view()).toMatchObject({ rebootRequired: true, rebootUnconfirmed: false });
      expect((await ask(REMINDED)).json()).toMatchObject(REFUSED);
      await report({}, NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(await rebootsWaiting()).toBe(0);
    });

    it("is taken again when the host refused the first, and when it came back still needing one", async () => {
      await report(needy);
      await ask(REMINDED);
      const [refused] = await takeWork();
      const why = "Not rebooting: a Proxmox backup is running on this node.";
      await answer(refused!.id, { succeeded: false, outcome: why, output: null });
      expect(await view()).toMatchObject({ rebootRequired: true, rebootUnconfirmed: false });
      expect((await ask(REMINDED)).statusCode).toBe(200);
      await takeWork();

      controlPlane.clock.now += 3 * 60_000;
      await report(needy, NEXT_BOOT, JUST_BOOTED_SECONDS);
      expect(await view()).toMatchObject({ rebootRequired: true, rebootUnconfirmed: false });
      expect((await ask(REMINDED)).statusCode).toBe(200);
    });

    it("waits for a reading of the host: an old one says nothing of what it needs now", async () => {
      await report(needy);
      controlPlane.clock.now += HOST_HEALTH_STALE_AFTER_MILLISECONDS + 1;
      await runner("POST", RUNNER_ROUTES.heartbeat, heartbeatWith({ dryRun: false, host: null }));

      expect(await view()).toMatchObject({ rebootRequired: true, rebootUnconfirmed: true });
      expect((await ask(REMINDED)).json()).toMatchObject(REFUSED);
    });
  });

  it("knows a reboot happened when the host comes back from a new boot, if its runner could not say", async () => {
    const reboot = (await ask({ action: "reboot" })).json<JobView>();
    await takeWork();
    controlPlane.clock.now += 3 * 60_000;

    await report({}, NEXT_BOOT, JUST_BOOTED_SECONDS);

    const job = (await admin.get(apiPath(API_ROUTES.job, { jobId: reboot.id }))).json<JobView>();
    expect(job).toMatchObject({ status: "succeeded", outcome: "Rebooted: the host was back 3 min later." });
  });
});
