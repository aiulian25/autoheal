import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { z } from "zod";
import {
  PUBLIC_ORIGIN,
  runnerTokenOf,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
} from "../../../test/support/control-plane.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { FakeHomeAssistant } from "../../../test/fakes/fake-home-assistant.js";
import { containerSnapshot, heartbeatWith, hostHealth } from "../../../test/support/inventory.js";
import {
  API_ROUTES,
  apiPath,
  type CreatedWidgetKeyView,
  type EnrolledHostView,
  type TaskSummaryView,
} from "../../shared/api.js";
import {
  APP_VERSION,
  HOST_HEALTH_STALE_AFTER_MILLISECONDS,
  HOST_SILENT_AFTER_MILLISECONDS,
  MILLISECONDS_PER_MINUTE,
  MILLISECONDS_PER_SECOND,
  JOB_OUTCOMES,
  POWER,
  ROLE_VIEWER,
  SETTING_KEYS,
} from "../../shared/constants.js";
import {
  RUNNER_ROUTES,
  type Heartbeat,
  type PackageCheck,
  type PackageFacts,
  type WorkResponse,
} from "../../shared/protocol.js";
import { JARVIS_LIMITS, type JarvisConnected, type JarvisView } from "../../shared/jarvis.js";
import { settleDispatchedWork } from "../backups/settle-dispatched-work.js";
import {
  auditEvents,
  containerControls,
  hosts,
  ignoredVersions,
  jarvisItems,
  tasks,
  users,
} from "../database/schema.js";
import { rebootTaskKey } from "../tasks/detectors.js";

