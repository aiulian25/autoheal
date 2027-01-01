import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeOllama, answer } from "../../../test/fakes/fake-ollama.js";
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
  type RunbookSuggestionView,
  type RunbookView,
} from "../../shared/api.js";
import {
  APPROVAL_EXPIRY_MILLISECONDS,
  MILLISECONDS_PER_DAY,
  OUTCOMES,
  VERDICT_ESCALATED,
  VERDICT_FIXED,
  VERDICT_SKIPPED,
} from "../../shared/constants.js";
import { RUNNER_ROUTES, type DecisionResponse, type WorkResponse } from "../../shared/protocol.js";

interface Approval {
  choice: string;
  target?: string;
  note?: string;
}

describe("runbook drafts from recurring escalations", () => {
  let ollama: FakeOllama;
  let controlPlane: TestControlPlane;
  let admin: TestClient;
  let token: string;

  beforeEach(async () => {
    ollama = await FakeOllama.start();
    // Ollama does not answer: every failure waits for a person.
    ollama.handler = () => ({ status: 500, body: {} });
    controlPlane = await startTestControlPlane({ ollamaUrl: ollama.url() });
    admin = (await fullySignedInAdmin(controlPlane)).client;
    token = runnerTokenOf((await admin.post(API_ROUTES.hosts, { label: "HP" })).json<EnrolledHostView>());
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
    await ollama.close();
  });

  const runner = (method: "GET" | "POST", url: string, payload?: object) =>
    controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
  const suggested = async () => (await admin.get(API_ROUTES.runbookSuggestions)).json<RunbookSuggestionView[]>();
  const draftPath = (key: string) => apiPath(API_ROUTES.runbookSuggestionDraft, { key });

  // A container dies, and Ollama's silence leaves it to a person.
  async function escalate(container: string, daysAgo: number) {
    const submission = {
      detectedAt: controlPlane.clock.now - daysAgo * MILLISECONDS_PER_DAY,
      report: {
        containerName: container,
        image: `${container}:1`,
        trigger: "die",
        stateSummary: "status=exited",
        healthOutputs: [],
        knownContainers: ["paperless", "tika", "redis", "npm"],
        // One Compose project, whose files say paperless waits for tika: the dependency the model may restart.
        projectContainers: ["paperless", "tika", "redis"],
        dependencies: ["tika"],
        protectedContainers: ["npm"],
        logs: "error",
      },
    };
    return (await runner("POST", RUNNER_ROUTES.incidents, submission)).json<DecisionResponse>().incidentId;
  }

  // A person approves a fix, and its runner takes it.
  async function approve(incidentId: string, approval: Approval) {
    const approved = await admin.post(apiPath(API_ROUTES.incidentApproval, { incidentId }), approval);
    expect(approved.statusCode, approved.body).toBe(200);
    const [item] = (await runner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().items;
    return item!;
  }

  // The runner reports how the fix went: by default, it held.
  async function report(workItemId: string, verdict: string = VERDICT_FIXED) {
    const result = { outcome: verdict, verdict, executed: verdict === VERDICT_FIXED };
    expect((await runner("POST", apiPath(RUNNER_ROUTES.workResult, { workItemId }), result)).statusCode).toBe(204);
  }

  async function settle(container: string, daysAgo: number, approval: Approval) {
    await report((await approve(await escalate(container, daysAgo), approval)).id);
  }

  it("suggests a container escalated three times and settled by the same fix, drafts it and tries it on request", async () => {
    // Only the last 30 days count, and two escalations of tika are not enough.
    for (const days of [40, 9, 5, 2]) {
      await settle("paperless", days, {
        choice: "restart_dependency",
        target: "tika",
        note: `tika was down ${days} days ago`,
      });
    }
    for (const days of [8, 3]) await settle("tika", days, { choice: "restart" });
    // Nor is a fix the runner found no longer needed.
    const skipped = await approve(await escalate("paperless", 7), { choice: "restart_dependency", target: "tika" });
    await report(skipped.id, VERDICT_SKIPPED);

    const [suggestion, ...others] = await suggested();
    expect(others).toEqual([]);
    expect(suggestion).toMatchObject({
      hostLabel: "HP",
      containerName: "paperless",
      trigger: "die",
      action: "restart_dependency",
      target: "tika",
      title: "paperless: restart tika when it dies",
      runbookId: null,
      replay: null,
    });
    expect(suggestion!.incidents).toHaveLength(3);

    // The model now answers as the draft says, but once it picks another dependency.
    let calls = 0;
    ollama.handler = () =>
      answer({ action: "restart_dependency", target: calls++ === 0 ? "redis" : "tika", diagnosis: "it is down" });
    const drafted = await admin.post(draftPath(suggestion!.key));
    expect(drafted.statusCode, drafted.body).toBe(200);
    const view = drafted.json<RunbookSuggestionView>();
    await controlPlane.services.replayService.whenFinished(view.replay!.id);
    expect((await suggested())[0]).toMatchObject({
      key: suggestion!.key,
      runbookId: view.runbookId,
      replay: { status: "finished", matched: 2, incidents: 3 },
    });

    // Tried again, the same draft is replayed, and its newest replay counts.
    const again = (await admin.post(draftPath(suggestion!.key))).json<RunbookSuggestionView>();
    expect(again.runbookId).toBe(view.runbookId);
    await controlPlane.services.replayService.whenFinished(again.replay!.id);
    expect((await suggested())[0]!.replay).toMatchObject({ id: again.replay!.id, matched: 3 });

    const runbook = (await admin.get(apiPath(API_ROUTES.runbook, { runbookId: view.runbookId! }))).json<RunbookView>();
    expect(runbook).toMatchObject({ scope: "container", pattern: "paperless", title: suggestion!.title });
    expect(runbook.publishedVersion).toBeNull();
    const [version] = runbook.versions;
    expect(version!.body).toContain('When paperless dies, answer "restart_dependency" with target "tika"');
    expect(version!.body).toContain("tika was down 2 days ago");
    expect(version!.body).not.toContain("tika was down 40 days ago");

    // Published, the case is answered.
    await admin.post(apiPath(API_ROUTES.runbookPublish, { runbookId: runbook.id, versionId: version!.id }));
    expect(await suggested()).toEqual([]);
  });

  describe("its score", () => {
    const restartTika = { choice: "restart_dependency", target: "tika" };
    const answersAsTheFix = () => answer({ action: "restart_dependency", target: "tika", diagnosis: "it is down" });
    const answersUnsure = () => answer({ action: "escalate", diagnosis: "unsure" });
    const drafted = async (key: string) => {
      const view = (await admin.post(draftPath(key))).json<RunbookSuggestionView>();
      await controlPlane.services.replayService.whenFinished(view.replay!.id);
      return view;
    };
    const replayed = async (draftVersionIds: string[], incidentIds: string[]) => {
      const started = await admin.post(API_ROUTES.replays, {
        draftVersionIds,
        incidentCount: incidentIds.length,
        incidentIds,
      });
      expect(started.statusCode, started.body).toBe(200);
      await controlPlane.services.replayService.whenFinished(started.json<{ id: string }>().id);
    };

    // FIX-124: a run that ended without answering for every incident is no score.
    describe("beside a newer replay of the same draft that did not answer for every incident", () => {
      const sqlite = () => controlPlane.services.databaseHandle.sqlite;
      // A later run of the same draft on the same incidents, ended as a restart leaves one, holding the first
      // `kept` of the earlier run's answers, the first of them `copies` times.
      const cutShort = (earlierId: string, kept: number, copies = 1) => {
        const run = sqlite().prepare("SELECT * FROM replay_runs WHERE id = ?").get(earlierId) as Record<
          string,
          unknown
        >;
        const later = { ...run, id: `${earlierId.slice(0, -4)}0000`, created_at: Number(run.created_at) + 60_000 };
        const columns = Object.keys(later);
        sqlite()
          .prepare(`INSERT INTO replay_runs (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
          .run(...Object.values(later));
        const results = sqlite()
          .prepare("SELECT * FROM replay_results WHERE replay_run_id = ? ORDER BY id")
          .all(earlierId) as Record<string, unknown>[];
        const copied = [...Array.from({ length: copies - 1 }, () => results[0]!), ...results.slice(0, kept)];
        for (const { id: _id, ...result } of copied) {
          const fields = Object.keys(result);
          sqlite()
            .prepare(`INSERT INTO replay_results (${fields.join(",")}) VALUES (${fields.map(() => "?").join(",")})`)
            .run(...Object.values({ ...result, replay_run_id: later.id }));
        }
        return String(later.id);
      };
      const scored = async () => {
        for (const days of [6, 4, 1]) await settle("paperless", days, restartTika);
        const [suggestion] = await suggested();
        ollama.handler = answersAsTheFix;
        return drafted(suggestion!.key);
      };

      it.each([
        ["no answer at all", 0],
        ["an answer for one of the three", 1],
      ])("keeps the score of the last one that did, with %s", async (_what, kept) => {
        const view = await scored();
        const whole = { id: view.replay!.id, status: "finished", matched: 3, incidents: 3 };
        expect((await suggested())[0]!.replay).toEqual(whole);

        cutShort(view.replay!.id, kept);

        expect((await suggested())[0]!.replay).toEqual(whole);
      });

      it("counts an incident answered twice once, and takes that run when it answered for all three", async () => {
        const view = await scored();

        const later = cutShort(view.replay!.id, 3, 2);

        expect((await suggested())[0]!.replay).toEqual({ id: later, status: "finished", matched: 3, incidents: 3 });
      });

      it("does not take two answers for one incident as answers for two", async () => {
        const view = await scored();

        cutShort(view.replay!.id, 2, 2);

        expect((await suggested())[0]!.replay).toMatchObject({ id: view.replay!.id, matched: 3 });
      });
    });

    it("stays the case's own when its draft is replayed on other incidents, or beside another draft", async () => {
      for (const days of [6, 4, 1]) await settle("paperless", days, restartTika);
      const [suggestion] = await suggested();
      ollama.handler = answersAsTheFix;
      const view = await drafted(suggestion!.key);
      const own = { id: view.replay!.id, status: "finished", matched: 3, incidents: 3 };
      expect((await suggested())[0]!.replay).toEqual(own);

      ollama.handler = answersUnsure;
      const versionId = (
        await admin.get(apiPath(API_ROUTES.runbook, { runbookId: view.runbookId! }))
      ).json<RunbookView>().versions[0]!.id;
      const elsewhere = [await escalate("redis", 3), await escalate("redis", 2), await escalate("redis", 1)];
      await replayed([versionId], elsewhere);
      const other = (
        await admin.post(API_ROUTES.runbooks, {
          scope: "container",
          pattern: "redis",
          title: "redis",
          body: "Escalate.",
        })
      ).json<RunbookView>().versions[0]!.id;
      await replayed(
        [versionId, other],
        suggestion!.incidents.map(({ id }) => id),
      );

      expect((await suggested())[0]!.replay).toEqual(own);
    });

    it("is each host's own for a container of the same name, though both share one draft", async () => {
      for (const days of [6, 4, 1]) await settle("paperless", days, restartTika);
      const first = token;
      token = runnerTokenOf((await admin.post(API_ROUTES.hosts, { label: "Birch" })).json<EnrolledHostView>());
      for (const days of [5, 3, 2]) await settle("paperless", days, restartTika);
      token = first;
      const cases = await suggested();
      const keyOf = (host: string) => cases.find(({ hostLabel }) => hostLabel === host)!.key;

      ollama.handler = answersAsTheFix;
      const onHp = await drafted(keyOf("HP"));
      ollama.handler = answersUnsure;
      const onBirch = await drafted(keyOf("Birch"));

      expect(onBirch.runbookId).toBe(onHp.runbookId);
      const scores = Object.fromEntries(
        (await suggested()).map(({ hostLabel, replay }) => [hostLabel, replay?.matched]),
      );
      expect(scores).toEqual({ HP: 3, Birch: 0 });

      // Published, the one runbook is every host's for a container of that name: it answers both cases, and it is
      // among the instructions for an incident of that container on either host.
      const { runbooksService } = controlPlane.services;
      const runbook = runbooksService.get(onHp.runbookId!);
      const version = runbook.versions.at(-1)!.id;
      expect(
        (await admin.post(apiPath(API_ROUTES.runbookPublish, { runbookId: runbook.id, versionId: version })))
          .statusCode,
      ).toBe(200);
      expect(await suggested()).toEqual([]);
      const applies = (host: string) =>
        runbooksService
          .instructionsFor({ hostLabel: host, containerName: "paperless", image: "paperless:1" } as never)
          .map(({ title }) => title);
      expect(applies("HP")).toEqual(applies("Birch"));
      expect(applies("Birch")).toContain(runbook.title);
    });
  });

  it("counts only the matches with the fix that held, sets a case aside when its draft is archived", async () => {
    for (const days of [6, 4, 1]) await settle("paperless", days, { choice: "restart" });
    const [suggestion] = await suggested();
    // The model escalates each time: about paperless, as the fix was, but not to restart it.
    ollama.handler = () => answer({ action: "escalate", diagnosis: "unsure" });
    const view = (await admin.post(draftPath(suggestion!.key))).json<RunbookSuggestionView>();
    await controlPlane.services.replayService.whenFinished(view.replay!.id);
    expect((await suggested())[0]!.replay).toMatchObject({ status: "finished", matched: 0, incidents: 3 });

    expect((await admin.post(draftPath("0".repeat(64)))).json()).toEqual({ error: "runbook_suggestion_not_found" });

    await admin.post(apiPath(API_ROUTES.runbookArchive, { runbookId: view.runbookId! }));
    expect(await suggested()).toEqual([]);
  });

  it("takes no restart Docker could not check afterwards for a fix that held, until a person's next one holds", async () => {
    for (const days of [6, 4]) await settle("paperless", days, { choice: "restart" });
    const incidentId = await escalate("paperless", 1);
    const item = await approve(incidentId, { choice: "restart" });
    const unchecked = { outcome: OUTCOMES.notChecked("paperless"), verdict: VERDICT_ESCALATED, executed: true };
    const sent = await runner("POST", apiPath(RUNNER_ROUTES.workResult, { workItemId: item.id }), unchecked);
    expect(sent.statusCode).toBe(204);
    expect(await suggested()).toEqual([]);

    // Back with the person, and nothing restarted again meanwhile: their next restart, once it holds, counts.
    expect((await runner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().items).toEqual([]);
    await report((await approve(incidentId, { choice: "restart" })).id);
    expect(await suggested()).toHaveLength(1);
  });

  it("counts an escalation once when a late result settles it a second time", async () => {
    await settle("paperless", 5, { choice: "restart" });
    const incidentId = await escalate("paperless", 3);
    const late = await approve(incidentId, { choice: "restart" });
    // The fix expires before the runner reports it, and a person approves it again.
    controlPlane.clock.now += APPROVAL_EXPIRY_MILLISECONDS;
    expect((await runner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().items).toEqual([]);
    await report((await approve(incidentId, { choice: "restart" })).id);
    await report(late.id);
    expect(await suggested()).toEqual([]);

    await settle("paperless", 1, { choice: "restart" });
    expect((await suggested())[0]!.incidents).toHaveLength(3);
  });
});
