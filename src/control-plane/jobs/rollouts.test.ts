import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  startTestControlPlane,
  runnerTokenOf,
  type TestControlPlane,
  type TestClient,
} from "../../../test/support/control-plane.js";
import { addLegacyPeople } from "../../../test/support/legacy-people.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { containerSnapshot, heartbeatWith } from "../../../test/support/inventory.js";
import { API_ERRORS, API_ROUTES, apiPath, type EnrolledHostView } from "../../shared/api.js";
import { AVAILABILITY_GROUPS, HTTP_HEADERS } from "../../shared/constants.js";
import { RUNNER_ROUTES, type ContainerAccessWork, type WorkResponse } from "../../shared/protocol.js";
import type { OperationImpactView } from "../../shared/topology.js";
import { ROLLOUT_LIMITS, ROLLOUT_REASONS, ROLLOUT_ROUTES, type RolloutView } from "../../shared/rollouts.js";
const digest = `ghcr.io/example/app@sha256:${"b".repeat(64)}`;
const source = "ghcr.io/example/app:latest";
describe("staged immutable rollouts", () => {
  let plane: TestControlPlane, admin: TestClient, hostId: string, token: string;
  const headers = () => ({
    authorization: `Bearer ${token}`,
    [HTTP_HEADERS.runnerCapabilities]: "operation-previews,rollouts",
  });
  async function report(
    replacement = false,
    health: "healthy" | "unhealthy" = "healthy",
    listed = true,
    followerReplaced = false,
  ) {
    const containers = [
      containerSnapshot({
        name: "canary",
        image: replacement ? digest : source,
        containerId: replacement ? "222222222222" : "111111111111",
        health,
      }),
      containerSnapshot({
        name: "follower",
        image: followerReplaced ? digest : source,
        containerId: followerReplaced ? "444444444444" : "333333333333",
        health: "healthy",
      }),
    ];
    return plane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      headers: headers(),
      payload: {
        ...heartbeatWith({ containers, dryRun: false }),
        // A report whose container listing failed: the host is alive, and nothing was looked at.
        ...(listed ? {} : { containersStale: true }),
        operationPreviews: true,
        rollouts: true,
        topology: {
          capturedAt: plane.clock.now,
          nodes: containers.map((container) => ({
            name: container.name,
            containerId: container.containerId!,
            composeProject: null,
          })),
          edges: [],
          truncated: false,
          notes: [],
        },
      },
    });
  }
  async function review(name: string, writableData: "none" | "present" | "unknown" = "none") {
    const pending = admin.post(apiPath(API_ROUTES.operationPreview, { hostId, containerName: name }), {
      action: "update",
    });
    const work = (
      await plane.runnerApp.inject({ method: "GET", url: RUNNER_ROUTES.containerAccess, headers: headers() })
    ).json<ContainerAccessWork>();
    expect(work.previews).toHaveLength(1);
    await plane.runnerApp.inject({
      method: "POST",
      url: apiPath(RUNNER_ROUTES.operationPreviewAnswer, { requestId: work.previews![0]!.id }),
      headers: headers(),
      payload: {
        ok: true,
        fingerprint: "a".repeat(64),
        members: [{ name, protected: false }],
        resources: [],
        refusals: [],
        rolloutSafety: {
          writableData,
          platform: "linux/amd64",
          sourceContainerId: name === "canary" ? "1".repeat(64) : "3".repeat(64),
        },
      },
    });
    return (await pending).json<OperationImpactView>().id;
  }
  // What happens between the reviews and the approval, as another tab's change would.
  async function create(writableData: "none" | "present" = "none", meanwhile = () => {}) {
    const targets = [];
    for (const name of ["canary", "follower"])
      targets.push({
        hostId,
        containerName: name,
        previewId: await review(name, writableData),
        targetReference: digest,
      });
    meanwhile();
    return admin.post(ROLLOUT_ROUTES.rollouts, {
      targets,
      observeMinutes: 1,
      externalDataIsolated: true,
      serviceVerificationRequired: true,
    });
  }
  const work = async (capable = true) =>
    (
      await plane.runnerApp.inject({
        method: "GET",
        url: RUNNER_ROUTES.work,
        headers: capable ? headers() : { authorization: `Bearer ${token}` },
      })
    ).json<WorkResponse>().jobs;
  const current = async () => (await admin.get(ROLLOUT_ROUTES.rollouts)).json<RolloutView[]>()[0]!;
  async function complete(id: string, succeeded = true) {
    return plane.runnerApp.inject({
      method: "POST",
      url: apiPath(RUNNER_ROUTES.jobResult, { jobId: id }),
      headers: headers(),
      payload: { succeeded, outcome: succeeded ? "Updated" : "Failed", output: null },
    });
  }
  beforeEach(async () => {
    plane = await startTestControlPlane();
    admin = (await fullySignedInAdmin(plane)).client;
    const enrolled = await admin.post(API_ROUTES.hosts, { label: "Rollout-lab" });
    expect(enrolled.statusCode, enrolled.body).toBe(200);
    const host = enrolled.json<EnrolledHostView>();
    hostId = host.host.id;
    token = runnerTokenOf(host);
    const reported = await report();
    expect(reported.statusCode, reported.body).toBe(200);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await plane.app.close();
    await plane.runnerApp.close();
  });
  it("goes on past saved states it cannot read, shows each with a reason, and leaves them as they were", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    const sqlite = plane.services.databaseHandle.sqlite;
    const insert = (state: string) => {
      const id = randomUUID();
      sqlite.prepare("INSERT INTO rollouts VALUES(?,?,?,?)").run(id, plane.clock.now, plane.clock.now, state);
      return { id, state };
    };
    const unreadable = [
      insert("{ not json"),
      insert(JSON.stringify({ id: "older", status: "updating", targets: "every host" })),
    ];
    const response = await create();
    expect(response.statusCode, response.body).toBe(200);
    const plan = response.json<RolloutView>();
    // Saved by a newer version, or past its own targets: refused, not trimmed to fit.
    const saved = JSON.parse(
      (sqlite.prepare("SELECT state_json FROM rollouts WHERE id=?").get(plan.id) as { state_json: string }).state_json,
    );
    unreadable.push(
      insert(JSON.stringify({ ...saved, id: randomUUID(), addedLater: true })),
      insert(JSON.stringify({ ...saved, id: randomUUID(), current: saved.targets.length })),
    );
    const [canary] = await work();
    await complete(canary!.id);
    plane.clock.now += 1000;
    await report(true);
    const listed = (await admin.get(ROLLOUT_ROUTES.rollouts)).json<RolloutView[]>();
    expect(listed.find((value) => value.id === plan.id)?.status).toBe("observing");
    for (const row of unreadable)
      expect(listed.find((value) => value.id === row.id)).toMatchObject({
        status: "inconclusive",
        reason: ROLLOUT_REASONS.unreadable,
        targets: [],
      });
    plane.clock.now += ROLLOUT_LIMITS.retention + 1;
    plane.services.rollouts.tick();
    for (const row of unreadable)
      expect(sqlite.prepare("SELECT state_json FROM rollouts WHERE id=?").get(row.id)).toEqual({
        state_json: row.state,
      });
    const reports = logged.mock.calls.filter(([line]) => String(line).includes("saved state could not be read"));
    expect(reports).toHaveLength(unreadable.length);
  });
  it("counts no report whose container listing failed as a look at the replacement", async () => {
    const response = await create();
    expect(response.statusCode, response.body).toBe(200);
    const [canary] = await work();
    await complete(canary!.id);
    plane.clock.now += 1000;
    await report(true);
    expect(await current()).toMatchObject({ status: "observing", samples: 1 });

    // The observation time passes on reports that listed nothing: alive, but no further look.
    for (let at = 0; at < 2; at++) {
      plane.clock.now += 31000;
      await report(true, "healthy", false);
      expect(await current()).toMatchObject({ status: "observing", samples: 1 });
    }

    // Real listings again: each is a look, and enough of them make it ready.
    for (let at = 0; at < 2; at++) {
      plane.clock.now += 1000;
      await report(true);
      await current();
    }
    expect(await current()).toMatchObject({ status: "ready", samples: 3 });
  });

  it("does not take a report whose listing failed as newer word that a group's replica runs", async () => {
    const { id: userId } = plane.services.databaseHandle.sqlite
      .prepare("SELECT id FROM users WHERE username='admin'")
      .get() as { id: string };
    const FRESH_SECONDS = 60;
    plane.services.availabilityGroups.add(
      { userId, username: "admin", ip: "127.0.0.1", requestId: randomUUID() },
      {
        name: "canaries",
        minimumAvailable: 1,
        evidenceFreshSeconds: FRESH_SECONDS,
        members: [{ hostId, containerName: "canary", failureDomain: null, probeId: null }],
      },
    );
    const standing = () => plane.services.availabilityGroups.views()[0]!.standings[0]!;
    expect(standing().evidence).toBe("available");

    // The host keeps reporting past what the group calls fresh, never listing its containers again.
    for (let at = 0; at < 3; at++) {
      plane.clock.now += 31000;
      await report(false, "healthy", false);
    }
    expect(standing()).toMatchObject({ evidence: "unknown" });

    plane.clock.now += 1000;
    await report();
    expect(standing().evidence).toBe("available");
  });

  describe("held to the availability groups its reviews saw", () => {
    const actor = () => {
      const { id: userId } = plane.services.databaseHandle.sqlite
        .prepare("SELECT id FROM users WHERE username='admin'")
        .get() as { id: string };
      return { userId, username: "admin", ip: "127.0.0.1", requestId: randomUUID() };
    };
    const groupOf = (name: string, ...containerNames: string[]) => ({
      name,
      minimumAvailable: 1,
      evidenceFreshSeconds: AVAILABILITY_GROUPS.freshSeconds.maximum,
      members: containerNames.map((containerName) => ({ hostId, containerName, failureDomain: null, probeId: null })),
    });
    const groups = () => plane.services.availabilityGroups;
    const expectChanged = (response: { statusCode: number; body: string; json: <T>() => T }) => {
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json<{ error: string }>().error).toBe(API_ERRORS.availabilityChanged);
    };
    const readyCanary = async (jobId: string) => {
      await complete(jobId);
      plane.clock.now += 1000;
      await report(true);
      // Each look at the rollouts takes a sample: this first one starts the observation.
      expect((await current()).status).toBe("observing");
      for (let at = 0; at < 2; at++) {
        plane.clock.now += 31000;
        await report(true);
        await current();
      }
      expect((await current()).status).toBe("ready");
    };

    it("is refused once a group of its targets has changed: a member added or taken out, a group set up or taken away", async () => {
      const app = groups().add(actor(), groupOf("app", "canary", "follower")).id;
      expectChanged(
        await create("none", () => groups().change(actor(), app, groupOf("app", "canary", "follower", "spare"))),
      );
      expectChanged(await create("none", () => groups().change(actor(), app, groupOf("app", "canary", "follower"))));
      let files = "";
      expectChanged(
        await create("none", () => {
          files = groups().add(actor(), groupOf("files", "canary", "follower")).id;
        }),
      );
      expectChanged(await create("none", () => groups().remove(actor(), files)));
      expect(await work()).toEqual([]);
    });

    it("is refused where its two reviews saw one group differently", async () => {
      const app = groups().add(actor(), groupOf("app", "canary", "follower")).id;
      const canaryReview = await review("canary");
      groups().change(actor(), app, groupOf("app", "canary", "follower", "spare"));
      const targets = [
        { hostId, containerName: "canary", previewId: canaryReview, targetReference: digest },
        { hostId, containerName: "follower", previewId: await review("follower"), targetReference: digest },
      ];
      expectChanged(
        await admin.post(ROLLOUT_ROUTES.rollouts, {
          targets,
          observeMinutes: 1,
          externalDataIsolated: true,
          serviceVerificationRequired: true,
        }),
      );
    });

    it("is not held back by a change to a group none of its targets is in", async () => {
      const elsewhere = groups().add(actor(), groupOf("elsewhere", "other")).id;
      const created = await create("none", () => groups().change(actor(), elsewhere, groupOf("elsewhere", "other-2")));
      expect(created.statusCode, created.body).toBe(200);
      expect(await work()).toMatchObject([{ containerName: "canary" }]);
    });

    it("hands out no update and promotes no cohort while a group of its targets is not as approved", async () => {
      const app = groups().add(actor(), groupOf("app", "canary", "follower")).id;
      const created = await create();
      expect(created.statusCode, created.body).toBe(200);
      groups().change(actor(), app, groupOf("app", "canary", "follower", "spare"));
      expect(await work()).toEqual([]);

      groups().change(actor(), app, groupOf("app", "canary", "follower"));
      const [canary] = await work();
      expect(canary).toMatchObject({ containerName: "canary" });
      await readyCanary(canary!.id);

      groups().change(actor(), app, groupOf("app", "canary", "follower", "spare"));
      expectChanged(
        await admin.post(apiPath(ROLLOUT_ROUTES.rolloutPromote, { rolloutId: created.json<RolloutView>().id }), {
          serviceVerified: true,
          cohort: 0,
        }),
      );
      expect(await current()).toMatchObject({ status: "ready", current: 0 });
      expect(await work()).toEqual([]);
    });

    it("hands out no update of a rollout from before groups were kept, where a group touches its targets now", async () => {
      const app = groups().add(actor(), groupOf("app", "canary", "follower")).id;
      expect((await create()).statusCode).toBe(200);
      plane.services.databaseHandle.sqlite
        .prepare("UPDATE rollouts SET state_json = json_remove(state_json, '$.groups')")
        .run();
      expect(await work()).toEqual([]);

      // Where no group touches its targets, none can have changed under it.
      groups().remove(actor(), app);
      expect(await work()).toMatchObject([{ containerName: "canary" }]);
    });
  });

  it("stops observing when the containers have gone unlisted too long, though the host still reports", async () => {
    await create();
    const [canary] = await work();
    await complete(canary!.id);
    plane.clock.now += 1000;
    await report(true);
    expect((await current()).status).toBe("observing");

    for (let at = 0; at < 6; at++) {
      plane.clock.now += 31000;
      await report(true, "healthy", false);
      await current();
    }

    expect(await current()).toMatchObject({ status: "inconclusive", samples: 1 });
  });

  it("pins canary and follower jobs, gates promotion on fresh observation and service verification, and rejects a legacy reader", async () => {
    const response = await create();
    expect(response.statusCode, response.body).toBe(200);
    const plan = response.json<RolloutView>();
    expect(await work(false)).toEqual([]);
    const [canary] = await work();
    expect(canary).toMatchObject({
      containerName: "canary",
      automatic: true,
      rollout: { targetReference: digest, expectedSourceContainerId: "1".repeat(64), requireStateless: true },
    });
    // A person asked for it, yet it is a rollout's: it does not go ahead where its data cannot be copied first.
    expect(canary).not.toHaveProperty("allowWithoutCheckpoint");
    expect(await work()).toEqual([]);
    // An ordinary update cannot attach a sequential mutable-tag run to this rollout job.
    const normal = await admin.post(apiPath(API_ROUTES.containerActions, { hostId, containerName: "canary" }), {
      action: "update",
      previewId: await review("canary"),
    });
    expect(normal.statusCode).toBe(409);
    expect(
      (
        await admin.post(apiPath(ROLLOUT_ROUTES.rolloutPromote, { rolloutId: plan.id }), {
          serviceVerified: true,
          cohort: 0,
        })
      ).statusCode,
    ).toBe(409);
    await complete(canary!.id);
    plane.clock.now += 1000;
    await report(true);
    expect((await current()).status).toBe("observing");
    for (let at = 0; at < 2; at++) {
      plane.clock.now += 31000;
      await report(true);
      await current();
    }
    expect((await current()).status).toBe("ready");
    expect(
      (
        await admin.post(apiPath(ROLLOUT_ROUTES.rolloutPromote, { rolloutId: plan.id }), {
          serviceVerified: false,
          cohort: 0,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await admin.post(apiPath(ROLLOUT_ROUTES.rolloutPromote, { rolloutId: plan.id }), {
          serviceVerified: true,
          cohort: 0,
        })
      ).statusCode,
    ).toBe(200);
    expect((await work())[0]).toMatchObject({ containerName: "follower", rollout: { targetReference: digest } });
  });
  it("snapshots targets across hosts and keeps the follower on its own host", async () => {
    const firstHost = hostId,
      firstToken = token;
    const firstPreview = await review("canary");
    const enrolled = (await admin.post(API_ROUTES.hosts, { label: "Follower-host" })).json<EnrolledHostView>();
    hostId = enrolled.host.id;
    token = runnerTokenOf(enrolled);
    expect((await report()).statusCode).toBe(200);
    const secondHost = hostId;
    const secondPreview = await review("follower");
    hostId = firstHost;
    token = firstToken;
    const created = await admin.post(ROLLOUT_ROUTES.rollouts, {
      targets: [
        { hostId: firstHost, containerName: "canary", previewId: firstPreview, targetReference: digest },
        { hostId: secondHost, containerName: "follower", previewId: secondPreview, targetReference: digest },
      ],
      observeMinutes: 1,
      externalDataIsolated: true,
      serviceVerificationRequired: true,
    });
    expect(created.statusCode, created.body).toBe(200);
    const plan = created.json<RolloutView>();
    expect(plan.targets.map((target) => target.hostId)).toEqual([firstHost, secondHost]);
    expect((await work())[0]).toMatchObject({
      containerName: "canary",
      rollout: { expectedSourceContainerId: "1".repeat(64) },
    });
  });
  it("keeps a held rollout's canary counted as going down until its job has ended, and lets its follower go", async () => {
    const response = await create();
    const plan = response.json<RolloutView>();
    const [canary] = await work();
    const stillToReplace = () =>
      plane.services.rollouts.containersStillToReplace().map(({ containerName }) => containerName);
    expect(stillToReplace()).toEqual(["canary", "follower"]);

    const held = await admin.post(apiPath(ROLLOUT_ROUTES.rolloutHold, { rolloutId: plan.id }), {});
    expect(held.statusCode, held.body).toBe(200);

    // The runner has the canary's job and may still be replacing it: holding the plan did not take that back.
    expect(stillToReplace()).toEqual(["canary"]);
    // Nothing is handed out again for a held plan.
    expect(await work()).toEqual([]);
    await complete(canary!.id);
    // Ended, but what its host listed last is from before it did: that listing says nothing of the canary now.
    expect(stillToReplace()).toEqual(["canary"]);
    plane.clock.now += 500;
    await report(true);
    expect(stillToReplace()).toEqual([]);
  });

  // FIX-087: a job's own answer is not a look at the container it changed.
  it("keeps a failed canary counted as going down until its host has listed its containers since", async () => {
    const plan = (await create()).json<RolloutView>();
    const [canary] = await work();
    const stillToReplace = () =>
      plane.services.rollouts.containersStillToReplace().map(({ containerName }) => containerName);
    await admin.post(apiPath(ROLLOUT_ROUTES.rolloutHold, { rolloutId: plan.id }), {});
    await report(true);
    plane.clock.now += 500;

    await complete(canary!.id, false);
    // Asked by another rollout about its own step, this one's canary is still in doubt.
    expect(plane.services.rollouts.containersStillToReplace("another")).toMatchObject([{ containerName: "canary" }]);
    expect(stillToReplace()).toEqual(["canary"]);

    // A report whose listing failed carries the rows of before: no newer word.
    plane.clock.now += 500;
    await report(false, "healthy", false);
    expect(stillToReplace()).toEqual(["canary"]);

    plane.clock.now += 500;
    await report(false);
    expect(stillToReplace()).toEqual([]);
  });

  describe("a yes to one cohort", () => {
    const promote = (rolloutId: string, body: object) =>
      admin.post(apiPath(ROLLOUT_ROUTES.rolloutPromote, { rolloutId }), body);
    // Watched through its observation: three healthy listings of what its job left.
    const observed = async (followerReplaced: boolean) => {
      plane.clock.now += 1000;
      await report(true, "healthy", true, followerReplaced);
      await current();
      for (let at = 0; at < 2; at++) {
        plane.clock.now += 31000;
        await report(true, "healthy", true, followerReplaced);
        await current();
      }
    };
    // The first cohort ready, with the yes a page would send for it.
    const firstCohortReady = async () => {
      const plan = (await create()).json<RolloutView>();
      const [canary] = await work();
      await complete(canary!.id);
      await observed(false);
      expect(await current()).toMatchObject({ status: "ready", current: 0 });
      return { plan, yesToFirst: { serviceVerified: true, cohort: 0 } };
    };

    it("is refused for the cohort after it, once that one is ready, and one fresh yes to that one is taken", async () => {
      const { plan, yesToFirst } = await firstCohortReady();
      expect((await promote(plan.id, yesToFirst)).statusCode).toBe(200);
      const [follower] = await work();
      await complete(follower!.id);
      await observed(true);
      expect(await current()).toMatchObject({ status: "ready", current: 1 });

      // The same yes, from a tab still showing the first cohort.
      expect((await promote(plan.id, yesToFirst)).statusCode).toBe(409);
      expect(await current()).toMatchObject({ status: "ready", current: 1 });

      expect((await promote(plan.id, { serviceVerified: true, cohort: 1 })).statusCode).toBe(200);
      expect((await current()).status).toBe("completed");
    });

    it("is refused when it does not say which cohort it was for, as a page from before this sends it", async () => {
      const { plan } = await firstCohortReady();

      expect((await promote(plan.id, { serviceVerified: true })).statusCode).toBe(400);
      expect(await current()).toMatchObject({ status: "ready", current: 0 });
      expect(await work()).toEqual([]);
    });

    it("is refused for a cohort that is not ready yet, even named rightly", async () => {
      const { plan, yesToFirst } = await firstCohortReady();
      await promote(plan.id, yesToFirst);

      expect((await promote(plan.id, { serviceVerified: true, cohort: 1 })).statusCode).toBe(409);
      expect((await current()).current).toBe(1);
    });
  });

  it("fails a bad canary, and blocks writable data", async () => {
    expect((await create("present")).statusCode).toBe(409);
    const response = await create();
    expect(response.statusCode, response.body).toBe(200);
    const plan = response.json<RolloutView>();
    const [job] = await work();
    await complete(job!.id);
    plane.clock.now += 1000;
    await report(true, "unhealthy");
    expect((await current()).status).toBe("failed");
    expect(
      (
        await admin.post(apiPath(ROLLOUT_ROUTES.rolloutPromote, { rolloutId: plan.id }), {
          serviceVerified: true,
          cohort: 0,
        })
      ).statusCode,
    ).toBe(409);
    expect(await work()).toEqual([]);
  });
  it("makes absent fresh reports inconclusive without dispatching a follower", async () => {
    const plan = (await create()).json<RolloutView>();
    const [job] = await work();
    await complete(job!.id);
    plane.clock.now += 190_000;
    expect((await current()).status).toBe("inconclusive");
    expect(
      (
        await admin.post(apiPath(ROLLOUT_ROUTES.rolloutPromote, { rolloutId: plan.id }), {
          serviceVerified: true,
          cohort: 0,
        })
      ).statusCode,
    ).toBe(409);
    expect(await work()).toEqual([]);
  });
  it("Hold revokes admission before mutation", async () => {
    const plan = (await create()).json<RolloutView>();
    const [job] = await work();
    const authorize = () =>
      plane.runnerApp.inject({
        method: "POST",
        url: apiPath(RUNNER_ROUTES.jobAuthorization, { jobId: job!.id }),
        headers: headers(),
        payload: { members: [{ name: "canary", composeProject: null }] },
      });
    expect((await authorize()).json()).toEqual({ authorized: true });
    expect((await admin.post(apiPath(ROLLOUT_ROUTES.rolloutHold, { rolloutId: plan.id }))).statusCode).toBe(200);
    expect((await authorize()).json()).toEqual({ authorized: false });
    await complete(job!.id);
    expect((await current()).status).toBe("held");
    expect(await work()).toEqual([]);
  });
  it("says yes again only to its own runner, about its own canary, while it is delivered, unexpired and the owner's", async () => {
    await create();
    const sqlite = plane.services.databaseHandle.sqlite;
    const { id: pending } = sqlite.prepare("SELECT id FROM jobs WHERE container_name = 'canary'").get() as {
      id: string;
    };
    const canaryAlone = [{ name: "canary", composeProject: null }];
    const answer = async (members = canaryAlone, jobId = pending, asking = headers()) =>
      (
        await plane.runnerApp.inject({
          method: "POST",
          url: apiPath(RUNNER_ROUTES.jobAuthorization, { jobId }),
          headers: asking,
          payload: { members },
        })
      ).json<{ authorized: boolean }>().authorized;
    // Not yet handed to its runner.
    expect(await answer(canaryAlone, pending)).toBe(false);
    const [canary] = await work();
    expect(canary!.id).toBe(pending);
    expect(await answer()).toBe(true);

    expect(await answer([{ name: "follower", composeProject: null }])).toBe(false);
    expect(await answer(canaryAlone, randomUUID())).toBe(false);
    // A runner that said since it does no rollouts, and another host's.
    const rollouts = plane.services.databaseHandle.sqlite.prepare("UPDATE hosts SET rollouts = ? WHERE id = ?");
    rollouts.run(0, hostId);
    expect(await answer()).toBe(false);
    rollouts.run(1, hostId);
    const ownToken = token;
    token = runnerTokenOf((await admin.post(API_ROUTES.hosts, { label: "Rollout-lab-2" })).json<EnrolledHostView>());
    await report();
    const otherHost = headers();
    token = ownToken;
    expect(await answer(canaryAlone, pending, otherHost)).toBe(false);
    // Not a rollout at all.
    await admin.post(apiPath(API_ROUTES.containerActions, { hostId, containerName: "follower" }), {
      action: "restart",
    });
    const [restart] = await work();
    expect(restart).toMatchObject({ containerName: "follower", action: "restart" });
    expect(await answer([{ name: "follower", composeProject: null }], restart!.id)).toBe(false);

    // Asked for by someone who no longer signs in: as when another person promoted it, before one person.
    const { cedar } = Object.fromEntries(
      await addLegacyPeople(plane.services.databaseHandle, [
        { username: "cedar", role: "admin", status: "deactivated" },
      ]),
    ) as { cedar: string };
    const requester = sqlite.prepare("UPDATE jobs SET requested_by_user_id = ? WHERE id = ?");
    const { requested_by_user_id: owner } = sqlite
      .prepare("SELECT requested_by_user_id FROM jobs WHERE id = ?")
      .get(pending) as { requested_by_user_id: string };
    requester.run(cedar, pending);
    expect(await answer()).toBe(false);
    requester.run(owner, pending);
    const held = vi.spyOn(plane.services.maintenance, "held").mockReturnValue(true);
    expect(await answer()).toBe(false);
    held.mockRestore();
    const now = plane.clock.now;
    plane.clock.now = canary!.expiresAt;
    expect(await answer()).toBe(false);
    plane.clock.now = now;
    expect(await answer()).toBe(true);
    await complete(canary!.id);
    expect(await answer()).toBe(false);
  });
});