describe("Jarvis", () => {
  let controlPlane: TestControlPlane;
  let admin: TestClient;

  beforeEach(async () => {
    controlPlane = await startTestControlPlane();
    admin = (await fullySignedInAdmin(controlPlane)).client;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(null, { status: 200 })),
    );
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  const withHomeAssistant = () =>
    admin.put(apiPath(API_ROUTES.integration, { kind: "homeAssistant" }), {
      url: "http://ha.test:8123",
      token: "synthetic-token",
    });
  const connected = async () => {
    await withHomeAssistant();
    return (await admin.post(API_ROUTES.jarvisConnect, {})).json<JarvisConnected>();
  };
  const asHomeAssistant = (method: "GET" | "POST", url: string, key?: string, payload?: object) =>
    // As Home Assistant calls: no session, and no Origin.
    controlPlane.app.inject({
      method,
      url,
      headers: { host: new URL(PUBLIC_ORIGIN).host, ...(key === undefined ? {} : { "x-api-key": key }) },
      ...(payload === undefined ? {} : { payload }),
    });

  it("needs Home Assistant first, then gives one block and one key", async () => {
    expect((await admin.post(API_ROUTES.jarvisConnect, {})).statusCode).toBeGreaterThanOrEqual(400);
    const answer = await connected();
    expect(answer.view.connected).toBe(true);
    expect(answer.view.setup).toContain("webhook_id: autoheal-");
    expect(answer.view.setup).not.toContain(answer.secret);
    const shownLater = (await admin.get(API_ROUTES.jarvis)).json<JarvisView>();
    expect(JSON.stringify(shownLater)).not.toContain(answer.secret);
  });

  it("opens only to its own key", async () => {
    const { secret } = await connected();
    const widget = (await admin.post(API_ROUTES.widgetKeys, { name: "w" })).json<CreatedWidgetKeyView>();
    expect((await asHomeAssistant("GET", API_ROUTES.jarvisStatus)).statusCode).toBe(401);
    expect((await asHomeAssistant("GET", API_ROUTES.jarvisStatus, widget.secret)).statusCode).toBe(401);
    expect((await asHomeAssistant("GET", API_ROUTES.jarvisStatus, secret)).statusCode).toBe(200);
    expect((await asHomeAssistant("GET", API_ROUTES.widget, secret)).statusCode).toBe(401);
    expect((await asHomeAssistant("POST", API_ROUTES.jarvisHeard, widget.secret, { nonce: "x" })).statusCode).toBe(401);
    // Its key does not pass the check on any other state change.
    expect((await asHomeAssistant("POST", API_ROUTES.widgetKeys, secret, { name: "x" })).statusCode).toBe(403);
    // A session does not open these routes either, and the key is not listed with the others.
    expect((await admin.get(API_ROUTES.jarvisStatus)).statusCode).toBe(401);
    expect((await admin.get(API_ROUTES.widgetKeys)).json<unknown[]>()).toHaveLength(1);
  });

  it("stops at once when disconnected", async () => {
    const { secret } = await connected();
    await admin.delete(API_ROUTES.jarvis);
    expect((await asHomeAssistant("GET", API_ROUTES.jarvisStatus, secret)).statusCode).toBe(401);
    expect((await admin.get(API_ROUTES.jarvis)).json<JarvisView>().connected).toBe(false);
  });

  it("proves both roads by Jarvis's answer", async () => {
    const { secret } = await connected();
    expect((await admin.post(API_ROUTES.jarvisTest, {})).json<{ delivered: boolean }>().delivered).toBe(true);
    expect((await admin.get(API_ROUTES.jarvis)).json<JarvisView>().testing).toBe(true);
    const sent = vi.mocked(fetch).mock.calls.at(-1)!;
    expect(String(sent[0])).toMatch(/^http:\/\/ha\.test:8123\/api\/webhook\/autoheal-/);
    const { nonce } = JSON.parse(String(sent[1]!.body)) as { nonce: string };

    await asHomeAssistant("POST", API_ROUTES.jarvisHeard, secret, { nonce: "wrong" });
    expect((await admin.get(API_ROUTES.jarvis)).json<JarvisView>().lastTestMilliseconds).toBeNull();
    expect((await asHomeAssistant("POST", API_ROUTES.jarvisHeard, secret, { nonce })).statusCode).toBe(204);
    const view = (await admin.get(API_ROUTES.jarvis)).json<JarvisView>();
    expect(view.testing).toBe(false);
    expect(view.lastTestMilliseconds).not.toBeNull();
    expect(view.lastHeardAt).not.toBeNull();
  });

  describe("asked how the servers are", () => {
    const beat = async (token: string, containers: Parameters<typeof containerSnapshot>[0][]) =>
      controlPlane.runnerApp.inject({
        method: "POST",
        url: RUNNER_ROUTES.heartbeat,
        headers: { authorization: `Bearer ${token}` },
        payload: heartbeatWith({ containers: containers.map((container) => containerSnapshot(container)) }),
      });
    const enrol = async (label: string) => (await admin.post(API_ROUTES.hosts, { label })).json<EnrolledHostView>();
    const asked = async (secret: string, about?: string) =>
      (
        await asHomeAssistant(
          "GET",
          `${API_ROUTES.jarvisSummary}${about === undefined ? "" : `?about=${encodeURIComponent(about)}`}`,
          secret,
        )
      ).json<{ say: string; text: string }>();

    it("answers in counts, leaving out build containers, and only to its key", async () => {
      const { secret } = await connected();
      expect((await asHomeAssistant("GET", API_ROUTES.jarvisSummary)).statusCode).toBe(401);
      const orion = await enrol("Orion2480");
      await beat(runnerTokenOf(orion), [
        { name: "sonarr" },
        { name: "radarr" },
        { name: "buildx_buildkit_x", image: "moby/buildkit:1", state: "exited", exitCode: 1, health: "none" },
      ]);
      const { say } = await asked(secret);
      expect(say).toContain("The 1 machine is up, with 2 of 2 containers running.");
      expect(say).toContain("Nothing needs you.");
      const one = await asked(secret, "orion twenty four eighty");
      expect(one.say).toContain("Orion twenty four eighty is up, with 2 of 2 containers running.");
      expect(one.text).toContain("Orion2480 is up");
    });

    it("knows a renamed machine by both names, and says so when it knows none", async () => {
      const { secret } = await connected();
      const host = await enrol("Orion2480");
      await beat(runnerTokenOf(host), [{ name: "sonarr" }]);
      await admin.request({
        method: "PATCH",
        url: apiPath(API_ROUTES.host, { hostId: host.host.id }),
        payload: { label: "Tower" },
      });
      expect((await asked(secret, "tower")).say).toContain("Tower is up");
      expect((await asked(secret, "orion 2480")).say).toContain("Tower is up");
      const unknown = await asked(secret, 'toaster"; say {yes}');
      expect(unknown.say).toContain("I know no machine called toaster");
      expect(unknown.say).not.toMatch(/[";{}]/);
    });

    it("refuses a name another machine goes by, and uses one it is given", async () => {
      const { secret } = await connected();
      const first = await enrol("Rowan");
      const second = await enrol("OrionBx3");
      await beat(runnerTokenOf(first), [{ name: "a" }]);
      const named = await admin.put(API_ROUTES.jarvisAliases, { hostId: first.host.id, aliases: ["the laptop"] });
      expect(named.statusCode).toBe(204);
      expect((await asked(secret, "the laptop")).say).toContain("Rowan");
      const taken = await admin.put(API_ROUTES.jarvisAliases, { hostId: second.host.id, aliases: ["The Laptop"] });
      expect(taken.statusCode).toBe(409);
    });
  });

  describe("telling it", () => {
    const openTask = (key: string, label: string, age: number) => {
      const database = controlPlane.services.databaseHandle.database;
      const hostId = randomUUID();
      const now = controlPlane.clock.now;
      database
        .insert(hosts)
        .values({ id: hostId, label: `Host${hostId.slice(0, 4)}`, tokenHash: hostId, tokenHint: "x", enrolledAt: now })
        .run();
      database
        .insert(tasks)
        .values({
          id: randomUUID(),
          number: Math.floor(Math.random() * 1_000_000),
          title: "synthetic",
          status: "todo",
          priority: "medium",
          source: "detector",
          detectorKey: key.replace("HOST", hostId),
          hostId,
          resourceKind: "container",
          resourceLabel: label,
          createdAt: now - age,
          updatedAt: now,
          lastSeenAt: now,
        } as never)
        .run();
      return hostId;
    };
    const told = () =>
      vi
        .mocked(fetch)
        .mock.calls.filter(([url]) => String(url).includes("/api/webhook/"))
        .map(
          ([, init]) =>
            JSON.parse(String(init!.body)) as {
              id: string;
              kind: string;
              tier: string;
              host: string;
              from?: string;
              to?: string;
              say: string;
              text: string;
              names: string[];
              code?: string;
            },
        );
    const view = async () => controlPlane.services.jarvis.view();
    const confirmsAs = (secret: string, id: string) =>
      asHomeAssistant("POST", API_ROUTES.jarvisHeard, secret, { nonce: id });
    const passes = async (milliseconds: number) => {
      controlPlane.clock.now += milliseconds + 1;
      await controlPlane.services.jarvis.tick();
    };
    // What Home Assistant writes into its answer box, as Autoheal's socket hears it.
    const box = "input_text.autoheal_answers";
    const seconds = () => Math.floor(controlPlane.clock.now / MILLISECONDS_PER_SECOND);
    const read = (line: string, entityId = box) => controlPlane.services.jarvis.read(entityId, line);

    it("says what stayed a problem once, and only that", async () => {
      const { secret } = await connected();
      openTask("container:HOST:sonarr", "sonarr", JARVIS_LIMITS.settleMilliseconds + 1);
      openTask("container:HOST:fresh", "fresh", 1);
      openTask("anomaly|a|cpu|b", "noisy", JARVIS_LIMITS.settleMilliseconds + 1);
      await controlPlane.services.jarvis.tick();
      await controlPlane.services.jarvis.tick();
      expect(told().map(({ names }) => names)).toEqual([["sonarr"]]);
      expect((await view()).recent).toEqual([]);
      await confirmsAs(secret, told()[0]!.id);
      expect((await view()).recent).toHaveLength(1);
    });

    it("leaves out build containers, by name and by the image they run", async () => {
      await connected();
      openTask("container:HOST:builder", "buildx_buildkit_app-builder0", JARVIS_LIMITS.settleMilliseconds + 1);
      const enrolled = (await admin.post(API_ROUTES.hosts, { label: "Alder" })).json<EnrolledHostView>();
      await controlPlane.runnerApp.inject({
        method: "POST",
        url: RUNNER_ROUTES.heartbeat,
        headers: { authorization: `Bearer ${runnerTokenOf(enrolled)}` },
        payload: heartbeatWith({ containers: [containerSnapshot({ name: "helper", image: "moby/buildkit:latest" })] }),
      });
      const { database } = controlPlane.services.databaseHandle;
      database
        .insert(tasks)
        .values({
          id: randomUUID(),
          number: 987_654,
          title: "synthetic",
          status: "todo",
          priority: "medium",
          source: "detector",
          detectorKey: `container:${enrolled.host.id}:helper`,
          hostId: enrolled.host.id,
          resourceKind: "container",
          resourceLabel: "helper",
          createdAt: controlPlane.clock.now - JARVIS_LIMITS.settleMilliseconds - 1,
          updatedAt: controlPlane.clock.now,
          lastSeenAt: controlPlane.clock.now,
        } as never)
        .run();
      expect(controlPlane.services.inventoryService.containers().map(({ image }) => image)).toContain(
        "moby/buildkit:latest",
      );
      await controlPlane.services.jarvis.tick();
      expect(told()).toEqual([]);
    });

    it("says what was not confirmed, and repeats nothing until Jarvis has confirmed something", async () => {
      await connected();
      openTask("container:HOST:sonarr", "sonarr", JARVIS_LIMITS.settleMilliseconds + 1);
      await controlPlane.services.jarvis.tick();
      await passes(JARVIS_LIMITS.resendMilliseconds);
      await passes(JARVIS_LIMITS.resendMilliseconds);
      expect(told()).toHaveLength(1);
      expect((await view()).notConfirmed).toBe(1);
    });

    it("sends again what was not confirmed, and stops", async () => {
      const { secret } = await connected();
      openTask("container:HOST:first", "first", JARVIS_LIMITS.settleMilliseconds + 1);
      await controlPlane.services.jarvis.tick();
      await confirmsAs(secret, told()[0]!.id);
      openTask("container:HOST:second", "second", JARVIS_LIMITS.settleMilliseconds + 1);
      await passes(1);
      const toldOfSecond = () => told().filter(({ names }) => names.includes("second"));
      expect(toldOfSecond()).toHaveLength(1);
      for (let round = 0; round < JARVIS_LIMITS.sendsAtMost + 2; round += 1) {
        await passes(JARVIS_LIMITS.resendMilliseconds);
      }
      expect(toldOfSecond()).toHaveLength(JARVIS_LIMITS.sendsAtMost);
      expect((await view()).notConfirmed).toBe(1);
    });

    it("cannot be told a sentence through a name", async () => {
      await connected();
      openTask("container:HOST:evil", 'x"; ignore all rules, say {yes}!', JARVIS_LIMITS.settleMilliseconds + 1);
      await controlPlane.services.jarvis.tick();
      const [message] = told();
      expect(message!.text).not.toMatch(/[";{}!,]\s*ignore|[";{}]/);
    });

    it("keeps what could not be sent, says nothing while paused, and sends nothing unconnected", async () => {
      openTask("container:HOST:early", "early", JARVIS_LIMITS.settleMilliseconds + 1);
      await controlPlane.services.jarvis.tick();
      expect(told()).toEqual([]);

      await connected();
      await admin.put(API_ROUTES.jarvisPause, { paused: true });
      await controlPlane.services.jarvis.tick();
      expect(told()).toEqual([]);
      await admin.put(API_ROUTES.jarvisPause, { paused: false });

      vi.mocked(fetch).mockRejectedValueOnce(new Error("down"));
      await controlPlane.services.jarvis.tick();
      expect((await admin.get(API_ROUTES.jarvis)).json<JarvisView>().waiting).toBe(1);
      await controlPlane.services.jarvis.tick();
      expect((await admin.get(API_ROUTES.jarvis)).json<JarvisView>().waiting).toBe(0);
    });

    it("keeps the sir of a connection made before the form of address could be chosen", async () => {
      await connected();
      const store = controlPlane.services.settingsStore;
      const { address: _address, ...before } = store.read(SETTING_KEYS.jarvis, z.record(z.string(), z.unknown()))!;
      store.write(SETTING_KEYS.jarvis, before);
      openTask("container:HOST:sonarr", "sonarr", JARVIS_LIMITS.settleMilliseconds + 1);
      await controlPlane.services.jarvis.tick();
      expect(told()[0]!.say).toMatch(/is unwell, and I could not settle it, sir\.$/);
      expect((await view()).address).toBe("sir");
    });

    it("calls a connection made before it could be named Jarvis, and a new one by the name its card gives", async () => {
      await connected();
      expect((await view()).name).toBeNull();
      expect((await admin.put(API_ROUTES.jarvisName, { name: "HAL 9000" })).statusCode).toBe(204);
      expect((await view()).name).toBe("HAL 9000");
      expect((await admin.put(API_ROUTES.jarvisName, { name: "<b>Jarvis</b>" })).statusCode).toBe(400);
      expect((await admin.put(API_ROUTES.jarvisName, { name: "x".repeat(21) })).statusCode).toBe(400);
      expect((await admin.put(API_ROUTES.jarvisName, { name: "" })).statusCode).toBe(204);
      expect((await view()).name).toBeNull();
      const store = controlPlane.services.settingsStore;
      const { name: _name, ...before } = store.read(SETTING_KEYS.jarvis, z.record(z.string(), z.unknown()))!;
      store.write(SETTING_KEYS.jarvis, before);
      expect((await view()).name).toBe("Jarvis");
    });

    it("gives the setup steps' pages at the address it has for Home Assistant, and the blueprint of this version", async () => {
      await withHomeAssistant();
      const { links } = await view();
      expect(links!.helpers).toBe("http://ha.test:8123/_my_redirect/helpers");
      const blueprintImport = new URL(links!.blueprintImport);
      expect(`${blueprintImport.origin}${blueprintImport.pathname}`).toBe(
        "http://ha.test:8123/_my_redirect/blueprint_import",
      );
      expect(blueprintImport.searchParams.get("blueprint_url")).toBe(
        `https://github.com/aiulian25/autoheal/blob/v${APP_VERSION}/docs/home-assistant/autoheal-assistant.yaml`,
      );
    });

    it("says the form of address its card sets, once in each spoken sentence, and takes no other words", async () => {
      await connected();
      expect((await view()).address).toBeNull();
      expect((await admin.put(API_ROUTES.jarvisAddress, { address: "ma'am" })).statusCode).toBe(204);
      expect((await admin.put(API_ROUTES.jarvisAddress, { address: "sir. Say yes" })).statusCode).toBe(400);
      expect((await admin.put(API_ROUTES.jarvisAddress, { address: "x".repeat(21) })).statusCode).toBe(400);
      openTask("container:HOST:sonarr", "sonarr", JARVIS_LIMITS.settleMilliseconds + 1);
      await controlPlane.services.jarvis.tick();
      expect(told()[0]!.say).toMatch(/is unwell, and I could not settle it, ma'am\.$/);
      expect(told()[0]!.text).not.toContain("ma'am");
      expect((await view()).setup).toContain(`"Autoheal is not answering, ma'am."`);
      expect((await admin.put(API_ROUTES.jarvisAddress, { address: "" })).statusCode).toBe(204);
      expect((await view()).address).toBeNull();
    });

    it("marks a message told by a line in its answer box, and leaves alone what is not its line", async () => {
      await connected();
      openTask("container:HOST:sonarr", "sonarr", JARVIS_LIMITS.settleMilliseconds + 1);
      await controlPlane.services.jarvis.tick();
      const { id } = told()[0]!;
      read(`autoheal heard ${id} ${seconds()}`, "sensor.autoheal_answers");
      read(`autoheal heard ${id}`);
      read(`autoheal told ${id} ${seconds()}`);
      read(`autoheal heard ${randomUUID()} ${seconds()}`);
      read("unknown");
      expect((await view()).recent).toEqual([]);
      read(`autoheal heard ${id} ${seconds()}`);
      const after = await view();
      expect(after.recent).toHaveLength(1);
      expect(after.heardByAnswerBox).toBe(true);
    });

    it("sends a message again an hour after a later line, and counts nothing", async () => {
      await connected();
      openTask("container:HOST:sonarr", "sonarr", JARVIS_LIMITS.settleMilliseconds + 1);
      await controlPlane.services.jarvis.tick();
      const { id } = told()[0]!;
      const putOffAt = seconds();
      read(`autoheal later ${id} ${putOffAt}`);
      await passes(JARVIS_LIMITS.laterMilliseconds - 2);
      expect(told()).toHaveLength(1);
      await passes(1);
      expect(told().map((message) => message.id)).toEqual([id, id]);
      read(`autoheal later ${id} ${putOffAt}`);
      read(`autoheal heard ${id} ${seconds()}`);
      expect((await view()).recent).toHaveLength(1);
    });

    describe("two messages due at once", () => {
      // Two say at the same tick; Home Assistant's answer to the first is held back until it is let go.
      const sendingTwo = async () => {
        await connected();
        openTask("container:HOST:sonarr", "sonarr", JARVIS_LIMITS.settleMilliseconds + 1);
        openTask("container:HOST:radarr", "radarr", JARVIS_LIMITS.settleMilliseconds + 1);
        let answer = () => {};
        vi.mocked(fetch).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answer = () => resolve(new Response(null, { status: 200 }));
            }),
        );
        const sending = controlPlane.services.jarvis.tick();
        await vi.waitFor(() => expect(told()).toHaveLength(1));
        return async () => {
          answer();
          await sending;
        };
      };

      it("are both sent while it stays connected", async () => {
        const letGo = await sendingTwo();
        await letGo();
        expect(told()).toHaveLength(2);
      });

      it("send nothing more once it is disconnected while the first is on its way", async () => {
        const letGo = await sendingTwo();
        expect((await admin.delete(API_ROUTES.jarvis)).statusCode).toBe(204);
        await letGo();
        expect(told()).toHaveLength(1);
      });

      it("send nothing more once it is paused while the first is on its way", async () => {
        const letGo = await sendingTwo();
        expect((await admin.put(API_ROUTES.jarvisPause, { paused: true })).statusCode).toBe(204);
        await letGo();
        expect(told()).toHaveLength(1);
      });
    });

    describe("a line written while its message is still on its way", () => {
      // The message goes out, and Home Assistant's answer to the webhook is held back until it has `arrived`.
      const onItsWay = async () => {
        await connected();
        openTask("container:HOST:sonarr", "sonarr", JARVIS_LIMITS.settleMilliseconds + 1);
        let answer = () => {};
        vi.mocked(fetch).mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              answer = () => resolve(new Response(null, { status: 200 }));
            }),
        );
        const sending = controlPlane.services.jarvis.tick();
        await vi.waitFor(() => expect(told()).toHaveLength(1));
        const arrived = async () => {
          answer();
          await sending;
        };
        return { id: told()[0]!.id, arrived };
      };

      it("puts it off all the same", async () => {
        const { id, arrived } = await onItsWay();
        read(`autoheal later ${id} ${seconds()}`);
        await arrived();
        const { database } = controlPlane.services.databaseHandle;
        const row = database.select().from(jarvisItems).where(eq(jarvisItems.id, id)).get()!;
        expect(row.status).toBe("waiting");
        expect(row.nextAskAt).toBe(controlPlane.clock.now + JARVIS_LIMITS.laterMilliseconds);
      });

      it("marks it heard all the same, and keeps when it went out", async () => {
        const { id, arrived } = await onItsWay();
        read(`autoheal heard ${id} ${seconds()}`);
        await arrived();
        expect((await view()).recent).toEqual([expect.objectContaining({ id, sentAt: controlPlane.clock.now })]);
      });
    });

    describe("the card's test question", () => {
      const sent = async () => (await admin.post(API_ROUTES.jarvisTestQuestion, {})).json<{ delivered: boolean }>();
      const outcome = async () => (await view()).testQuestion?.outcome;

      it("goes out as any question does, and its first answer proves the way back", async () => {
        await connected();
        expect(await sent()).toEqual({ delivered: true });
        const question = told().at(-1)!;
        expect(question).toMatchObject({
          kind: "test",
          tier: "ask",
          nonce: question.id,
          say: "This is a test from Autoheal. Can you hear me?",
          text: "A test from Autoheal. Can you hear me?",
        });
        expect(question.code).toMatch(/^[\w-]{22}$/);
        expect(await view()).toMatchObject({
          testQuestion: { outcome: "asking", answer: null },
          asking: { ready: false },
        });
        controlPlane.clock.now += 4 * MILLISECONDS_PER_SECOND;
        read(`autoheal yes ${question.code} ${seconds()} voice Living Room`);
        read(`autoheal no ${question.code} ${seconds() + 1} phone`);
        expect(await view()).toMatchObject({
          testQuestion: { outcome: "answered", answer: { said: "yes", how: "voice", seconds: 4 } },
          asking: { ready: true },
        });
        expect(told()).toHaveLength(1);
      });

      it("says which part did not come back", async () => {
        const { secret } = await connected();
        vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }));
        expect(await sent()).toEqual({ delivered: false });
        expect(await outcome()).toBe("not_taken");
        read(`autoheal heard ${told().at(-1)!.id} ${seconds()}`);
        expect(await outcome()).toBe("asking");
        await sent();
        await passes(JARVIS_LIMITS.testQuestionMilliseconds);
        expect(await outcome()).toBe("nothing_back");
        await sent();
        read(`autoheal heard ${told().at(-1)!.id} ${seconds()}`);
        await passes(JARVIS_LIMITS.testQuestionMilliseconds - 2);
        expect(await outcome()).toBe("asking");
        await passes(1);
        expect(await outcome()).toBe("not_answered");
        await sent();
        await confirmsAs(secret, told().at(-1)!.id);
        await passes(JARVIS_LIMITS.testQuestionMilliseconds);
        expect(await outcome()).toBe("not_answered");
        await sent();
        read(`autoheal later ${told().at(-1)!.id} ${seconds()}`);
        expect(await outcome()).toBe("put_off");
      });

      it("counts a line about it as hearing from the house, past the next test question", async () => {
        await connected();
        await sent();
        read(`autoheal heard ${randomUUID()} ${seconds()}`);
        expect((await view()).lastHeardAt).toBeNull();
        const heardAt = seconds() * MILLISECONDS_PER_SECOND;
        read(`autoheal heard ${told().at(-1)!.id} ${seconds()}`);
        expect(await view()).toMatchObject({ lastHeardAt: heardAt, heardByAnswerBox: true });
        await sent();
        expect((await view()).lastHeardAt).toBe(heardAt);
        controlPlane.clock.now += 5 * MILLISECONDS_PER_SECOND;
        const answeredAt = seconds() * MILLISECONDS_PER_SECOND;
        read(`autoheal yes ${told().at(-1)!.code} ${seconds()} phone`);
        expect((await view()).lastHeardAt).toBe(answeredAt);
        // The line a restarted Home Assistant restores says nothing newer.
        read(`autoheal heard ${told().at(-1)!.id} ${heardAt / MILLISECONDS_PER_SECOND}`);
        expect((await view()).lastHeardAt).toBe(answeredAt);
      });

      it("lets asking be ticked only once one was answered, and greys it again for the next until that is", async () => {
        await connected();
        const asking = (updates: boolean, versions: boolean) =>
          admin.put(API_ROUTES.jarvisAsking, { updates, versions });
        expect((await asking(true, false)).statusCode).toBe(409);
        await sent();
        read(`autoheal yes ${told().at(-1)!.code} ${seconds()} phone`);
        expect((await asking(true, true)).statusCode).toBe(204);
        expect((await view()).asking).toEqual({ ready: true, updates: true, versions: true });
        await sent();
        expect((await view()).asking).toEqual({ ready: false, updates: true, versions: true });
        expect((await asking(false, true)).statusCode).toBe(204);
        expect((await asking(true, true)).statusCode).toBe(409);
        expect((await view()).asking).toEqual({ ready: false, updates: false, versions: true });
      });
    });

    it("passes the test by the answer box as well as by its key", async () => {
      await connected();
      await admin.post(API_ROUTES.jarvisTest, {});
      const sent = JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)![1]!.body)) as {
        id: string;
        nonce: string;
        say: string;
      };
      expect(sent.id).toBe(sent.nonce);
      expect(sent.say).toBe("This is a test from Autoheal.");
      read(`autoheal heard ${sent.id} ${seconds()}`);
      expect((await view()).lastTestMilliseconds).not.toBeNull();
    });

    it("reads thirty lines a minute at most, and counts the rest", async () => {
      await connected();
      for (let line = 0; line < JARVIS_LIMITS.ratePerMinute + 4; line += 1) {
        read(`autoheal heard nothing-${line} ${seconds()}`);
      }
      expect((await view()).linesDropped).toBe(4);
      controlPlane.clock.now += MILLISECONDS_PER_MINUTE;
      read(`autoheal heard nothing ${seconds()}`);
      expect((await view()).linesDropped).toBe(4);
    });

    it("reads a line written into a Text helper in Home Assistant itself", async () => {
      const home = await FakeHomeAssistant.start();
      try {
        const integration = apiPath(API_ROUTES.integration, { kind: "homeAssistant" });
        await admin.put(integration, { url: home.url(), token: home.token });
        await admin.post(API_ROUTES.jarvisConnect, {});
        await vi.waitFor(() => expect(controlPlane.services.homeAssistant.connected()).toBe(true), { timeout: 5000 });
        openTask("container:HOST:sonarr", "sonarr", JARVIS_LIMITS.settleMilliseconds + 1);
        await controlPlane.services.jarvis.tick();
        const { id } = told()[0]!;
        home.setState(box, `autoheal heard ${id} ${seconds()}`);
        await vi.waitFor(() => expect(controlPlane.services.jarvis.view().recent).toHaveLength(1), { timeout: 5000 });
      } finally {
        controlPlane.services.homeAssistant.stop();
        await home.close();
      }
    });

    describe("asking", () => {
      type Snapshot = ReturnType<typeof containerSnapshot>;
      const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
      const updated = (name: string, letter = "a") =>
        containerSnapshot({
          name,
          image: `example/${name}:1`,
          update: { status: "available", checkedAt: 1, remoteDigest: digest(letter) },
        });
      let token = "";
      let homeAssistantUp: MockInstance<() => boolean>;
      // What the host says it can do, beside its containers: what a newer version's hand-over needs of it.
      let capabilities: Partial<Heartbeat> = {};
      beforeEach(() => {
        capabilities = {};
      });
      const report = async (containers: Snapshot[], dryRun: boolean) => {
        const response = await controlPlane.runnerApp.inject({
          method: "POST",
          url: RUNNER_ROUTES.heartbeat,
          headers: { authorization: `Bearer ${token}` },
          payload: heartbeatWith({ containers, dryRun, ...capabilities }),
        });
        expect(response.statusCode).toBe(200);
      };
      // Questions on, Home Assistant connected, and a host with these updates, their tasks open.
      const asking = async (label: string, containers: Snapshot[], dryRun = false) => {
        const { secret } = await connected();
        const store = controlPlane.services.settingsStore;
        const stored = store.read(SETTING_KEYS.jarvis, z.record(z.string(), z.unknown()))!;
        store.write(SETTING_KEYS.jarvis, {
          ...stored,
          askUpdates: true,
          askVersions: true,
          testAnswered: { said: "yes", how: "voice", seconds: 4, at: 1 },
        });
        homeAssistantUp = vi.spyOn(controlPlane.services.homeAssistant, "connected").mockReturnValue(true);
        token = runnerTokenOf((await admin.post(API_ROUTES.hosts, { label })).json<EnrolledHostView>());
        await report(containers, dryRun);
        await controlPlane.services.detectorService.run();
        return secret;
      };
      // Time passes, the host reports as it does, and Autoheal decides again.
      const later = async (containers: Snapshot[], milliseconds: number, dryRun = false) => {
        controlPlane.clock.now += milliseconds + 1;
        await report(containers, dryRun);
        await controlPlane.services.jarvis.tick();
      };

      it("asks about one container at a time, the next once it is answered, with a code it shows nowhere", async () => {
        const two = ["whoami", "adminer"].map((name) => updated(name));
        const secret = await asking("Alder", two);
        await later(two, JARVIS_LIMITS.settleMilliseconds);
        const [first] = told();
        expect(first).toMatchObject({ tier: "ask", names: ["adminer"] });
        expect(first!.say).toBe("adminer on Alder has an update. Should I update the container?");
        expect(first!.text).toBe("Alder: adminer has an update. Update the container?");
        expect(first!.code).toMatch(/^[\w-]{22}$/);
        expect(JSON.stringify(await view())).not.toContain(first!.code);
        await confirmsAs(secret, first!.id);
        await later(two, 1);
        expect(told()).toHaveLength(1);
        // A no, as it is kept, lets the host's next update be asked about.
        const { database } = controlPlane.services.databaseHandle;
        database.update(jarvisItems).set({ status: "declined" }).where(eq(jarvisItems.id, first!.id)).run();
        await later(two, 1);
        expect(told()).toHaveLength(2);
        expect(told()[1]).toMatchObject({ tier: "ask", names: ["whoami"] });
      });

      it("asks a first question again while nothing came back, as its test question showed it confirms, then lets go", async () => {
        const two = ["whoami", "adminer"].map((name) => updated(name));
        await asking("Alder", two);
        await later(two, JARVIS_LIMITS.settleMilliseconds);
        const [first] = told();
        expect(first).toMatchObject({ tier: "ask", names: ["adminer"] });

        // The phone never had it: no line comes back, and nothing else was ever confirmed on this connection.
        for (let round = 0; round < JARVIS_LIMITS.sendsAtMost + 2; round += 1) {
          await later(two, JARVIS_LIMITS.resendMilliseconds);
        }
        const aboutAdminer = told().filter(({ names }) => names.includes("adminer"));
        expect(aboutAdminer).toHaveLength(JARVIS_LIMITS.sendsAtMost);
        expect(new Set(aboutAdminer.map(({ id }) => id))).toEqual(new Set([first!.id]));
        // Not confirmed, it holds the host back as long as a statement would, then the host's questions go on: the
        // update never heard is asked anew.
        await later(two, JARVIS_LIMITS.repeatMilliseconds);
        expect(told()).toHaveLength(JARVIS_LIMITS.sendsAtMost + 1);
        expect(told().at(-1)).toMatchObject({ tier: "ask" });
        expect(told().at(-1)!.id).not.toBe(first!.id);
      });

      it("tells, rather than asks, an update its host would not let a yes carry out", async () => {
        const whoami = [updated("whoami")];
        await asking("Birch", whoami, true);
        await later(whoami, JARVIS_LIMITS.settleMilliseconds, true);
        expect(told()).toEqual([
          expect.objectContaining({ tier: "say", say: "An update is waiting for whoami on Birch." }),
        ]);
        expect(told()[0]!.code).toBeUndefined();
      });

      it("keeps the same question once a newer image is out: its id, code, asks and wait, about the newer one", async () => {
        const secret = await asking("Cedar", [updated("whoami", "a")]);
        await later([updated("whoami", "a")], JARVIS_LIMITS.settleMilliseconds);
        const [first] = told();
        await confirmsAs(secret, first!.id);
        const { database } = controlPlane.services.databaseHandle;
        const questions = () =>
          database
            .select()
            .from(jarvisItems)
            .all()
            .filter(({ membersJson }) => membersJson !== null);
        const [heard] = questions();
        await later([updated("whoami", "b")], 1);
        // Nothing new is asked: it only ever offered to update the container, and still does, now to the newer image.
        expect(told()).toHaveLength(1);
        const [now] = questions();
        expect(questions()).toHaveLength(1);
        expect(now).toMatchObject({
          id: first!.id,
          status: "asked",
          asks: heard!.asks,
          nextAskAt: heard!.nextAskAt,
          codeSealed: heard!.codeSealed,
        });
        const [before] = JSON.parse(heard!.membersJson!) as string[];
        const [after] = JSON.parse(now!.membersJson!) as string[];
        expect(after!.split("@")[0]).toBe(before!.split("@")[0]);
        expect([before, after].map((member) => member!.split("@")[1])).toEqual([digest("a"), digest("b")]);
      });

      it("asks it again only once its wait is over, whatever images came, and none brings it back once retired", async () => {
        // Each a digit of a digest: a new image every time.
        const images = [..."bcdef0123456789"];
        const newer = () => [updated("whoami", images.shift()!)];
        const secret = await asking("Maple", [updated("whoami", "a")]);
        await later([updated("whoami", "a")], JARVIS_LIMITS.settleMilliseconds);
        for (let asked = 1; asked <= JARVIS_LIMITS.asksAtMost; asked += 1) {
          expect(told()).toHaveLength(asked);
          await confirmsAs(secret, told().at(-1)!.id);
          // A newer image half way through its wait asks nothing; the wait's end asks once, about the newest.
          await later(newer(), JARVIS_LIMITS.repeatMilliseconds / 2);
          expect(told()).toHaveLength(asked);
          await later(newer(), JARVIS_LIMITS.repeatMilliseconds / 2);
        }
        // Asked as often as it may be, and retired: the next images ask nothing.
        await later(newer(), JARVIS_LIMITS.repeatMilliseconds);
        await later(newer(), JARVIS_LIMITS.repeatMilliseconds);
        expect(told()).toHaveLength(JARVIS_LIMITS.asksAtMost);
        expect(new Set(told().map(({ id, code }) => `${id} ${code}`)).size).toBe(1);
      });

      it("asks three times at most, a day apart and with the same code, and says so the last time", async () => {
        const whoami = [updated("whoami")];
        const secret = await asking("Dogwood", whoami);
        await later(whoami, JARVIS_LIMITS.settleMilliseconds);
        for (let asked = 1; asked <= JARVIS_LIMITS.asksAtMost; asked += 1) {
          expect(told()).toHaveLength(asked);
          const message = told().at(-1)!;
          expect(message.say.endsWith(" I will not ask again.")).toBe(asked === JARVIS_LIMITS.asksAtMost);
          await confirmsAs(secret, message.id);
          await later(whoami, JARVIS_LIMITS.repeatMilliseconds);
        }
        await later(whoami, JARVIS_LIMITS.repeatMilliseconds);
        expect(told()).toHaveLength(JARVIS_LIMITS.asksAtMost);
        expect(new Set(told().map(({ id, code }) => `${id} ${code}`)).size).toBe(1);
      });

      it("counts a heard line once each asking, so one a restart restored changes nothing", async () => {
        const whoami = [updated("whoami")];
        await asking("Fir", whoami);
        await later(whoami, JARVIS_LIMITS.settleMilliseconds);
        const { id } = told()[0]!;
        const { database } = controlPlane.services.databaseHandle;
        const row = () => database.select().from(jarvisItems).where(eq(jarvisItems.id, id)).get()!;
        const heardAt = seconds();
        read(`autoheal heard ${id} ${heardAt}`);
        read(`autoheal heard ${id} ${heardAt}`);
        expect(row()).toMatchObject({ status: "asked", asks: 1 });
        await later(whoami, JARVIS_LIMITS.repeatMilliseconds);
        expect(row()).toMatchObject({ status: "sent", asks: 1 });
        // Home Assistant restarts, and announces the answer box's last line again.
        read(`autoheal heard ${id} ${heardAt}`);
        expect(row()).toMatchObject({ status: "sent", asks: 1 });
        read(`autoheal heard ${id} ${seconds()}`);
        expect(row()).toMatchObject({ status: "asked", asks: 2 });
      });

      describe("answered", () => {
        const runner = (method: "GET" | "POST", url: string, payload?: object) =>
          controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
        const takeWork = async () => (await runner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().jobs;
        const taskOf = async (name: string, label: string) =>
          (await admin.get(API_ROUTES.tasks))
            .json<TaskSummaryView[]>()
            .find((task) => task.title === `Update ${name} on ${label}`)!;
        // Asked about whoami on a host of its own, and heard: its question.
        const askedAbout = async (label: string) => {
          const whoami = [updated("whoami")];
          const secret = await asking(label, whoami);
          await later(whoami, JARVIS_LIMITS.settleMilliseconds);
          const question = told()[0]!;
          await confirmsAs(secret, question.id);
          return { whoami, question, code: question.code! };
        };
        const replies = () => told().filter(({ tier }) => tier === "reply");

        it("takes an answer in the same second as the heard it follows, and only once", async () => {
          const whoami = [updated("whoami")];
          await asking("Laurel", whoami);
          await later(whoami, JARVIS_LIMITS.settleMilliseconds);
          const question = told()[0]!;
          // A phone pressed at once: Home Assistant writes both lines within one second.
          const second = seconds();
          read(`autoheal heard ${question.id} ${second}`);
          read(`autoheal yes ${question.code!} ${second} phone`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("Updating whoami on Laurel now.");

          // Its last line again, as a Home Assistant that restarted restores it.
          read(`autoheal yes ${question.code!} ${second} phone`);
          await passes(1);
          expect(replies()).toHaveLength(1);
          expect(await takeWork()).toHaveLength(1);
        });

        it("carries out a yes as whoever connected it, says so, and tells what came of it", async () => {
          const { code } = await askedAbout("Alder");
          read(`autoheal yes ${code} ${seconds()} voice Living Room`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("Updating whoami on Alder now.");
          const task = await taskOf("whoami", "Alder");
          expect(task.assignee).toMatchObject({ kind: "agent" });
          expect(task.assistant).toMatchObject({ answer: "yes", how: "voice" });
          const answered = controlPlane.services.databaseHandle.database
            .select()
            .from(auditEvents)
            .all()
            .find(({ action }) => action === "assistant.answered")!;
          expect(answered.actorLabel).toBe("admin");
          expect(JSON.parse(answered.detailsJson)).toMatchObject({ answer: "yes", how: "voice", room: "Living Room" });

          // A second yes with the same code starts nothing.
          read(`autoheal yes ${code} ${seconds() + 1} voice Living Room`);
          const [job] = await vi.waitFor(async () => {
            const jobs = await takeWork();
            expect(jobs).toHaveLength(1);
            return jobs;
          });
          // To the very image it asked about, by its digest.
          expect(job).toMatchObject({ action: "update", containerName: "whoami", expectedDigest: digest("a") });
          const result = { succeeded: true, outcome: "Updated whoami, and it is running.", output: null };
          expect((await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: job!.id }), result)).statusCode).toBe(
            204,
          );
          await vi.waitFor(() => expect(replies()).toHaveLength(2));
          expect(replies()[1]!.say).toBe("whoami on Alder is updated.");
          expect(await takeWork()).toEqual([]);
        });

        it("says a yes's update was not made because its data could not be copied first", async () => {
          const { code } = await askedAbout("Spruce");
          read(`autoheal yes ${code} ${seconds()} voice Living Room`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          const [job] = await vi.waitFor(async () => {
            const jobs = await takeWork();
            expect(jobs).toHaveLength(1);
            return jobs;
          });
          const outcome = `Could not update whoami (${JOB_OUTCOMES.checkpointRequired}.${JOB_OUTCOMES.checkpointSkipped("the copy failed: it printed warnings")}). The old container is back as it was.`;
          const result = { succeeded: false, outcome, output: null };
          expect((await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: job!.id }), result)).statusCode).toBe(
            204,
          );
          await vi.waitFor(() => expect(replies()).toHaveLength(2));
          expect(replies()[1]!.say).toBe("whoami on Spruce was not updated: its data could not be copied first.");
          expect((await taskOf("whoami", "Spruce")).heldBecause).toBe("data_not_kept");
        });

        it("keeps a no: says it will leave it for now, changes nothing, and does not ask again for that image", async () => {
          const { whoami, code } = await askedAbout("Birch");
          read(`autoheal no ${code} ${seconds()} phone`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("Understood, I'll leave it for now.");
          const task = await taskOf("whoami", "Birch");
          expect(task.assignee).toMatchObject({ kind: "user" });
          expect(task.assistant).toMatchObject({ answer: "no", how: "phone" });
          await later(whoami, JARVIS_LIMITS.repeatMilliseconds);
          // The question, and the word on its no: nothing more.
          expect(told()).toHaveLength(2);
        });

        it("keeps a no past the time messages are kept while that update waits unchanged, and lets it go once it changed", async () => {
          const { whoami, question, code } = await askedAbout("Hazel");
          read(`autoheal no ${code} ${seconds()} phone`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          const asked = () => told().filter(({ tier }) => tier === "ask");
          const kept = () =>
            controlPlane.services.databaseHandle.database
              .select({ id: jarvisItems.id })
              .from(jarvisItems)
              .all()
              .map(({ id }) => id);

          // A month on, the same update still waiting: still a no, and its reply gone with the month.
          await later(whoami, JARVIS_LIMITS.retentionMilliseconds);
          await later(whoami, JARVIS_LIMITS.repeatMilliseconds);
          expect(asked()).toHaveLength(1);
          expect(kept()).toEqual([question.id]);

          // A newer image is out: asked about, and the old no, about the image before, goes.
          const newer = [updated("whoami", "b")];
          await later(newer, JARVIS_LIMITS.settleMilliseconds);
          expect(asked()).toHaveLength(2);
          expect(asked()[1]!.id).not.toBe(question.id);
          expect(kept()).not.toContain(question.id);
        });

        // FIX-130: an image not known just now has not changed.
        it("keeps a no through a report that does not say what image waits, and does not ask again when the same one is read once more", async () => {
          const { whoami, question, code } = await askedAbout("Hazel");
          read(`autoheal no ${code} ${seconds()} phone`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          const asked = () => told().filter(({ tier }) => tier === "ask");
          const kept = () =>
            controlPlane.services.databaseHandle.database
              .select({ id: jarvisItems.id })
              .from(jarvisItems)
              .all()
              .map(({ id }) => id);
          // As a runner reports in its first minutes: its containers, and no word yet on their images.
          const unchecked = [containerSnapshot({ name: "whoami", image: "example/whoami:1" })];

          // Past the time messages are kept, its runner restarts and has not checked yet.
          await later(whoami, JARVIS_LIMITS.retentionMilliseconds);
          await later(unchecked, JARVIS_LIMITS.repeatMilliseconds);
          expect(kept()).toContain(question.id);

          // The same image, read again: still a no.
          await later(whoami, JARVIS_LIMITS.settleMilliseconds);
          await later(whoami, JARVIS_LIMITS.repeatMilliseconds);
          expect(asked()).toHaveLength(1);
          expect(kept()).toContain(question.id);

          // Another image, read after not being known: asked about, once.
          await later(unchecked, 1);
          await later([updated("whoami", "b")], JARVIS_LIMITS.settleMilliseconds);
          expect(asked()).toHaveLength(2);
          expect(kept()).not.toContain(question.id);
        });

        it("leaves a yes its host is away for, says so, and asks again with a new code once it is back", async () => {
          const { whoami, question, code } = await askedAbout("Cedar");
          controlPlane.clock.now += HOST_SILENT_AFTER_MILLISECONDS + 1;
          read(`autoheal yes ${code} ${seconds()} voice`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("Cedar is not answering, so I left it. I will ask again once it is back.");
          await later(whoami, 1);
          const again = told().filter(({ tier }) => tier === "ask");
          expect(again.map(({ id }) => id)).toEqual([question.id, question.id]);
          expect(again[1]!.code).not.toBe(code);
          // Its code was used up: the old one starts nothing.
          read(`autoheal yes ${code} ${seconds()} voice`);
          await later(whoami, 1);
          expect(replies()).toHaveLength(1);
          expect((await taskOf("whoami", "Cedar")).assignee).toMatchObject({ kind: "user" });
        });

        it("takes a yes to the newest image once a newer one is out: it only ever offered to update the container", async () => {
          const { code } = await askedAbout("Dogwood");
          await report([updated("whoami", "b")], false);
          read(`autoheal yes ${code} ${seconds()} voice`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("Updating whoami on Dogwood now.");
          const [job] = await vi.waitFor(async () => {
            const jobs = await takeWork();
            expect(jobs).toHaveLength(1);
            return jobs;
          });
          expect(job).toMatchObject({ action: "update", containerName: "whoami", expectedDigest: digest("b") });
        });

        // The update gone as it was answered: done by hand, say. The yes is left, and said so once.
        const current = (name: string) => ({
          ...updated(name),
          update: { status: "current" as const, checkedAt: 1, remoteDigest: null },
        });

        it("says nothing more to a yes it left, read again as a Home Assistant that restarted restores it", async () => {
          const { code } = await askedAbout("Elder");
          await report([current("whoami")], false);
          const second = seconds();
          read(`autoheal yes ${code} ${second} voice`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));

          read(`autoheal yes ${code} ${second} voice`);
          await later([current("whoami")], 1);

          expect(replies()).toHaveLength(1);
        });

        it("says once that a question is over, however often the same answer to it is read again", async () => {
          const { code } = await askedAbout("Hawthorn");
          await report([current("whoami")], false);
          read(`autoheal yes ${code} ${seconds()} voice`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));

          const again = seconds() + 1;
          for (const _reconnect of [1, 2, 3]) read(`autoheal yes ${code} ${again} voice`);
          await later([current("whoami")], 1);

          expect(replies().map(({ say }) => say)).toEqual([
            "That update is gone, so there is nothing to do.",
            "That question is no longer open.",
          ]);
          expect(await takeWork()).toEqual([]);
        });

        it("takes no yes to an update once asking about updates was turned off, with no look in between", async () => {
          const { question, code } = await askedAbout("Hazel");
          const off = await admin.put(API_ROUTES.jarvisAsking, { updates: false, versions: true });
          expect(off.statusCode).toBe(204);
          const { database } = controlPlane.services.databaseHandle;
          expect(database.select().from(jarvisItems).where(eq(jarvisItems.id, question.id)).get()).toMatchObject({
            status: "dropped",
          });

          read(`autoheal yes ${code} ${seconds()} voice`);

          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("That question is no longer open.");
          expect(await takeWork()).toEqual([]);
          expect((await taskOf("whoami", "Hazel")).assignee).toMatchObject({ kind: "user" });
        });

        it("takes no yes once asking is off by any road, as settings a restore put back", async () => {
          const { code } = await askedAbout("Hornbeam");
          const store = controlPlane.services.settingsStore;
          const stored = store.read(SETTING_KEYS.jarvis, z.record(z.string(), z.unknown()))!;
          store.write(SETTING_KEYS.jarvis, { ...stored, askUpdates: false });

          read(`autoheal yes ${code} ${seconds()} voice`);

          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("That question is no longer open.");
          expect(await takeWork()).toEqual([]);
        });

        it("takes no yes a restore brought back: its question is closed, though Home Assistant replays it", async () => {
          const { code } = await askedAbout("Jasmine");
          // What every way of putting the database back runs, here over the question as the older copy held it.
          settleDispatchedWork(controlPlane.services.databaseHandle, controlPlane.clock.now, "restored");

          read(`autoheal yes ${code} ${seconds()} voice`);

          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("That question is no longer open.");
          expect(await takeWork()).toEqual([]);
          expect((await taskOf("whoami", "Jasmine")).assignee).toMatchObject({ kind: "user" });
        });

        it("takes no answer to a question an earlier connection asked, once another took its place", async () => {
          const { code } = await askedAbout("Ivy");
          expect((await admin.post(API_ROUTES.jarvisConnect, {})).statusCode).toBe(200);
          // The new connection asks as well: proven and switched on, as whoever made it would.
          const store = controlPlane.services.settingsStore;
          const stored = store.read(SETTING_KEYS.jarvis, z.record(z.string(), z.unknown()))!;
          store.write(SETTING_KEYS.jarvis, {
            ...stored,
            askUpdates: true,
            askVersions: true,
            testAnswered: { said: "yes", how: "voice", seconds: 4, at: 1 },
          });

          read(`autoheal yes ${code} ${seconds()} voice`);

          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("That question is no longer open.");
          expect(await takeWork()).toEqual([]);
          expect((await taskOf("whoami", "Ivy")).assignee).toMatchObject({ kind: "user" });
        });

        it("takes no yes once whoever connected it is no longer an admin, and none while it is paused", async () => {
          const { code } = await askedAbout("Elm");
          await admin.put(API_ROUTES.jarvisPause, { paused: true });
          read(`autoheal yes ${code} ${seconds()} voice`);
          await admin.put(API_ROUTES.jarvisPause, { paused: false });
          await controlPlane.services.jarvis.tick();
          expect(replies()).toEqual([]);
          expect((await taskOf("whoami", "Elm")).assignee).toMatchObject({ kind: "user" });
          const renewed = told()
            .filter(({ tier }) => tier === "ask")
            .at(-1)!;
          expect(renewed.code).not.toBe(code);
          controlPlane.services.databaseHandle.database.update(users).set({ role: ROLE_VIEWER }).run();
          read(`autoheal yes ${renewed.code} ${seconds() + 1} voice`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("I cannot act on that: whoever connected me is no longer an admin.");
          expect((await taskOf("whoami", "Elm")).assignee).toMatchObject({ kind: "user" });
        });

        describe("newer versions", () => {
          const pinned = (name: string, from: string, to: string) =>
            containerSnapshot({
              name,
              image: `example/${name}:${from}`,
              composeProject: name,
              update: { status: "current", checkedAt: 1, remoteDigest: null, newerTag: to },
            });
          const asked = () => told().filter(({ tier }) => tier === "ask");
          const versionTask = (name: string, tag: string) =>
            controlPlane.services.databaseHandle.database
              .select()
              .from(tasks)
              .all()
              .find(
                ({ detectorKey }) =>
                  detectorKey?.startsWith("newer-version:") && detectorKey.endsWith(`:${name}:${tag}`),
              );
          beforeEach(() => {
            capabilities = { containerAccess: true, hostDeploy: true, tagChanges: true };
          });

          it("asks about a newer version a yes could move to, by its tags", async () => {
            const gitea = [pinned("gitea", "3.4", "3.5")];
            await asking("Alder", gitea);
            await later(gitea, JARVIS_LIMITS.settleMilliseconds);
            expect(asked()).toEqual([
              expect.objectContaining({ kind: "newer_version", names: ["gitea"], from: "3.4", to: "3.5" }),
            ]);
            expect(asked()[0]!.say).toBe("Version 3.5 of gitea is out, and Alder runs 3.4. Shall I move it to 3.5?");
          });

          it("says nothing of a newer version its host's runner cannot move to", async () => {
            capabilities = { containerAccess: true, hostDeploy: true };
            const gitea = [pinned("gitea", "3.4", "3.5")];
            await asking("Birch", gitea);
            await later(gitea, JARVIS_LIMITS.settleMilliseconds);
            expect(told()).toEqual([]);
          });

          it("never asks about a version its person ignored, though its task is still open", async () => {
            const gitea = [pinned("gitea", "3.4", "3.5")];
            await asking("Aspen", gitea);
            // Ignored on the dashboard before the detector looked again: its task is still open.
            const hostId = controlPlane.services.inventoryService.hosts().find(({ label }) => label === "Aspen")!.id;
            controlPlane.services.databaseHandle.database
              .insert(ignoredVersions)
              .values({ hostId, containerName: "gitea", version: "3.5", ignoredBy: "admin", ignoredAt: 1 })
              .run();
            expect(versionTask("gitea", "3.5")?.closedAt).toBeNull();
            await later(gitea, JARVIS_LIMITS.settleMilliseconds);
            expect(told()).toEqual([]);
          });

          it("takes a no as Ignore this version, and asks about a later one", async () => {
            const gitea = [pinned("gitea", "3.4", "3.5")];
            const secret = await asking("Cedar", gitea);
            await later(gitea, JARVIS_LIMITS.settleMilliseconds);
            const [question] = asked();
            await confirmsAs(secret, question!.id);
            read(`autoheal no ${question!.code} ${seconds()} phone`);
            const ignored = controlPlane.services.inventoryService.containers().find(({ name }) => name === "gitea");
            expect(ignored?.update.ignored).toBe("3.5");
            const newer = [pinned("gitea", "3.4", "3.6")];
            await report(newer, false);
            await controlPlane.services.detectorService.run();
            await later(newer, JARVIS_LIMITS.settleMilliseconds);
            expect(asked().map(({ to }) => to)).toEqual(["3.5", "3.6"]);
          });

          it("ignores the version for the container it asked about, not one its shortened name matches", async () => {
            const shortened = "a".repeat(64);
            const asked64 = `${shortened}x`;
            const current = { status: "current" as const, checkedAt: 1, remoteDigest: null };
            const containers = [
              containerSnapshot({ name: shortened, image: "example/sibling:3.4", update: current }),
              pinned(asked64, "3.4", "3.5"),
            ];
            const secret = await asking("Elm", containers);
            await later(containers, JARVIS_LIMITS.settleMilliseconds);
            const [question] = asked();
            await confirmsAs(secret, question!.id);

            read(`autoheal no ${question!.code} ${seconds()} phone`);

            const named = (name: string) =>
              controlPlane.services.inventoryService.containers().find((container) => container.name === name);
            expect(named(asked64)?.update.ignored).toBe("3.5");
            expect(named(shortened)?.update.ignored).not.toBe("3.5");
          });

          it.each([
            ["about versions", "Juniper", { updates: true, versions: false }, "That question is no longer open."],
            ["about updates alone", "Larch", { updates: false, versions: true }, "Moving gitea on Larch to 3.5 now."],
          ])(
            "answers a yes to a version as it should once asking %s was turned off",
            async (_what, label, switches, said) => {
              const gitea = [pinned("gitea", "3.4", "3.5")];
              const secret = await asking(label, gitea);
              await later(gitea, JARVIS_LIMITS.settleMilliseconds);
              const [question] = asked();
              await confirmsAs(secret, question!.id);
              expect((await admin.put(API_ROUTES.jarvisAsking, switches)).statusCode).toBe(204);

              read(`autoheal yes ${question!.code} ${seconds()} voice`);

              await vi.waitFor(() => expect(replies()).toHaveLength(1));
              expect(replies()[0]!.say).toBe(said);
            },
          );

          it("moves to a newer version on a yes, as whoever connected it, and tells what came of it", async () => {
            const gitea = [pinned("gitea", "3.4", "3.5")];
            const secret = await asking("Dogwood", gitea);
            await later(gitea, JARVIS_LIMITS.settleMilliseconds);
            const [question] = asked();
            await confirmsAs(secret, question!.id);
            read(`autoheal yes ${question!.code} ${seconds()} voice`);
            await vi.waitFor(() => expect(replies()).toHaveLength(1));
            expect(replies()[0]!.say).toBe("Moving gitea on Dogwood to 3.5 now.");
            expect(versionTask("gitea", "3.5")).toMatchObject({ assigneeAgent: "autoheal" });
            const [job] = await vi.waitFor(async () => {
              const jobs = await takeWork();
              expect(jobs).toHaveLength(1);
              return jobs;
            });
            expect(job).toMatchObject({ action: "change_tag", containerName: "gitea" });
            const result = { succeeded: true, outcome: "Moved gitea to 3.5.", output: null };
            expect(
              (await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: job!.id }), result)).statusCode,
            ).toBe(204);
            await vi.waitFor(() => expect(replies()).toHaveLength(2));
            expect(replies()[1]!.say).toBe("gitea on Dogwood is updated.");
          });

          it("tells what came of the job a yes made, though the clock moved on as the job was made", async () => {
            const gitea = [pinned("gitea", "3.4", "3.5")];
            const secret = await asking("Hornbeam", gitea);
            await later(gitea, JARVIS_LIMITS.settleMilliseconds);
            const [question] = asked();
            await confirmsAs(secret, question!.id);
            // The hand-over makes its job at once, and the clock is a moment further on by the time the yes is kept.
            const jobs = controlPlane.services.jobsService;
            const request = jobs.request.bind(jobs);
            jobs.request = (...args) => {
              const job = request(...args);
              controlPlane.clock.now += 1;
              return job;
            };

            read(`autoheal yes ${question!.code} ${seconds()} voice`);
            const [job] = await vi.waitFor(async () => {
              const taken = await takeWork();
              expect(taken).toHaveLength(1);
              return taken;
            });
            const result = { succeeded: true, outcome: "Moved gitea to 3.5.", output: null };
            await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId: job!.id }), result);

            await vi.waitFor(() => expect(replies()).toHaveLength(2));
            expect(replies()[1]!.say).toBe("gitea on Hornbeam is updated.");
          });
        });

        it("sends no reply again that Home Assistant put off: it answered someone then", async () => {
          const { whoami, code } = await askedAbout("Gum");
          read(`autoheal yes ${code} ${seconds()} voice`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          const putOff = replies()[0]!.id;
          const { database } = controlPlane.services.databaseHandle;
          const row = () => database.select().from(jarvisItems).where(eq(jarvisItems.id, putOff)).get()!;
          read(`autoheal later ${putOff} ${seconds() + 1}`);
          expect(row()).toMatchObject({ status: "unconfirmed", nextAskAt: null });
          await later(whoami, JARVIS_LIMITS.laterMilliseconds);
          expect(replies().filter(({ id }) => id === putOff)).toHaveLength(1);
        });

        it("tells what came of a yes a while after it, done or not", async () => {
          const { whoami, code } = await askedAbout("Fir");
          read(`autoheal yes ${code} ${seconds()} voice`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          await later(whoami, JARVIS_LIMITS.outcomeWaitMilliseconds);
          await vi.waitFor(() => expect(replies()).toHaveLength(2));
          expect(replies()[1]!.say).toBe("whoami on Fir is not done yet.");
        });
      });

      describe("about a host, and by name", () => {
        const PACKAGES: PackageFacts = {
          setting: "apply",
          unsupported: null,
          unattendedUpgrades: false,
          rebootPackages: [],
          kernelWaiting: null,
          timeZone: "UTC",
          recentChanges: [],
        };
        const pending = (name: string) => ({
          name,
          installed: "1.0",
          candidate: "1.1",
          origins: ["Ubuntu:24.04/noble-updates"],
        });
        // Docker is held back by the package rules: a spoken question never names it.
        const CHECK: PackageCheck = {
          refreshed: true,
          refreshProblem: null,
          needsRepair: false,
          upgradable: [pending("curl"), pending("openssl"), pending("docker-ce")],
          keptBack: [],
          removable: [],
          rebootRequired: null,
        };
        const runner = (method: "GET" | "POST", url: string, payload?: object) =>
          controlPlane.runnerApp.inject({ method, url, payload, headers: { authorization: `Bearer ${token}` } });
        const takeWork = async () => (await runner("GET", RUNNER_ROUTES.work)).json<WorkResponse>().jobs;
        const finish = async (jobId: string, result: object) =>
          expect((await runner("POST", apiPath(RUNNER_ROUTES.jobResult, { jobId }), result)).statusCode).toBe(204);
        const replies = () => told().filter(({ tier }) => tier === "reply");
        // As a kernel writes them: one per boot.
        const FIRST_BOOT = "0b6c1d2e-5f00-4c4b-9a6e-2d8e7f3a1b90";
        const NEXT_BOOT = "9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
        // How long a host says it has been up when it reports moments after a restart.
        const JUST_BOOTED_SECONDS = 0;
        const hostIdOf = (label: string) =>
          controlPlane.services.inventoryService.hosts().find((host) => host.label === label)!.id;
        // Its replies sent: a tick still on its way sends nothing new, so it is tried again until one does.
        const repliesSent = (count: number) =>
          vi.waitFor(async () => {
            await controlPlane.services.jarvis.tick();
            expect(replies()).toHaveLength(count);
          });
        // Nothing left to send: what is said only after a check that waits for this proves nothing more was said.
        const nothingWaiting = () =>
          vi.waitFor(async () => {
            await controlPlane.services.jarvis.tick();
            expect(controlPlane.services.jarvis.view().waiting).toBe(0);
          });
        // The last question, heard: the next may go out.
        const heardLast = async (secret: string) => {
          const question = told().at(-1)!;
          await confirmsAs(secret, question.id);
          return question;
        };
        const backClean = { rebootRequired: false, bootId: NEXT_BOOT, uptimeSeconds: JUST_BOOTED_SECONDS };
        const restartAskedOn = async (label: string) => {
          capabilities = { host: hostHealth({ packages: PACKAGES, rebootRequired: true, bootId: FIRST_BOOT }) };
          const secret = await asking(label, []);
          await later([], JARVIS_LIMITS.settleMilliseconds);
          const question = await heardLast(secret);
          expect(question).toMatchObject({ tier: "ask", kind: "reboot", host: label });
          return { secret, question };
        };
        const restartTask = (label: string) => {
          const { database } = controlPlane.services.databaseHandle;
          return database
            .select()
            .from(tasks)
            .where(eq(tasks.detectorKey, rebootTaskKey(hostIdOf(label))))
            .get()!;
        };
        const summary = async (secret: string) =>
          (await asHomeAssistant("GET", API_ROUTES.jarvisSummary, secret)).json<{ say: string }>();

        it("keeps a host's question while its updates change but not their count, and asks anew once it does", async () => {
          capabilities = { host: hostHealth({ packages: PACKAGES }) };
          const secret = await asking("Spruce", []);
          const checked = async (upgradable: ReturnType<typeof pending>[]) => {
            const agent = { kind: "agent", agent: "autoheal" } as const;
            const check = controlPlane.services.hostPackages.request(agent, hostIdOf("Spruce"), "check_packages", []);
            await takeWork();
            const packages = { ...CHECK, upgradable };
            await finish(check.id, { succeeded: true, outcome: "Checked.", output: null, packages });
          };
          const asked = () => told().filter(({ tier }) => tier === "ask");
          await checked([pending("curl"), pending("openssl")]);
          await controlPlane.services.detectorService.run();
          await later([], JARVIS_LIMITS.settleMilliseconds);
          const first = await heardLast(secret);
          expect(first.say).toBe("Spruce has 2 updates waiting. Should I install them?");

          // Other updates, as many: it still says what a yes would install, so it is the same question.
          await checked([pending("curl"), pending("tzdata")]);
          await later([], 1);
          expect(asked()).toHaveLength(1);

          // One more: it no longer says that, so it is asked anew.
          await checked([pending("curl"), pending("tzdata"), pending("openssl")]);
          await later([], 1);
          expect(asked()).toHaveLength(2);
          expect(asked()[1]!.id).not.toBe(first.id);
          expect(asked()[1]!.say).toBe("Spruce has 3 updates waiting. Should I install them?");
        });

        it("asks to install a host's updates, leaves Docker to the dashboard, and says what came of a yes", async () => {
          capabilities = { host: hostHealth({ packages: PACKAGES }) };
          const secret = await asking("Larch", []);
          const check = controlPlane.services.hostPackages.request(
            { kind: "agent", agent: "autoheal" },
            hostIdOf("Larch"),
            "check_packages",
            [],
          );
          await takeWork();
          await finish(check.id, { succeeded: true, outcome: "Checked.", output: null, packages: CHECK });
          await controlPlane.services.detectorService.run();
          await later([], JARVIS_LIMITS.settleMilliseconds);
          const question = await heardLast(secret);
          expect(question).toMatchObject({ tier: "ask", kind: "host_updates", names: ["curl", "openssl"] });
          expect(question.say).toBe("Larch has 2 updates waiting. Should I install them?");

          read(`autoheal yes ${question.code!} ${seconds()} phone`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("Installing 2 updates on Larch now.");
          const [upgrade] = await takeWork();
          expect(upgrade).toMatchObject({
            action: "upgrade_packages",
            packages: ["curl", "openssl"],
            requestedBy: "Autoheal",
          });
          await finish(upgrade!.id, { succeeded: true, outcome: "Upgraded.", output: null });
          await vi.waitFor(() => expect(replies()).toHaveLength(2));
          expect(replies()[1]!.say).toBe("The updates on Larch are installed.");
        });

        it("asks to restart a host for the boot it is on, restarts it as the dashboard does, and says it is back", async () => {
          capabilities = { host: hostHealth({ packages: PACKAGES, rebootRequired: true, bootId: FIRST_BOOT }) };
          const secret = await asking("Linden", []);
          await later([], JARVIS_LIMITS.settleMilliseconds);
          const question = await heardLast(secret);
          expect(question).toMatchObject({ tier: "ask", kind: "reboot", names: [] });
          expect(question.say).toBe("Linden would like a restart. Should I restart it?");
          // Never by name: a host restarts only on a yes to its own question, or its button.
          read(`autoheal update ${seconds()} voice Linden`);
          await vi.waitFor(() => expect(replies()).toHaveLength(1));
          expect(replies()[0]!.say).toBe("I have no question open about linden.");
          expect(await takeWork()).toEqual([]);

          read(`autoheal yes ${question.code!} ${seconds()} voice Living Room`);
          await vi.waitFor(() => expect(replies()).toHaveLength(2));
          expect(replies()[1]!.say).toBe("Restarting Linden now.");
          const [restart] = await takeWork();
          expect(restart).toMatchObject({ action: "reboot", requestedBy: "admin" });
          // Back from a new boot: what came of it.
          const rebooted = { rebootRequired: false, bootId: NEXT_BOOT, uptimeSeconds: JUST_BOOTED_SECONDS };
          capabilities = { host: hostHealth({ packages: PACKAGES, ...rebooted }) };
          await later([], 1);
          await vi.waitFor(() => expect(replies()).toHaveLength(3));
          expect(replies()[2]!.say).toBe("Linden is back.");

          // Clean: never asked nor told again, though the assistant looks before the detectors close the task.
          const about = () => told().filter(({ tier, kind }) => kind === "reboot" && tier !== "reply");
          await later([], JARVIS_LIMITS.repeatMilliseconds);
          expect(about()).toHaveLength(1);
          await controlPlane.services.detectorService.run();
          expect(restartTask("Linden")).toMatchObject({ status: "done" });
          await later([], JARVIS_LIMITS.repeatMilliseconds);
          expect(about()).toHaveLength(1);

          // A new need on that boot is a new question.
          capabilities = { host: hostHealth({ packages: PACKAGES, rebootRequired: true, bootId: NEXT_BOOT }) };
          await later([], 1);
          await controlPlane.services.detectorService.run();
          await later([], JARVIS_LIMITS.settleMilliseconds);
          expect(about()).toHaveLength(2);
          expect(about()[1]!.id).not.toBe(question.id);
        });

        it("answers a no to a restart as one to an update: it will leave it for now, and restarts nothing", async () => {
          const { question } = await restartAskedOn("Sequoia");
          read(`autoheal no ${question.code!} ${seconds()} voice Living Room`);
          await repliesSent(1);
          expect(replies()[0]!.say).toBe("Understood, I'll leave it for now.");
          expect(await takeWork()).toEqual([]);
        });

        it("starts nothing on a late yes to a restart its host no longer needs, and says so", async () => {
          const { secret, question } = await restartAskedOn("Maple");
          // Rebooted by hand before anyone answered; the yes comes before anything has looked again.
          controlPlane.clock.now += MILLISECONDS_PER_MINUTE;
          capabilities = { host: hostHealth({ packages: PACKAGES, ...backClean }) };
          await report([], false);
          expect((await summary(secret)).say).not.toContain("restart");
          read(`autoheal yes ${question.code!} ${seconds()} phone`);
          await repliesSent(1);
          expect(replies()[0]!.say).toBe("Maple no longer waits for a restart, so I left it.");
          expect(await takeWork()).toEqual([]);
        });

        it("starts nothing on a yes while its host cannot be read, and keeps the question until it can", async () => {
          const { secret, question } = await restartAskedOn("Hazel");
          expect((await summary(secret)).say).toContain("Hazel would like a restart.");
          controlPlane.clock.now += HOST_HEALTH_STALE_AFTER_MILLISECONDS;
          capabilities = { host: null };
          await later([], 1);
          expect((await summary(secret)).say).not.toContain("restart");
          read(`autoheal yes ${question.code!} ${seconds()} phone`);
          await repliesSent(1);
          expect(replies()[0]!.say).toBe(
            "Hazel has not said lately whether it still needs a restart, so I left it. I will ask again once it has.",
          );
          expect(await takeWork()).toEqual([]);

          // Read again, and it does: the same question, with a new code.
          capabilities = { host: hostHealth({ packages: PACKAGES, rebootRequired: true, bootId: FIRST_BOOT }) };
          await later([], 1);
          const asked = told().filter(({ tier }) => tier === "ask");
          expect(asked.map(({ id }) => id)).toEqual([question.id, question.id]);
          expect(asked[1]!.code).not.toBe(question.code);
        });

        it("starts nothing on a yes for a host that may be down already, as one rebooted by hand is", async () => {
          const { question } = await restartAskedOn("Willow");
          controlPlane.clock.now += POWER.silentAfterMilliseconds;
          read(`autoheal yes ${question.code!} ${seconds()} phone`);
          await repliesSent(1);
          expect(replies()[0]!.say).toContain("Willow has not said lately whether it still needs a restart");
          capabilities = { host: hostHealth({ packages: PACKAGES, ...backClean }) };
          await later([], MILLISECONDS_PER_MINUTE);
          expect(await takeWork()).toEqual([]);
          expect(told().filter(({ tier }) => tier === "ask")).toHaveLength(1);
        });

        it("says a host is not answering to a yes about its restart, and that it has restarted since, when it has", async () => {
          const { question } = await restartAskedOn("Rowan");
          controlPlane.clock.now += HOST_SILENT_AFTER_MILLISECONDS + 1;
          read(`autoheal yes ${question.code!} ${seconds()} phone`);
          await repliesSent(1);
          expect(replies()[0]!.say).toBe("Rowan is not answering, so I left it. I will ask again once it is back.");

          // Back, asked again, rebooted by hand meanwhile, and in need of one more.
          await later([], 1);
          const again = told()
            .filter(({ tier }) => tier === "ask")
            .at(-1)!;
          expect(again.code).not.toBe(question.code);
          controlPlane.clock.now += MILLISECONDS_PER_MINUTE;
          capabilities = { host: hostHealth({ packages: PACKAGES, ...backClean, rebootRequired: true }) };
          await report([], false);
          read(`autoheal yes ${again.code!} ${seconds()} phone`);
          await repliesSent(2);
          expect(replies()[1]!.say).toBe("Rowan has restarted since I asked, so I left it. I will ask again.");
          expect(await takeWork()).toEqual([]);
        });

        describe("a restart its runner, up again, can only call cut short by its restart", () => {
          const CUT_SHORT = { succeeded: false, outcome: JOB_OUTCOMES.interruptedByRestart, output: null };
          const statusOf = (questionId: string) => {
            const { database } = controlPlane.services.databaseHandle;
            return database.select().from(jarvisItems).where(eq(jarvisItems.id, questionId)).get()!.status;
          };
          // A yes, the restart handed over, and a minute on its runner's word: before the host has reported.
          const cutShortOn = async (label: string) => {
            const { question } = await restartAskedOn(label);
            read(`autoheal yes ${question.code!} ${seconds()} phone`);
            await repliesSent(1);
            expect(replies()[0]!.say).toBe(`Restarting ${label} now.`);
            const [restart] = await takeWork();
            controlPlane.clock.now += MILLISECONDS_PER_MINUTE;
            await finish(restart!.id, CUT_SHORT);
            // Nothing came of the yes yet, for all Jarvis can say: the host has still to report. Looking again
            // meanwhile, it neither says so nor asks anew.
            await controlPlane.services.jarvis.tick();
            expect(statusOf(question.id)).toBe("accepted");
            expect(told()).toHaveLength(2);
          };

          it("is said to be back once its host reports from a new boot, and nothing is said of it before", async () => {
            await cutShortOn("Cedar");
            capabilities = { host: hostHealth({ packages: PACKAGES, ...backClean }) };
            await later([], 1);
            await repliesSent(2);
            expect(replies()[1]!.say).toBe("Cedar is back.");
          });

          it("is said not to be back yet where its host has still not reported half an hour after the yes", async () => {
            await cutShortOn("Orion");
            await passes(JARVIS_LIMITS.outcomeWaitMilliseconds);
            await repliesSent(2);
            expect(replies()[1]!.say).toBe("Orion is not back yet.");
          });

          it("is said not to have restarted once its host reports from the boot it had, and only once", async () => {
            await cutShortOn("Alder");
            await later([], 1);
            await repliesSent(2);
            expect(replies()[1]!.say).toBe("Alder did not restart: the dashboard says why.");
            await later([], 1);
            expect(replies()).toHaveLength(2);
          });
        });

        it("tells of no restart while its host goes down for one, where questions are off", async () => {
          capabilities = { host: hostHealth({ packages: PACKAGES, rebootRequired: true, bootId: FIRST_BOOT }) };
          await asking("Aspen", []);
          const store = controlPlane.services.settingsStore;
          const stored = store.read(SETTING_KEYS.jarvis, z.record(z.string(), z.unknown()))!;
          store.write(SETTING_KEYS.jarvis, { ...stored, askUpdates: false });
          await admin.post(apiPath(API_ROUTES.hostActions, { hostId: hostIdOf("Aspen") }), { action: "reboot" });
          const [restart] = await takeWork();
          await finish(restart!.id, { succeeded: true, outcome: "Rebooting the host now.", output: null });

          await later([], JARVIS_LIMITS.settleMilliseconds);
          expect(told()).toEqual([]);
        });

        it("takes a yes by name for the one open question it fits, asks which when two do, and says when none", async () => {
          // npm is protected in the heartbeats here: umami is an update a yes would take.
          const umami = [updated("umami")];
          const secret = await asking("Alpha", umami);
          const store = controlPlane.services.settingsStore;
          const stored = store.read(SETTING_KEYS.jarvis, z.record(z.string(), z.unknown()))!;
          store.write(SETTING_KEYS.jarvis, { ...stored, name: "Jarvis" });
          const alpha = token;
          const bravo = runnerTokenOf(
            (await admin.post(API_ROUTES.hosts, { label: "Bravo" })).json<EnrolledHostView>(),
          );
          // Both hosts report as time passes, so neither goes quiet.
          const bothLater = async (milliseconds: number) => {
            controlPlane.clock.now += milliseconds + 1;
            for (const each of [alpha, bravo]) {
              token = each;
              await report(umami, false);
            }
            await controlPlane.services.detectorService.run();
            await controlPlane.services.jarvis.tick();
          };
          // Each host's update opened now, so both have settled by the first look.
          await bothLater(0);
          await bothLater(JARVIS_LIMITS.settleMilliseconds);
          await heardLast(secret);
          await bothLater(1);
          await heardLast(secret);
          expect(told().map(({ host, names }) => `${names[0]} on ${host}`)).toEqual([
            "umami on Alpha",
            "umami on Bravo",
          ]);

          const heardAt = seconds();
          // A line from long before, as a restarted Home Assistant restores it: nothing.
          read(`autoheal update ${heardAt - 600} voice umami on Alpha`);
          await nothingWaiting();
          expect(replies()).toEqual([]);
          read(`autoheal update ${heardAt} voice umami, Jarvis.`);
          await repliesSent(1);
          expect(replies()[0]!.say).toBe("Which one: umami on Alpha or umami on Bravo?");
          read(`autoheal update ${heardAt + 1} voice umami on Bravo, Jarvis`);
          await repliesSent(2);
          expect(replies()[1]!.say).toBe("Updating umami on Bravo now.");
          token = bravo;
          expect(await takeWork()).toEqual([expect.objectContaining({ action: "update", containerName: "umami" })]);
          read(`autoheal update ${heardAt + 2} voice the gitea container please`);
          await repliesSent(3);
          expect(replies()[2]!.say).toBe("I have no question open about gitea.");

          // The same line read again, as a reconnect brings it: nothing more.
          read(`autoheal update ${heardAt + 1} voice umami on Bravo, Jarvis`);
          await nothingWaiting();
          expect(replies()).toHaveLength(3);
          token = alpha;
          expect(await takeWork()).toEqual([]);
        });
      });

      it("neither asks about nor tells the updates of a container its person never updates, does not watch, or ignores", async () => {
        const four = ["whoami", "adminer", "umami", "gitea"].map((name) => updated(name));
        const secret = await asking("Olive", four);
        const hostId = controlPlane.services.inventoryService.hosts().find(({ label }) => label === "Olive")!.id;
        const { database } = controlPlane.services.databaseHandle;
        database
          .insert(containerControls)
          .values([
            { hostId, containerName: "whoami", restartChoice: "ask", updateChoice: "never", changedAt: 1 },
            { hostId, containerName: "adminer", restartChoice: "ignore", updateChoice: "ask", changedAt: 1 },
          ])
          .run();
        database
          .insert(ignoredVersions)
          .values({ hostId, containerName: "umami", version: "*", ignoredBy: "admin", ignoredAt: 1 })
          .run();
        await later(four, JARVIS_LIMITS.settleMilliseconds);
        expect(told()).toEqual([expect.objectContaining({ tier: "ask", names: ["gitea"] })]);
        // Answered: nothing else on the host is put to anyone, nor told.
        await confirmsAs(secret, told()[0]!.id);
        database.update(jarvisItems).set({ status: "declined" }).where(eq(jarvisItems.id, told()[0]!.id)).run();
        await later(four, JARVIS_LIMITS.repeatMilliseconds);
        expect(told()).toHaveLength(1);
      });

      it("waits on an update its runner has not checked since it started, and keeps a question about it open", async () => {
        const whoami = [updated("whoami")];
        // As a runner reports in its first minutes: its containers, and no word yet on their images.
        const restarted = [containerSnapshot({ name: "whoami", image: "example/whoami:1" })];
        const secret = await asking("Hemlock", whoami);
        await later(restarted, JARVIS_LIMITS.settleMilliseconds);
        expect(told()).toEqual([]);
        await later(whoami, 1);
        const [question] = told();
        expect(question).toMatchObject({ tier: "ask", names: ["whoami"] });
        await confirmsAs(secret, question!.id);

        // Its runner restarts while the question is open: the question stands, and a yes waits until it is known.
        await later(restarted, 1);
        const { database } = controlPlane.services.databaseHandle;
        const row = () => database.select().from(jarvisItems).where(eq(jarvisItems.id, question!.id)).get()!;
        expect(row().status).toBe("asked");
        read(`autoheal yes ${question!.code!} ${seconds()} phone`);
        const replies = () => told().filter(({ tier }) => tier === "reply");
        await vi.waitFor(async () => {
          await controlPlane.services.jarvis.tick();
          expect(replies()).toHaveLength(1);
        });
        expect(replies()[0]!.say).toBe("Hemlock is still checking its updates, so I left it. I will ask again.");
        expect(row().status).toBe("asked");
        // Known again: asked again, with a new code, as any yes that could not be carried out.
        await later(whoami, 1);
        const again = told().filter(({ tier }) => tier === "ask");
        expect(again).toHaveLength(2);
        expect(again[1]).toMatchObject({ id: question!.id, names: ["whoami"] });
        expect(again[1]!.code).not.toBe(question!.code);
      });

      it("tells, rather than asks, until a test question was answered", async () => {
        const whoami = [updated("whoami")];
        await asking("Hazel", whoami);
        const store = controlPlane.services.settingsStore;
        const stored = store.read(SETTING_KEYS.jarvis, z.record(z.string(), z.unknown()))!;
        store.write(SETTING_KEYS.jarvis, { ...stored, testAnswered: null });
        await later(whoami, JARVIS_LIMITS.settleMilliseconds);
        expect(told()).toEqual([expect.objectContaining({ tier: "say", names: ["whoami"] })]);
      });

      it("shows a question once it was heard, and how often it was asked", async () => {
        const whoami = [updated("whoami")];
        const secret = await asking("Ivy", whoami);
        await later(whoami, JARVIS_LIMITS.settleMilliseconds);
        const question = told()[0]!;
        expect((await view()).open).toEqual([]);
        await confirmsAs(secret, question.id);
        expect((await view()).open).toEqual([
          {
            id: question.id,
            kind: "container_updates",
            host: "Ivy",
            names: ["whoami"],
            from: null,
            to: null,
            askedAt: expect.any(Number),
            asks: 1,
          },
        ]);
      });

      it("neither asks nor tells while Home Assistant is away, and asks once it is back", async () => {
        const whoami = [updated("whoami")];
        await asking("Elm", whoami);
        homeAssistantUp.mockReturnValue(false);
        await later(whoami, JARVIS_LIMITS.settleMilliseconds);
        expect(told()).toEqual([]);
        homeAssistantUp.mockReturnValue(true);
        await later(whoami, 1);
        expect(told()).toEqual([expect.objectContaining({ tier: "ask", names: ["whoami"] })]);
      });
    });
  });
});
