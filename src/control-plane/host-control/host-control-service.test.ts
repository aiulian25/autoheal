import type { NetworkReport } from "../../shared/networks.js";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  runnerTokenOf,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { containerSnapshot, heartbeatWith, hostHealth } from "../../../test/support/inventory.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import {
  API_ERRORS,
  API_ROUTES,
  apiPath,
  type ContainerView,
  type EnrolledHostView,
  type HostControlView,
  type HostView,
  type JobView,
} from "../../shared/api.js";
import {
  RUNNER_ROUTES,
  type ContainerSnapshot,
  type Heartbeat,
  type HeartbeatResponse,
  type PackageFacts,
  type UnusedImage,
  type WorkResponse,
} from "../../shared/protocol.js";
import {
  AUDIT_ACTIONS,
  BYTES_PER_GIBIBYTE,
  IGNORE_EVERY_VERSION,
  KEPT_IMAGE_TAG_SUFFIX,
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_HOUR,
  RESTART_CHOICE,
  UPDATE_CHOICE,
  CHECKPOINT_COVERAGE,
} from "../../shared/constants.js";
import type { Actor } from "../audit/audit-log.js";
import { auditEvents, hosts, ignoredVersions, users } from "../database/schema.js";

const update = { status: "available" as const, checkedAt: 1, remoteDigest: `sha256:${"c".repeat(64)}` };
// Sunday 25 October 2026, 03:30 in London: inside the default window, the clocks just gone back.
const IN_SUNDAY_WINDOW = Date.UTC(2026, 9, 25, 3, 30);
const NEXT_SUNDAY_OPENS = Date.UTC(2026, 9, 25, 3, 0);
// As a runner on newer time-zone data may name one: nothing this machine has heard of.
const ZONE_NOT_KNOWN_HERE = "Mars/Jezero";
const packages: PackageFacts = {
  setting: "off",
  unsupported: null,
  unattendedUpgrades: false,
  rebootPackages: [],
  kernelWaiting: null,
  timeZone: "Europe/Lisbon",
  recentChanges: [],
};

