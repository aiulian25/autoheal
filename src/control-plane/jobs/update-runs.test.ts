import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  runnerTokenOf,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { EVERY_RUNNER_CAPABILITY, containerSnapshot, heartbeatWith } from "../../../test/support/inventory.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import {
  API_ROUTES,
  apiPath,
  type EnrolledHostView,
  type TaskSummaryView,
  type UpdateRunView,
} from "../../shared/api.js";
import { HTTP_HEADERS, JOB_ANSWER_MILLISECONDS, UPDATE_RUN_INTERRUPTED } from "../../shared/constants.js";
import { RUNNER_ROUTES, type ContainerSnapshot, type WorkResponse } from "../../shared/protocol.js";
import { hosts, jobs, users } from "../database/schema.js";
import { UpdateRunsService, type ReviewedUpdate } from "./update-runs-service.js";

const update = { status: "available" as const, checkedAt: 1, remoteDigest: `sha256:${"c".repeat(64)}` };
const healthy = (name: string) => ({ succeeded: true, outcome: `Updated ${name}, and it is healthy.`, output: null });

describe("updating several containers one at a time", () => {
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
    await report(
      [
        containerSnapshot({ name: "radicale", composeProject: null, update }),
        containerSnapshot({ name: "quantum", composeProject: null, update }),
        containerSnapshot({ name: "whoami", composeProject: null, update }),
        containerSnapshot({ name: "paperless" }),
        containerSnapshot({ name: "newt", composeProject: null, update }),
      ],
      ["newt"],
    );
    await controlPlane.services.detectorService.run();
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  async function report(containers: ContainerSnapshot[], protectedContainers: string[] = []) {
    const response = await controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      payload: heartbeatWith({ containers, dryRun: false, protectedContainers }),
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.statusCode).toBe(200);
  }
  const runs = () => apiPath(API_ROUTES.containerUpdates, { hostId });
  const start = (names: string[], client = admin) => client.post(runs(), { names });
  const latest = async () => (await admin.get(runs())).json<UpdateRunView | null>();
  // A runner says what it can do with each call; one that reviews what an operation touches says so.
  const takeWork = async (capabilities?: string) =>
    (
      await controlPlane.runnerApp.inject({
        method: "GET",
        url: RUNNER_ROUTES.work,
        headers: {
          authorization: `Bearer ${token}`,
          ...(capabilities === undefined ? {} : { [HTTP_HEADERS.runnerCapabilities]: capabilities }),
        },
      })
    ).json<WorkResponse>().jobs;
  const answer = (jobId: string, result: object) =>
    controlPlane.runnerApp.inject({
      method: "POST",
      url: apiPath(RUNNER_ROUTES.jobResult, { jobId }),
      payload: result,
      headers: { authorization: `Bearer ${token}` },
    });
  const openTitles = async () =>
    (await admin.get(API_ROUTES.tasks)).json<TaskSummaryView[]>().map((task) => task.title);
  // What a start of the control plane makes of the runs it finds: the service anew, over the same database.
  const restart = () =>
    new UpdateRunsService({
      databaseHandle: controlPlane.services.databaseHandle,
      auditLog: controlPlane.services.auditLog,
      jobs: controlPlane.services.jobsService,
      inventory: controlPlane.services.inventoryService,
      tasks: controlPlane.services.tasksService,
      topology: controlPlane.services.topology,
      clock: () => controlPlane.clock.now,
    });

  it("says there is no run before the first", async () => {
    const response = await admin.get(runs());
    expect(response.statusCode).toBe(200);
    expect(response.json()).toBeNull();
  });

  it("updates the ticked containers one after another, each closing its task once it is healthy", async () => {
    const started = await start(["radicale", "quantum"]);
    expect(started.statusCode, started.body).toBe(200);
    expect(started.json<UpdateRunView>()).toMatchObject({
      names: ["radicale", "quantum"],
      status: "running",
      current: "radicale",
      done: [],
      failed: null,
    });

    const [first] = await takeWork();
    expect(first).toMatchObject({ action: "update", containerName: "radicale", requestedBy: "admin" });
    expect(await takeWork()).toEqual([]);
    expect((await answer(first!.id, healthy("radicale"))).statusCode).toBe(204);
    expect(await latest()).toMatchObject({ status: "running", current: "quantum", done: ["radicale"] });

    const [second] = await takeWork();
    expect(second).toMatchObject({ action: "update", containerName: "quantum", requestedBy: "Autoheal" });
    await answer(second!.id, healthy("quantum"));
    expect(await latest()).toMatchObject({ status: "finished", current: null, done: ["radicale", "quantum"] });
    expect(await takeWork()).toEqual([]);

    const open = await openTitles();
    expect(open).not.toContain("Update radicale on Alder");
    expect(open).not.toContain("Update quantum on Alder");
    expect(open).toContain("Update whoami on Alder");
    expect(controlPlane.stdout.join("")).toContain('"action":"container.update_run_started"');
  });

  describe("reviewed beforehand", () => {
    const sha = (character: string) => character.repeat(64);
    const touching = (...names: string[]) => ({
      ok: true as const,
      fingerprint: sha("b"),
      members: names.map((name) => ({ name, protected: false })),
      resources: [],
      refusals: [],
    });
    const reviews = {
      radicale: { fingerprint: sha("a"), members: ["radicale"] },
      // Its data is radicale's too: updating radicale gives that container a new id.
      quantum: { fingerprint: sha("c"), members: ["quantum", "radicale"] },
    };
    const startReviewed = (reviewed: Record<string, ReviewedUpdate> = reviews) => {
      const database = controlPlane.services.databaseHandle.database;
      database.update(hosts).set({ operationPreviews: true }).where(eq(hosts.id, hostId)).run();
      const { id: userId } = database.select().from(users).where(eq(users.username, "admin")).get()!;
      const actor = { userId, username: "admin", ip: "127.0.0.1", requestId: "test" };
      controlPlane.services.updateRuns.start(actor, hostId, ["radicale", "quantum"], reviewed);
    };
    const nextJob = () =>
      vi.waitFor(async () => {
        const [job] = await takeWork(EVERY_RUNNER_CAPABILITY);
        if (job === undefined) throw new Error("not yet");
        return job;
      });

    it("goes on after it replaced a container the next one's review named, when a fresh review names the same", async () => {
      const refreshed: string[] = [];
      controlPlane.services.topology.refresh = async (_hostId, name) => {
        refreshed.push(name);
        return touching("radicale", "quantum");
      };
      startReviewed();

      const first = await nextJob();
      expect((first as { expectedResourcesFingerprint?: string }).expectedResourcesFingerprint).toBe(sha("a"));
      await answer(first.id, healthy("radicale"));
      const second = await nextJob();

      expect(second).toMatchObject({ containerName: "quantum", expectedResourcesFingerprint: sha("b") });
      expect(refreshed).toEqual(["quantum"]);
    });

    it.each([
      { review: "answers", ending: () => touching("radicale", "quantum") },
      {
        review: "fails",
        ending: () => {
          throw new Error("The host did not answer.");
        },
      },
    ])(
      "moves once when a start hears of a step whose first hearing still waits on a review that then $review",
      async ({ ending }) => {
        let release!: () => void;
        let asked = 0;
        controlPlane.services.topology.refresh = async () => {
          asked += 1;
          if (asked === 1) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return ending();
          }
          return touching("radicale", "quantum");
        };
        startReviewed();
        await answer((await nextJob()).id, healthy("radicale"));
        await vi.waitFor(() => expect(asked).toBe(1));

        // The control plane starts again while the first hearing waits; that one comes back once all is done.
        restart();
        const second = await nextJob();
        expect(second).toMatchObject({ containerName: "quantum", expectedResourcesFingerprint: sha("b") });
        await answer(second.id, healthy("quantum"));
        release();

        expect(await takeWork(EVERY_RUNNER_CAPABILITY)).toEqual([]);
        expect(await latest()).toMatchObject({ status: "finished", done: ["radicale", "quantum"] });
      },
    );

    // FIX-229: only what this run replaced itself may be another instance than the one reviewed.
    describe("when the next one is another container than was reviewed", () => {
      const REVIEWED_ID = "1".repeat(64);
      const MADE_SINCE_ID = "2".repeat(64);
      const itself = (sourceContainerId: string) => ({
        rolloutSafety: { writableData: "none" as const, sourceContainerId, platform: null },
      });
      const secondFingerprint = async () => {
        await answer((await nextJob()).id, healthy("radicale"));
        return ((await nextJob()) as { expectedResourcesFingerprint?: string }).expectedResourcesFingerprint;
      };

      it("keeps what was reviewed for one that shares nothing with what the run replaced, and asks for no other review", async () => {
        const refreshed: string[] = [];
        controlPlane.services.topology.refresh = async (_hostId, name) => {
          refreshed.push(name);
          // Replaced by hand meanwhile, on another image: the same name, and a review of its own.
          return { ...touching("quantum"), ...itself(MADE_SINCE_ID) };
        };
        startReviewed({
          radicale: { fingerprint: sha("a"), members: ["radicale"] },
          quantum: { fingerprint: sha("c"), members: ["quantum"], containerId: REVIEWED_ID },
        });

        expect(await secondFingerprint()).toBe(sha("c"));
        expect(refreshed).toEqual([]);
      });

      it("keeps what was reviewed when it shares a container with the run but is itself one made since", async () => {
        controlPlane.services.topology.refresh = async () => ({
          ...touching("radicale", "quantum"),
          ...itself(MADE_SINCE_ID),
        });
        startReviewed({ ...reviews, quantum: { ...reviews.quantum, containerId: REVIEWED_ID } });

        expect(await secondFingerprint()).toBe(sha("c"));
      });

      it("goes on when it is still the container reviewed, and only what the run replaced is new", async () => {
        controlPlane.services.topology.refresh = async () => ({
          ...touching("radicale", "quantum"),
          ...itself(REVIEWED_ID),
        });
        startReviewed({ ...reviews, quantum: { ...reviews.quantum, containerId: REVIEWED_ID } });

        expect(await secondFingerprint()).toBe(sha("b"));
      });

      it("keeps what was reviewed across a start of the control plane too", async () => {
        controlPlane.services.topology.refresh = async () => ({ ...touching("quantum"), ...itself(MADE_SINCE_ID) });
        startReviewed({
          radicale: { fingerprint: sha("a"), members: ["radicale"] },
          quantum: { fingerprint: sha("c"), members: ["quantum"], containerId: REVIEWED_ID },
        });
        const first = await nextJob();
        controlPlane.services.databaseHandle.database
          .update(jobs)
          .set({ status: "succeeded", completedAt: controlPlane.clock.now, outcome: "Updated radicale." })
          .where(eq(jobs.id, first.id))
          .run();

        restart();

        expect(await nextJob()).toMatchObject({ containerName: "quantum", expectedResourcesFingerprint: sha("c") });
      });
    });

    it("keeps what was reviewed when the fresh review names other containers, so the update refuses as before", async () => {
      controlPlane.services.topology.refresh = async () => touching("quantum", "radicale", "caddy");
      startReviewed();

      await answer((await nextJob()).id, healthy("radicale"));

      expect((await nextJob()) as { expectedResourcesFingerprint?: string }).toMatchObject({
        expectedResourcesFingerprint: sha("c"),
      });
    });
  });

  describe("ended while nobody was left to hear of it", () => {
    // How a job ended, written with nobody listening, as when the control plane stopped just after it.
    const endedUnheard = (jobId: string, status: "succeeded" | "failed", outcome: string) =>
      controlPlane.services.databaseHandle.database
        .update(jobs)
        .set({ status, outcome, completedAt: controlPlane.clock.now })
        .where(eq(jobs.id, jobId))
        .run();

    it("goes on to the next one at a start, once however often it starts, and the run after it can start", async () => {
      await start(["radicale", "quantum"]);
      const [first] = await takeWork();
      endedUnheard(first!.id, "succeeded", healthy("radicale").outcome);
      expect(await latest()).toMatchObject({ status: "running", current: "radicale" });

      restart();
      await vi.waitFor(async () =>
        expect(await latest()).toMatchObject({ status: "running", current: "quantum", done: ["radicale"] }),
      );
      restart();
      const work = await takeWork();
      expect(work).toEqual([expect.objectContaining({ containerName: "quantum", requestedBy: "Autoheal" })]);

      await answer(work[0]!.id, healthy("quantum"));
      expect(await latest()).toMatchObject({ status: "finished", done: ["radicale", "quantum"] });
      expect((await start(["whoami"])).statusCode).toBe(200);
    });

    it("stops at a start, saying what its runner said, after a step that did not come back healthy", async () => {
      await start(["radicale", "quantum"]);
      const [first] = await takeWork();
      endedUnheard(first!.id, "failed", "radicale did not settle: it keeps restarting.");

      restart();
      expect(await latest()).toMatchObject({
        status: "stopped",
        failed: "radicale",
        failedOutcome: "radicale did not settle: it keeps restarting.",
      });
      expect(await takeWork()).toEqual([]);
      expect((await start(["quantum"])).statusCode).toBe(200);
    });

    it("stops at a start, saying it was interrupted, when the job it waited on is gone", async () => {
      await start(["radicale", "quantum"]);
      const [first] = await takeWork();
      // As a database whose jobs were not yet tied to their runs might hold.
      const { sqlite } = controlPlane.services.databaseHandle;
      sqlite.pragma("foreign_keys = OFF");
      sqlite.prepare("DELETE FROM jobs WHERE id = ?").run(first!.id);
      sqlite.pragma("foreign_keys = ON");

      restart();
      expect(await latest()).toMatchObject({
        status: "stopped",
        failed: "radicale",
        failedOutcome: UPDATE_RUN_INTERRUPTED,
      });
      expect((await start(["quantum"])).statusCode).toBe(200);
    });
  });

  it("stops at the first that does not come back healthy, and the ones after it wait", async () => {
    await start(["radicale", "quantum", "whoami"]);
    const [first] = await takeWork();
    await answer(first!.id, {
      succeeded: false,
      outcome: "radicale did not settle: it keeps restarting.",
      output: null,
    });
    expect(await latest()).toMatchObject({
      status: "stopped",
      current: null,
      done: [],
      failed: "radicale",
      // What its runner said, not a guess: a refusal before anything stopped reads as one.
      failedOutcome: "radicale did not settle: it keeps restarting.",
    });
    expect(await takeWork()).toEqual([]);
    expect(await openTitles()).toEqual(
      expect.arrayContaining(["Update radicale on Alder", "Update quantum on Alder", "Update whoami on Alder"]),
    );
    // Stopped is ended: a person can start again with what is left.
    expect((await start(["quantum"])).statusCode).toBe(200);
  });

  it("stops when the runner takes one and never says how it went", async () => {
    await start(["radicale", "quantum"]);
    await takeWork();
    controlPlane.clock.now += JOB_ANSWER_MILLISECONDS + 1;
    expect(await takeWork()).toEqual([]);
    expect(await latest()).toMatchObject({ status: "stopped", failed: "radicale" });
  });

  it("stops when the next one can no longer be changed from here", async () => {
    await start(["radicale", "quantum"]);
    await report(
      [
        containerSnapshot({ name: "radicale", composeProject: null, update }),
        containerSnapshot({ name: "quantum", composeProject: null, update }),
      ],
      ["quantum"],
    );
    const [first] = await takeWork();
    await answer(first!.id, healthy("radicale"));
    expect(await latest()).toMatchObject({ status: "stopped", done: ["radicale"], failed: "quantum" });
    expect(await takeWork()).toEqual([]);
  });

  it("runs one at a time per host, and only for containers with a new image that may be applied", async () => {
    expect((await start(["radicale"])).statusCode).toBe(200);
    expect((await start(["quantum"])).json()).toEqual({ error: "update_run_busy" });
    const [first] = await takeWork();
    await answer(first!.id, healthy("radicale"));

    expect((await start(["paperless"])).json()).toEqual({ error: "no_update" });
    expect((await start(["ghost"])).json()).toEqual({ error: "container_not_found" });
    expect((await start(["newt"])).json()).toEqual({ error: "hands_off" });
    expect((await start([])).statusCode).toBe(400);
    expect(await takeWork()).toEqual([]);

    expect((await admin.get(runs())).json<UpdateRunView>()).toMatchObject({ status: "finished", done: ["radicale"] });
  });
});