describe("what each host's page lets Autoheal do on its own", () => {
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
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  // A live host with paperless, its database, and the runner's own container, protected.
  async function report(
    dryRun = false,
    more: ContainerSnapshot[] = [],
    networks?: NetworkReport[],
    facts: PackageFacts = packages,
  ): Promise<HeartbeatResponse> {
    const response = await controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      payload: heartbeatWith({
        dryRun,
        protectedContainers: ["autoheal"],
        host: hostHealth({ packages: facts }),
        ...(networks === undefined ? {} : { networks }),
        containers: [
          containerSnapshot({ name: "paperless", image: "ghcr.io/paperless-ngx/paperless-ngx:2", update }),
          containerSnapshot({ name: "paperless-db", image: "postgres:16-alpine" }),
          containerSnapshot({ name: "autoheal", image: "autoheal:local" }),
          ...more,
        ],
      }),
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
    return response.json<HeartbeatResponse>();
  }
  const containers = async () => (await admin.get(`${API_ROUTES.containers}?hostId=${hostId}`)).json<ContainerView[]>();
  const byName = async (name: string) => (await containers()).find((container) => container.name === name)!;
  const tick = (payload: object, client = admin) =>
    client.put(apiPath(API_ROUTES.containerControls, { hostId }), payload);
  const control = async () => (await admin.get(apiPath(API_ROUTES.hostControl, { hostId }))).json<HostControlView>();
  const takeWork = async () =>
    (
      await controlPlane.runnerApp.inject({
        method: "GET",
        url: RUNNER_ROUTES.work,
        headers: { authorization: `Bearer ${token}` },
      })
    ).json<WorkResponse>().jobs;

  it("asks first for everything on a host added now, and tells its runner so", async () => {
    const answer = await report();

    expect(answer.control).toEqual({
      restartByDefault: false,
      restart: { paperless: false, "paperless-db": false, autoheal: false },
      whenFailingByDefault: "ask",
      whenFailing: { paperless: "ask", "paperless-db": "ask", autoheal: "ask" },
      undoFailedUpdates: [],
      clearBuildCache: false,
      restartsResetAt: {},
      // Nothing is left out of any copy until a person says so.
      checkpointExceptions: {},
    });
    expect((await byName("paperless")).byItself).toEqual({
      restart: "ask",
      update: "ask",
      restartLock: null,
      updateLock: null,
    });
    expect((await byName("paperless-db")).byItself.updateLock).toBe("database");
    expect((await byName("autoheal")).byItself).toMatchObject({ restartLock: "protected", updateLock: "protected" });
    expect(await control()).toMatchObject({
      restartDefault: "ask",
      updateDefault: "ask",
      imageCleanup: "off",
      nextCleanupAt: null,
    });
  });

  it("clears a container's restarts this hour, and tells its runner with each answer for an hour", async () => {
    const resetPath = (containerName: string) => apiPath(API_ROUTES.restartsReset, { hostId, containerName });
    // A runner from before restart waits takes no reset.
    await report();
    expect((await admin.post(resetPath("paperless"))).json()).toEqual({ error: "restart_reset_unsupported" });

    const againAt = controlPlane.clock.now + 30 * 60_000;
    const answer = async () =>
      (
        await controlPlane.runnerApp.inject({
          method: "POST",
          url: RUNNER_ROUTES.heartbeat,
          payload: heartbeatWith({
            dryRun: false,
            protectedContainers: ["autoheal"],
            containers: [containerSnapshot({ name: "paperless" })],
            restartBudget: { paperless: 2 },
            restartWait: { paperless: { againAt, looksAgainAt: null } },
          }),
          headers: { authorization: `Bearer ${token}` },
        })
      ).json<HeartbeatResponse>();
    const host = async () => (await admin.get(API_ROUTES.hosts)).json<HostView[]>().find((each) => each.id === hostId)!;
    expect((await answer()).control?.restartsResetAt).toEqual({});
    expect(await host()).toMatchObject({
      restartBudget: { paperless: 2 },
      restartWait: { paperless: { againAt, looksAgainAt: null } },
      restartResets: {},
    });

    const asked = controlPlane.clock.now;
    expect((await admin.post(resetPath("paperless"))).statusCode).toBe(204);
    expect((await host()).restartResets).toEqual({ paperless: asked });
    expect((await answer()).control?.restartsResetAt).toEqual({ paperless: asked });
    const audited = controlPlane.services.databaseHandle.database
      .select()
      .from(auditEvents)
      .all()
      .filter((event) => event.action === "container.restarts_reset");
    expect(audited.map((event) => JSON.parse(event.detailsJson) as unknown)).toEqual([{ containerName: "paperless" }]);

    expect((await admin.post(resetPath("gone"))).json()).toEqual({ error: "container_not_found" });
    // After the hour the restarts it cleared would have left the window anyway: it is no longer sent.
    controlPlane.clock.now += 60 * 60_000;
    expect((await answer()).control?.restartsResetAt).toEqual({});
  });

  it("answers for one container or several, and the runner and the update rules follow", async () => {
    await report();

    expect((await tick({ names: ["paperless", "paperless-db"], restart: "restart" })).statusCode).toBe(204);
    expect((await tick({ names: ["paperless"], update: "apply" })).statusCode).toBe(204);

    expect((await byName("paperless")).byItself).toMatchObject({ restart: "restart", update: "apply" });
    expect((await byName("paperless")).update.policy).toBe("auto");
    expect((await byName("paperless-db")).byItself).toMatchObject({ restart: "restart", update: "ask" });
    expect((await report()).control?.restart).toEqual({ paperless: true, "paperless-db": true, autoheal: false });
  });

  it("only tells about one container, and never updates it: its runner neither restarts nor asks", async () => {
    await report();
    await controlPlane.services.detectorService.run();
    expect((await tick({ names: ["paperless"], restart: "tell", update: "never" })).statusCode).toBe(204);

    const paperless = await byName("paperless");
    expect(paperless.byItself).toMatchObject({ restart: "tell", update: "never" });
    expect(paperless.update.policy).toBe("off");
    const control = (await report()).control!;
    // A runner from before telling reads restart: false, and asks first instead.
    expect(control.restart.paperless).toBe(false);
    expect(control.whenFailing?.paperless).toBe("tell");
    await controlPlane.services.detectorService.run();
    const titles = (await admin.get(API_ROUTES.tasks)).json<{ title: string }[]>().map((task) => task.title);
    expect(titles).not.toContain("Update paperless on Alder");
    const updateJob = await admin.post(apiPath(API_ROUTES.containerActions, { hostId, containerName: "paperless" }), {
      action: "update",
    });
    expect(updateJob.json()).toEqual({ error: "job_unavailable" });

    await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { restartDefault: "tell" });
    expect((await report()).control).toMatchObject({ restartByDefault: false, whenFailingByDefault: "tell" });
    // Going unwatched is one container's answer, never a whole host's.
    const unwatchedHost = await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { restartDefault: "ignore" });
    expect(unwatchedHost.statusCode).toBe(400);
  });

  it("leaves one container unwatched: no problem shown, not counted while stopped, and its runner told", async () => {
    const nightly = containerSnapshot({
      name: "nightly",
      image: "busybox:1",
      state: "exited",
      health: "none",
      exitCode: 1,
    });
    await report(false, [nightly]);
    const alder = async () => (await admin.get(API_ROUTES.hosts)).json<HostView[]>()[0]!;
    expect(await alder()).toMatchObject({ containerCount: 4, runningCount: 3, problemCount: 1 });

    expect((await tick({ names: ["nightly"], restart: "ignore" })).statusCode).toBe(204);
    expect(await byName("nightly")).toMatchObject({ problem: null, byItself: { restart: "ignore" } });
    expect(await alder()).toMatchObject({ containerCount: 3, runningCount: 3, problemCount: 0 });
    const control = (await report(false, [nightly])).control!;
    expect(control.whenFailing?.nightly).toBe("ignore");
    expect(control.restart.nightly).toBe(false);
  });

  it("gives a container to Ollama: its runner restarts it first, and undoes a new image that fails at once", async () => {
    await report();
    expect((await tick({ names: ["paperless"], restart: "repair", update: "always" })).statusCode).toBe(204);

    const paperless = await byName("paperless");
    expect(paperless.byItself).toMatchObject({ restart: "repair", update: "always" });
    expect(paperless.update.policy).toBe("always");
    const control = (await report()).control!;
    expect(control.restart.paperless).toBe(true);
    expect(control.whenFailing?.paperless).toBe("restart");
    expect(control.undoFailedUpdates).toEqual(["paperless"]);
    // A database waits for a person, whatever else it is given.
    expect((await tick({ names: ["paperless-db"], update: "always" })).json()).toMatchObject({
      error: "control_locked",
    });
  });

  it("refuses a tick that is fixed, and a container the host does not have", async () => {
    await report();

    expect((await tick({ names: ["paperless-db"], update: "apply" })).json()).toMatchObject({
      error: "control_locked",
    });
    expect((await tick({ names: ["autoheal"], restart: "restart" })).statusCode).toBe(409);
    expect((await tick({ names: ["nextcloud"], restart: "restart" })).statusCode).toBe(404);
    expect((await tick({ names: ["paperless"] })).statusCode).toBe(400);
    expect((await tick({ names: ["paperless"], restart: true })).statusCode).toBe(400);
  });

  it("keeps its hands off the old container an update keeps aside: no tick, no update, but a person's to start", async () => {
    const parked = containerSnapshot({
      name: "paperless-autoheal-old",
      image: "ghcr.io/paperless-ngx/paperless-ngx:2",
      state: "exited",
      exitCode: 143,
      updatePolicy: "auto",
      update,
    });
    const answer = await report(false, [parked]);
    const act = (action: string) =>
      admin.post(apiPath(API_ROUTES.containerActions, { hostId, containerName: parked.name }), { action });

    expect(answer.control?.restart[parked.name]).toBe(false);
    expect(await byName(parked.name)).toMatchObject({
      handsOff: "parked",
      byItself: { restart: "ask", update: "ask", restartLock: "parked", updateLock: "parked" },
      update: { status: "available", policy: "off" },
      problem: null,
    });
    expect((await tick({ names: [parked.name], update: "apply" })).statusCode).toBe(409);
    expect((await act("update")).json()).toMatchObject({ error: "hands_off" });
    // Never held: a person may start, stop or remove it, as any other container.
    expect((await act("start")).json<JobView>()).toMatchObject({ action: "start", status: "pending" });
    expect((await act("logs")).json<JobView>()).toMatchObject({ action: "logs", status: "pending" });
  });

  it("keeps the host's own settings, and says when the next clean-up comes on a host that acts", async () => {
    await report(true);
    const saved = await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), {
      restartDefault: "restart",
      imageCleanup: "weekly",
      clearBuildCache: true,
    });

    expect(saved.json<HostControlView>()).toMatchObject({
      restartDefault: "restart",
      updateDefault: "ask",
      imageCleanup: "weekly",
      clearBuildCache: true,
      timeZone: "Europe/Lisbon",
      // Only watching: nothing is removed.
      nextCleanupAt: null,
    });
    expect((await report()).control).toMatchObject({ restartByDefault: true, clearBuildCache: true });
    expect((await control()).nextCleanupAt).toBe(NEXT_SUNDAY_OPENS);
    expect((await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), {})).statusCode).toBe(400);
  });

  it("reads a host's clock in UTC when it names a time zone this machine does not know, as when it names none", async () => {
    const facts = { ...packages, timeZone: ZONE_NOT_KNOWN_HERE };
    await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
    await report(false, [], undefined, facts);

    expect(await control()).toMatchObject({ timeZone: "UTC", nextCleanupAt: NEXT_SUNDAY_OPENS });
    controlPlane.clock.now = IN_SUNDAY_WINDOW;
    await report(false, [], undefined, facts);
    controlPlane.services.hostControl.tick();
    expect((await takeWork()).map(({ action }) => action)).toEqual(["prune_images"]);
  });

  describe("networks left behind", () => {
    const left: NetworkReport = {
      name: "wyrmrss_default",
      id: "net-wyrm",
      driver: "bridge",
      subnet: null,
      gateway: null,
      internal: false,
      project: "wyrmrss",
      projectHere: false,
      own: false,
      members: [],
    };
    const networks = [left, { ...left, name: "by-hand", project: null }];

    it("stay unless the host's page says to clear them", async () => {
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
      controlPlane.clock.now = IN_SUNDAY_WINDOW;
      await report(false, [], networks);
      controlPlane.services.hostControl.tick();
      expect((await takeWork()).map(({ action }) => action)).toEqual(["prune_images"]);
    });

    it("go with the nightly clean-up when it does, but never one a person made", async () => {
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly", clearLeftNetworks: true });
      controlPlane.clock.now = IN_SUNDAY_WINDOW;
      await report(false, [], networks);
      controlPlane.services.hostControl.tick();
      const work = await takeWork();
      expect(work.map(({ action }) => action)).toEqual(["prune_images", "remove_networks"]);
      expect(work[1]).toMatchObject({
        requestedBy: "Autoheal",
        removal: {
          names: ["wyrmrss_default"],
          evenIfStoppedNeedIt: false,
          // What it chose, as it was: the runner removes it only while it is still this.
          leftBehind: [{ name: "wyrmrss_default", id: "net-wyrm", project: "wyrmrss" }],
        },
      });
    });
  });

  describe("a mount a person said to leave out of copies", () => {
    const EXCEPTIONS = apiPath(API_ROUTES.checkpointExceptions, { hostId: "", containerName: "paperless" });
    const path = () => EXCEPTIONS.replace("/hosts//", `/hosts/${hostId}/`);
    const SHARED = { target: "/srv/docker", source: "/srv/docker" };

    it("is kept with who reviewed it and when, told to the host's runner, and covered again once withdrawn", async () => {
      await report();
      expect((await admin.get(path())).json()).toEqual([]);
      expect((await report()).control?.checkpointExceptions).toEqual({});

      const reviewed = await admin.put(path(), SHARED);
      expect(reviewed.statusCode).toBe(200);
      expect(reviewed.json()).toEqual([
        { ...SHARED, kind: "shared_directory", reviewedBy: "admin", reviewedAt: controlPlane.clock.now },
      ]);
      // Only where it is mounted and from where goes to the runner, which alone decides whether it is left out.
      expect((await report()).control?.checkpointExceptions).toEqual({
        paperless: [{ ...SHARED, kind: "shared_directory" }],
      });

      // Reviewed again from another folder of the host: that is what is kept, once.
      const moved = { target: "/srv/docker", source: "/mnt/projects" };
      expect((await admin.put(path(), moved)).json()).toHaveLength(1);
      expect((await report()).control?.checkpointExceptions).toEqual({
        paperless: [{ ...moved, kind: "shared_directory" }],
      });

      const withdrawn = await admin.delete(`${path()}?target=${encodeURIComponent("/srv/docker")}`);
      expect(withdrawn.json()).toEqual([]);
      expect((await report()).control?.checkpointExceptions).toEqual({});
      expect((await admin.delete(`${path()}?target=${encodeURIComponent("/srv/docker")}`)).json()).toEqual({
        error: "checkpoint_exception_not_found",
      });
    });

    it("keeps a review of its sockets and pipes apart from a review of the directory, each withdrawn on its own", async () => {
      await report();
      const SOCKETS = { target: "/srv/docker", source: "/srv/docker", kind: "runtime_objects" };
      await admin.put(path(), SHARED);
      expect((await admin.put(path(), SOCKETS)).json()).toHaveLength(2);
      expect((await report()).control?.checkpointExceptions).toEqual({
        paperless: expect.arrayContaining([{ ...SHARED, kind: "shared_directory" }, SOCKETS]),
      });

      const target = encodeURIComponent("/srv/docker");
      const left = await admin.delete(`${path()}?target=${target}&kind=runtime_objects`);
      expect(left.json()).toEqual([expect.objectContaining({ kind: "shared_directory" })]);
      expect((await admin.put(path(), { ...SHARED, kind: "everything" })).statusCode).toBe(400);
    });

    it("takes one mount of a container the host has, and nothing else", async () => {
      await report();
      expect((await admin.put(path(), { target: "/srv/docker" })).statusCode).toBe(400);
      expect((await admin.put(path(), { ...SHARED, everything: true })).statusCode).toBe(400);
      expect((await admin.put(path(), { ...SHARED, source: "" })).statusCode).toBe(400);
      const gone = path().replace("paperless", "no-such-container");
      expect((await admin.put(gone, SHARED)).json()).toEqual({ error: "container_not_found" });
      expect((await controlPlane.client().put(path(), SHARED)).statusCode).toBe(401);
      expect((await report()).control?.checkpointExceptions).toEqual({});

      for (let index = 0; index < CHECKPOINT_COVERAGE.exceptions; index += 1) {
        expect((await admin.put(path(), { target: `/shared/${index}`, source: `/srv/${index}` })).statusCode).toBe(200);
      }
      expect((await admin.put(path(), SHARED)).json()).toEqual({ error: "checkpoint_exception_limit" });
      // One already reviewed can still be reviewed again at the limit.
      expect((await admin.put(path(), { target: "/shared/0", source: "/srv/elsewhere" })).statusCode).toBe(200);
    });
  });

  describe("a scheduled clean-up that does not finish", () => {
    const TWENTY_MINUTES = 20 * 60 * 1000;
    const WINDOW_CLOSED = NEXT_SUNDAY_OPENS + 2 * MILLISECONDS_PER_HOUR + 60_000;
    const view = () => controlPlane.services.hostControl.view(hostId);
    const answerJob = (id: string, succeeded: boolean, outcome: string) =>
      controlPlane.runnerApp.inject({
        method: "POST",
        url: apiPath(RUNNER_ROUTES.jobResult, { jobId: id }),
        payload: { succeeded, outcome, output: null },
        headers: { authorization: `Bearer ${token}` },
      });
    const FELL_SHORT = "Partly done. Removed 1 of 2 images that were unused (listed at 8 MB).";
    // The host reports, the schedule looks, and what it asked for is taken.
    const attemptAt = async (moment: number) => {
      controlPlane.clock.now = moment;
      await report();
      controlPlane.services.hostControl.tick();
      controlPlane.services.hostControl.tick();
      return (await takeWork()).filter(({ action }) => action === "prune_images");
    };

    it("is tried again in the same window after a pause, three times in all, then waits for the next window and says this one was missed", async () => {
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
      const [first] = await attemptAt(IN_SUNDAY_WINDOW);
      await answerJob(first!.id, false, FELL_SHORT);

      // Not at once: after its pause, and the page says when.
      expect(await attemptAt(IN_SUNDAY_WINDOW + 60_000)).toEqual([]);
      expect(view().nextCleanupAt).toBe(IN_SUNDAY_WINDOW + TWENTY_MINUTES);
      const [second] = await attemptAt(IN_SUNDAY_WINDOW + TWENTY_MINUTES);
      await answerJob(second!.id, false, FELL_SHORT);
      const [third] = await attemptAt(IN_SUNDAY_WINDOW + 2 * TWENTY_MINUTES);
      await answerJob(third!.id, false, FELL_SHORT);

      // The window is still open, but it has had its three tries: the next start is next Sunday's.
      expect(await attemptAt(IN_SUNDAY_WINDOW + 3 * TWENTY_MINUTES)).toEqual([]);
      expect(view()).toMatchObject({
        nextCleanupAt: NEXT_SUNDAY_OPENS + 7 * MILLISECONDS_PER_DAY,
        missedCleanup: null,
      });

      controlPlane.clock.now = WINDOW_CLOSED;
      expect(view().missedCleanup).toEqual({ opensAt: NEXT_SUNDAY_OPENS, attempts: 3, lastOutcome: FELL_SHORT });

      // Next Sunday it runs again, and once that one is done nothing is missed any more.
      const [again] = await attemptAt(NEXT_SUNDAY_OPENS + 7 * MILLISECONDS_PER_DAY + 60_000);
      expect(again).toMatchObject({ action: "prune_images" });
      await answerJob(again!.id, true, "No image was unused.");
      expect(await attemptAt(NEXT_SUNDAY_OPENS + 7 * MILLISECONDS_PER_DAY + TWENTY_MINUTES)).toEqual([]);
      expect(view().missedCleanup).toBeNull();
    });

    it("is asked for again when its runner never collected it, and never twice while one is on its way", async () => {
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
      controlPlane.clock.now = IN_SUNDAY_WINDOW;
      await report();
      controlPlane.services.hostControl.tick();
      // On its way: every further look asks for nothing more.
      controlPlane.clock.now = IN_SUNDAY_WINDOW + 5 * 60_000;
      controlPlane.services.hostControl.tick();
      controlPlane.services.hostControl.tick();
      expect(view().cleanups.recent).toHaveLength(1);

      // Its runner never collected it and it expired: the week is not used up, and it is asked for again after the pause.
      expect(await attemptAt(IN_SUNDAY_WINDOW + 11 * 60_000)).toEqual([]);
      expect(view().cleanups.scheduled).toMatchObject({ status: "expired" });
      const retried = await attemptAt(IN_SUNDAY_WINDOW + 11 * 60_000 + TWENTY_MINUTES);
      expect(retried).toHaveLength(1);
      expect(view().cleanups.recent).toHaveLength(2);
    });

    it("asks for no second one while the first is still at work, however long that takes", async () => {
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
      // Collected by its runner, and not answered yet: past the pause between tries, it is still the only one.
      expect(await attemptAt(IN_SUNDAY_WINDOW)).toHaveLength(1);
      expect(await attemptAt(IN_SUNDAY_WINDOW + TWENTY_MINUTES + 60_000)).toEqual([]);
      expect(view().cleanups.recent).toHaveLength(1);
      expect(view().cleanups.scheduled).toMatchObject({ status: "delivered" });
    });

    it("says a window was missed when the host could not act in it, but not on a host whose schedule never ran", async () => {
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
      // Never ran: the Sunday before is no miss.
      controlPlane.clock.now = NEXT_SUNDAY_OPENS - 3 * MILLISECONDS_PER_DAY;
      expect(view().missedCleanup).toBeNull();

      const [first] = await attemptAt(IN_SUNDAY_WINDOW);
      await answerJob(first!.id, true, "No image was unused.");
      controlPlane.clock.now = WINDOW_CLOSED;
      expect(view().missedCleanup).toBeNull();

      // The next Sunday its runner is away for the whole window: nothing is asked of it, and the page says so.
      controlPlane.clock.now = NEXT_SUNDAY_OPENS + 7 * MILLISECONDS_PER_DAY + 60_000;
      controlPlane.services.hostControl.tick();
      controlPlane.clock.now = WINDOW_CLOSED + 7 * MILLISECONDS_PER_DAY;
      expect(view().missedCleanup).toEqual({
        opensAt: NEXT_SUNDAY_OPENS + 7 * MILLISECONDS_PER_DAY,
        attempts: 0,
        lastOutcome: null,
      });
      await report();
      expect((await takeWork()).filter(({ action }) => action === "prune_images")).toEqual([]);
    });

    // FIX-115: what the page names as next is a moment the scheduler acts at.
    describe("where a clock change falls on the window", () => {
      const narrowWindow = async () => {
        await admin.put(API_ROUTES.hostUpdateSettings, {
          securityInWindow: true,
          windowStart: "01:30",
          windowEnd: "01:45",
        });
        await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
      };
      // Sunday 25 October 2026 in Lisbon: 01:30 to 01:45 comes at 00:30 and again at 01:30 UTC.
      const utc = (hour: number, minute: number) => Date.UTC(2026, 9, 25, hour, minute);

      it("names the second opening between the two readings of a window the clocks repeat, and runs then", async () => {
        await narrowWindow();
        // 01:50 on the host's clock, past the first reading.
        expect(await attemptAt(utc(0, 50))).toEqual([]);
        expect(view().nextCleanupAt).toBe(utc(1, 30));
        // 01:10 on the host's clock, before the second.
        expect(await attemptAt(utc(1, 10))).toEqual([]);
        expect(view().nextCleanupAt).toBe(utc(1, 30));

        expect(await attemptAt(utc(1, 30))).toHaveLength(1);
      });

      it("holds a second try that falls between the readings until the second opening, within the one night's tries", async () => {
        await narrowWindow();
        const [first] = await attemptAt(utc(0, 40));
        await answerJob(first!.id, false, FELL_SHORT);
        // Its pause ends at 01:00 UTC, when the host's clock reads 01:00: not in the window.
        expect(view().nextCleanupAt).toBe(utc(1, 30));
        expect(await attemptAt(utc(1, 5))).toEqual([]);
        expect(view().nextCleanupAt).toBe(utc(1, 30));

        const [second] = await attemptAt(utc(1, 30));
        expect(second).toMatchObject({ action: "prune_images" });
        await answerJob(second!.id, false, FELL_SHORT);
        // A third would come after the last close: next Sunday, and the two readings counted as one night.
        expect(view().nextCleanupAt).toBe(Date.UTC(2026, 10, 1, 1, 30));
        expect(await attemptAt(utc(1, 44))).toEqual([]);
        controlPlane.clock.now = utc(1, 46);
        expect(view().missedCleanup).toMatchObject({ opensAt: utc(0, 30), attempts: 2 });
      });

      // Sunday 28 March 2027: the clocks jump from 01:00 to 02:00 at 01:00 UTC, over all of 01:30 to 01:45.
      it("names the next real Sunday where the clocks jump over this one's window, runs nothing, and calls nothing missed", async () => {
        await narrowWindow();
        const nextSunday = Date.UTC(2027, 3, 4, 0, 30);

        expect(await attemptAt(Date.UTC(2027, 2, 28, 0, 59))).toEqual([]);
        expect(view().nextCleanupAt).toBe(nextSunday);
        expect(await attemptAt(Date.UTC(2027, 2, 28, 1, 0))).toEqual([]);
        expect(await attemptAt(Date.UTC(2027, 2, 28, 1, 40))).toEqual([]);
        expect(view()).toMatchObject({ nextCleanupAt: nextSunday, missedCleanup: null });

        expect(await attemptAt(nextSunday)).toHaveLength(1);
      });
    });

    it("runs in the window the page names when that window runs past midnight", async () => {
      await admin.put(API_ROUTES.hostUpdateSettings, {
        securityInWindow: true,
        windowStart: "23:00",
        windowEnd: "02:00",
      });
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
      const sundayEvening = Date.UTC(2026, 9, 25, 23, 0);

      // Half past midnight on Sunday is Saturday's window: nothing runs, and the page says Sunday evening.
      expect(await attemptAt(Date.UTC(2026, 9, 25, 0, 30))).toEqual([]);
      expect(view().nextCleanupAt).toBe(sundayEvening);
      // Half past midnight on Monday is Sunday's window.
      expect(await attemptAt(Date.UTC(2026, 9, 26, 0, 30))).toHaveLength(1);
    });

    it("runs at a first report late in a window the clocks going back make longer, as the page names it", async () => {
      await admin.put(API_ROUTES.hostUpdateSettings, {
        securityInWindow: true,
        windowStart: "00:00",
        windowEnd: "03:00",
      });
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
      // Sunday 25 October 2026 in Lisbon: open since midnight summer time, until 03:00 winter time.
      const halfPastTwo = Date.UTC(2026, 9, 25, 2, 30);
      controlPlane.clock.now = halfPastTwo;
      await report();
      expect(view().nextCleanupAt).toBe(halfPastTwo);
      expect(await attemptAt(halfPastTwo)).toHaveLength(1);
    });
  });

  it("removes unused images in the host's window, once, and only where the host acts", async () => {
    await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
    controlPlane.clock.now = IN_SUNDAY_WINDOW;
    await report(true);
    controlPlane.services.hostControl.tick();
    expect(await takeWork()).toEqual([]);

    await report();
    controlPlane.services.hostControl.tick();
    controlPlane.services.hostControl.tick();
    const [cleanup] = await takeWork();
    expect(cleanup).toMatchObject({ action: "prune_images", containerName: "", requestedBy: "Autoheal" });

    const answer = { succeeded: true, outcome: "Removed 3 images (24 MB).", output: null };
    await controlPlane.runnerApp.inject({
      method: "POST",
      url: apiPath(RUNNER_ROUTES.jobResult, { jobId: cleanup!.id }),
      payload: answer,
      headers: { authorization: `Bearer ${token}` },
    });
    controlPlane.services.hostControl.tick();
    expect(await takeWork()).toEqual([]);
    // Days later the admin's session has long expired: read what the page would show directly.
    expect(controlPlane.services.hostControl.view(hostId).cleanups.scheduled).toMatchObject({
      status: "succeeded",
      outcome: "Removed 3 images (24 MB).",
    });
  });

  describe("cleaning up by itself", () => {
    const image = (digit: string, keptByUpdate: boolean): UnusedImage => ({
      id: `sha256:${digit.repeat(64)}`,
      tags: [`example/app:${digit}${keptByUpdate ? KEPT_IMAGE_TAG_SUFFIX : ""}`],
      repository: "example/app",
      sizeBytes: 22 * BYTES_PER_GIBIBYTE,
      createdAt: 1,
      keptByUpdate,
    });
    const [earlier, later, ordinary] = [image("1", true), image("2", true), image("3", false)];
    // Wednesday 4 November 2026, 03:30 in Lisbon: a night on which no schedule cleans.
    const A_WEDNESDAY_NIGHT = Date.UTC(2026, 10, 4, 3, 30);
    const reportAt = async (moment: number, unusedImages: UnusedImage[], overrides: Partial<Heartbeat> = {}) => {
      controlPlane.clock.now = moment;
      const response = await controlPlane.runnerApp.inject({
        method: "POST",
        url: RUNNER_ROUTES.heartbeat,
        payload: heartbeatWith({ dryRun: false, host: hostHealth({ packages }), unusedImages, ...overrides }),
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.statusCode, response.body).toBe(200);
    };
    const nightly = async () => {
      controlPlane.services.hostControl.tick();
      return (await takeWork()).map((job) => [job.action, job.requestedBy, "images" in job ? job.images : []]);
    };
    const finishWork = async (id: string) =>
      controlPlane.runnerApp.inject({
        method: "POST",
        url: apiPath(RUNNER_ROUTES.jobResult, { jobId: id }),
        payload: { succeeded: true, outcome: "Removed 1 image (23.6 GB).", output: null },
        headers: { authorization: `Bearer ${token}` },
      });
    const lastRemovalId = () => controlPlane.services.inventoryService.hostImages(hostId).lastRemoval!.id;

    it("removes what a container ran before an update after three days, on any night, asking once a night", async () => {
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "monthly" });
      await reportAt(A_WEDNESDAY_NIGHT - 3 * MILLISECONDS_PER_DAY, [earlier, ordinary]);
      await reportAt(A_WEDNESDAY_NIGHT - 2 * MILLISECONDS_PER_DAY, [earlier, later, ordinary]);
      expect(await nightly()).toEqual([]);

      // What a person removes by hand just before does not put it off.
      const userId = controlPlane.services.databaseHandle.database.select().from(users).get()!.id;
      const person = { userId, username: "admin", ip: "127.0.0.1", requestId: "fixture" };
      await reportAt(A_WEDNESDAY_NIGHT - MILLISECONDS_PER_HOUR, [earlier, later, ordinary]);
      controlPlane.services.jobsService.request({ kind: "user", actor: person }, hostId, "", "remove_images", null, {
        images: [ordinary.id],
      });
      await takeWork();
      await finishWork(lastRemovalId());
      await reportAt(A_WEDNESDAY_NIGHT, [earlier, later, ordinary]);
      expect(await nightly()).toEqual([["remove_images", "Autoheal", [earlier.id]]]);
      expect(await nightly()).toEqual([]);
      // Done, though the host has not listed its images since.
      await finishWork(lastRemovalId());
      expect(await nightly()).toEqual([]);

      // Docker would not let go of it: asked again the next night, with the one whose days are over by then.
      await reportAt(A_WEDNESDAY_NIGHT + MILLISECONDS_PER_DAY, [earlier, later, ordinary]);
      expect(await nightly()).toEqual([["remove_images", "Autoheal", [earlier.id, later.id]]]);
    });

    it("leaves it with the clean-up off, while the host only watches, and outside its nightly window", async () => {
      await reportAt(A_WEDNESDAY_NIGHT - 4 * MILLISECONDS_PER_DAY, [earlier]);
      await reportAt(A_WEDNESDAY_NIGHT, [earlier]);
      expect(await nightly()).toEqual([]);

      controlPlane.services.databaseHandle.database
        .update(hosts)
        .set({ imageCleanup: "weekly" })
        .where(eq(hosts.id, hostId))
        .run();
      await reportAt(A_WEDNESDAY_NIGHT, [earlier], { dryRun: true });
      expect(await nightly()).toEqual([]);
      await reportAt(A_WEDNESDAY_NIGHT + 3 * MILLISECONDS_PER_HOUR, [earlier]);
      expect(await nightly()).toEqual([]);
    });

    it("cleans each Sunday all the same when a full disk had it clean up in between", async () => {
      await admin.put(apiPath(API_ROUTES.hostControl, { hostId }), { imageCleanup: "weekly" });
      const monday = IN_SUNDAY_WINDOW + MILLISECONDS_PER_DAY + 6 * MILLISECONDS_PER_HOUR;
      const full = {
        path: "/",
        totalBytes: 100 * BYTES_PER_GIBIBYTE,
        usedBytes: 93 * BYTES_PER_GIBIBYTE,
        availableBytes: 7 * BYTES_PER_GIBIBYTE,
      };
      await reportAt(monday, [ordinary, earlier], {
        host: hostHealth({ packages, disks: [full], imageStore: "/var/lib/docker" }),
      });
      await controlPlane.services.detectorService.run();
      await controlPlane.services.autohealWorker.run();
      const [atOnce] = await takeWork();
      expect(atOnce).toMatchObject({ action: "prune_images" });
      await finishWork(atOnce!.id);

      const nextSunday = NEXT_SUNDAY_OPENS + 7 * MILLISECONDS_PER_DAY;
      // The run for the full disk is its own kind: it is not the schedule's last run, which has yet to come.
      expect(controlPlane.services.hostControl.view(hostId)).toMatchObject({
        cleanups: { scheduled: null, fullDisk: { id: atOnce!.id }, nightly: null, networks: null },
        nextCleanupAt: nextSunday,
      });
      await reportAt(nextSunday, [earlier]);
      expect(await nightly()).toEqual([
        ["prune_images", "Autoheal", []],
        ["remove_images", "Autoheal", [earlier.id]],
      ]);
      // Sunday's run and the nightly removal each have their line, the full disk's keeps its own, and all three can
      // be looked back over, newest first.
      const { cleanups } = controlPlane.services.hostControl.view(hostId);
      expect(cleanups.scheduled).toMatchObject({ action: "prune_images", taskId: null, createdAt: nextSunday });
      expect(cleanups.nightly).toMatchObject({ action: "remove_images", requestedBy: "Autoheal" });
      expect(cleanups.fullDisk?.id).toBe(atOnce!.id);
      expect(cleanups.recent.at(-1)?.id).toBe(atOnce!.id);
      expect(cleanups.recent.map(({ action }) => action).toSorted()).toEqual([
        "prune_images",
        "prune_images",
        "remove_images",
      ]);
    });
  });

  it("ignores a newer version, or every one, so it asks nothing, until a person stops ignoring it", async () => {
    const pinned = (name: string, newerTag: string) =>
      containerSnapshot({
        name,
        image: `example/${name}:1.0`,
        update: { status: "current", checkedAt: 1, remoteDigest: null, newerTag },
      });
    await report(false, [pinned("wiki", "1.1"), pinned("cache", "2.0")]);
    await controlPlane.services.detectorService.run();
    const open = async () =>
      (await admin.get(API_ROUTES.tasks))
        .json<{ title: string; status: string }[]>()
        .filter((task) => task.status !== "done" && task.title.includes(" is out for "))
        .map((task) => task.title)
        .toSorted();
    expect(await open()).toEqual(["1.1 is out for wiki on Alder", "2.0 is out for cache on Alder"]);
    const route = apiPath(API_ROUTES.hostIgnoredVersions, { hostId });

    const ignored = await admin.put(route, {
      changes: [
        { container: "wiki", version: "1.1" },
        { container: "cache", version: "*" },
      ],
    });
    expect(ignored.statusCode, ignored.body).toBe(204);
    const containers = async () =>
      (await admin.get(`${API_ROUTES.containers}?hostId=${hostId}`)).json<ContainerView[]>();
    const byName = (list: ContainerView[], name: string) => list.find((container) => container.name === name)!;
    expect(byName(await containers(), "wiki").update).toMatchObject({ newerTag: "1.1", ignored: "1.1" });
    expect(byName(await containers(), "cache").update).toMatchObject({ newerTag: "2.0", ignored: "*" });
    await controlPlane.services.detectorService.run();
    expect(await open()).toEqual([]);

    // A version after the ignored one shows again; a container ignored for every version stays quiet.
    await report(false, [pinned("wiki", "1.2"), pinned("cache", "2.1")]);
    await controlPlane.services.detectorService.run();
    expect(await open()).toEqual(["1.2 is out for wiki on Alder"]);

    await admin.put(route, { changes: [{ container: "cache", version: null }] });
    await controlPlane.services.detectorService.run();
    expect(await open()).toEqual(["1.2 is out for wiki on Alder", "2.1 is out for cache on Alder"]);
  });

  it("ignores versions only of containers the host has", async () => {
    await report();
    const route = apiPath(API_ROUTES.hostIgnoredVersions, { hostId });
    expect((await admin.put(route, { changes: [{ container: "gone", version: "*" }] })).json()).toEqual({
      error: "container_not_found",
    });
  });

  describe("asked directly", () => {
    let actor: Actor;

    beforeEach(async () => {
      await report();
      const { id } = controlPlane.services.databaseHandle.database.select({ id: users.id }).from(users).get()!;
      actor = { userId: id, username: "admin", ip: "127.0.0.1", requestId: "test" };
    });

    const service = () => controlPlane.services.hostControl;
    const stored = () =>
      controlPlane.services.databaseHandle.database
        .select({ container: ignoredVersions.containerName, version: ignoredVersions.version })
        .from(ignoredVersions)
        .all()
        .toSorted((left, right) => left.container.localeCompare(right.container));

    it.each([
      { restart: RESTART_CHOICE.restart, update: UPDATE_CHOICE.ask, told: RESTART_CHOICE.restart, undone: false },
      { restart: RESTART_CHOICE.repair, update: UPDATE_CHOICE.ask, told: RESTART_CHOICE.restart, undone: true },
      { restart: RESTART_CHOICE.ask, update: UPDATE_CHOICE.ask, told: RESTART_CHOICE.ask, undone: false },
      { restart: RESTART_CHOICE.tell, update: UPDATE_CHOICE.ask, told: RESTART_CHOICE.tell, undone: false },
      { restart: RESTART_CHOICE.ignore, update: UPDATE_CHOICE.ask, told: RESTART_CHOICE.ignore, undone: false },
      { restart: RESTART_CHOICE.ask, update: UPDATE_CHOICE.always, told: RESTART_CHOICE.ask, undone: true },
    ])(
      "tells the runner what a container answered $restart and $update for comes to",
      ({ restart, update, told, undone }) => {
        service().setContainers(actor, hostId, { names: ["paperless"], restart, update });
        const control = service().forRunner(hostId);
        expect(control.whenFailing?.paperless).toBe(told);
        expect(control.restart.paperless).toBe(told === RESTART_CHOICE.restart);
        expect(control.undoFailedUpdates?.includes("paperless")).toBe(undone);
        expect(control.whenFailing?.["paperless-db"]).toBe(RESTART_CHOICE.ask);
      },
    );

    it("ignores versions all at once or not at all", () => {
      const refused = expect.objectContaining({ code: API_ERRORS.containerNotFound });
      const valid = { container: "paperless", version: "2.14" };
      expect(() => service().ignoreVersions(actor, hostId, [valid, { container: "gone", version: "1.0" }])).toThrow(
        refused,
      );
      expect(() =>
        service().ignoreVersions(actor, hostId, [valid, { container: "paperless-db", version: "not a tag" }]),
      ).toThrow(refused);
      expect(stored()).toEqual([]);
    });

    it("keeps one ignored version per container, replaced by the latest, and forgets it on none", () => {
      service().ignoreVersions(actor, hostId, [
        { container: "paperless", version: "2.14" },
        { container: "paperless-db", version: "17" },
      ]);
      service().ignoreVersions(actor, hostId, [{ container: "paperless", version: IGNORE_EVERY_VERSION }]);
      expect(stored()).toEqual([
        { container: "paperless", version: IGNORE_EVERY_VERSION },
        { container: "paperless-db", version: "17" },
      ]);
      service().ignoreVersions(actor, hostId, [{ container: "paperless-db", version: null }]);
      expect(stored()).toEqual([{ container: "paperless", version: IGNORE_EVERY_VERSION }]);
    });

    describe("a write turned away at the second container", () => {
      const records = (action: string) =>
        controlPlane.services.databaseHandle.database
          .select()
          .from(auditEvents)
          .all()
          .filter((event) => event.action === action).length;
      // A disposable trigger turns away the second container's row, as a full disk would part-way through.
      const refuseSecond = (table: string, ...events: string[]) =>
        controlPlane.services.databaseHandle.sqlite.exec(
          events
            .map(
              (event) =>
                `CREATE TRIGGER refuse_${event.toLowerCase()} BEFORE ${event} ON ${table} WHEN ${event === "DELETE" ? "OLD" : "NEW"}.container_name = 'paperless-db' BEGIN SELECT RAISE(ABORT, 'refused'); END;`,
            )
            .join(""),
        );
      const allowAgain = (...events: string[]) =>
        controlPlane.services.databaseHandle.sqlite.exec(
          events.map((event) => `DROP TRIGGER refuse_${event.toLowerCase()};`).join(""),
        );

      it("leaves every container's choice and the record as they were, and changes all together once it goes through", () => {
        const names = ["paperless", "paperless-db"];
        const whenFailing = () => names.map((name) => service().forRunner(hostId).whenFailing?.[name]);
        service().setContainers(actor, hostId, { names, restart: RESTART_CHOICE.tell });
        const recorded = records(AUDIT_ACTIONS.containerControlSaved);

        refuseSecond("container_controls", "INSERT", "UPDATE");
        expect(() => service().setContainers(actor, hostId, { names, restart: RESTART_CHOICE.ignore })).toThrow(
          "refused",
        );
        expect(whenFailing()).toEqual([RESTART_CHOICE.tell, RESTART_CHOICE.tell]);
        expect(records(AUDIT_ACTIONS.containerControlSaved)).toBe(recorded);

        allowAgain("INSERT", "UPDATE");
        service().setContainers(actor, hostId, { names, restart: RESTART_CHOICE.ignore });
        expect(whenFailing()).toEqual([RESTART_CHOICE.ignore, RESTART_CHOICE.ignore]);
        expect(records(AUDIT_ACTIONS.containerControlSaved)).toBe(recorded + 1);
      });

      it("replaces one ignored version and forgets another together, or neither", () => {
        service().ignoreVersions(actor, hostId, [
          { container: "paperless", version: "2.14" },
          { container: "paperless-db", version: "17" },
        ]);
        const before = stored();
        const recorded = records(AUDIT_ACTIONS.versionsIgnored);
        const mixed = [
          { container: "paperless", version: "2.15" },
          { container: "paperless-db", version: null },
        ];

        refuseSecond("ignored_versions", "DELETE");
        expect(() => service().ignoreVersions(actor, hostId, mixed)).toThrow("refused");
        expect(stored()).toEqual(before);
        expect(records(AUDIT_ACTIONS.versionsIgnored)).toBe(recorded);

        allowAgain("DELETE");
        service().ignoreVersions(actor, hostId, mixed);
        expect(stored()).toEqual([{ container: "paperless", version: "2.15" }]);
        expect(records(AUDIT_ACTIONS.versionsIgnored)).toBe(recorded + 1);
      });
    });
  });
});
