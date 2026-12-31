import { APP_VERSION } from "../../shared/constants.js";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PUBLIC_ORIGIN,
  startTestControlPlane,
  type TestClient,
  type TestControlPlane,
  runnerTokenOf,
} from "../../../test/support/control-plane.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { API_ROUTES, apiPath, type EnrolledHostView, type HostView } from "../../shared/api.js";
import { REPORT_LIMITS, RUNNER_BODY_LIMIT_BYTES, HOST_SILENT_AFTER_MILLISECONDS } from "../../shared/constants.js";
import { decodeEnrolment } from "../../shared/join-code.js";
import { RUNNER_ROUTES } from "../../shared/protocol.js";
import { heartbeatWith } from "../../../test/support/inventory.js";
import { hosts } from "../database/schema.js";
import { buildRunnerServer } from "./runner-server.js";

const heartbeat = heartbeatWith();

const fixture = (name: string) => readFileSync(`test/fixtures/tls/${name}`);

describe("host enrolment and the runner API", () => {
  let controlPlane: TestControlPlane;
  let admin: TestClient;

  beforeEach(async () => {
    controlPlane = await startTestControlPlane();
    admin = (await fullySignedInAdmin(controlPlane)).client;
  });

  afterEach(async () => {
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });

  const enroll = async (label: string) => {
    const enrolled = (await admin.post(API_ROUTES.hosts, { label })).json<EnrolledHostView>();
    return { ...enrolled, token: runnerTokenOf(enrolled) };
  };
  const sendHeartbeat = (token: string | null, payload: object = heartbeat) =>
    controlPlane.runnerApp.inject({
      method: "POST",
      url: RUNNER_ROUTES.heartbeat,
      payload,
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
    });
  const listedHost = async (label: string) =>
    (await admin.get(API_ROUTES.hosts)).json<HostView[]>().find((host) => host.label === label)!;

  it("tells a runner the dashboard's address as configured, whatever that is", async () => {
    const elsewhere = await startTestControlPlane({ publicBaseUrl: "https://dashboard.example.test:8443/" });
    try {
      const owner = (await fullySignedInAdmin(elsewhere)).client;
      const enrolled = (await owner.post(API_ROUTES.hosts, { label: "Alder" })).json<EnrolledHostView>();
      const answer = await elsewhere.runnerApp.inject({
        method: "POST",
        url: RUNNER_ROUTES.heartbeat,
        payload: heartbeat,
        headers: { authorization: `Bearer ${runnerTokenOf(enrolled)}` },
      });

      expect(answer.statusCode).toBe(200);
      expect(answer.json()).toMatchObject({
        publicBaseUrl: "https://dashboard.example.test:8443",
        ollama: { url: "https://localhost:1" },
      });
    } finally {
      await elsewhere.app.close();
      await elsewhere.runnerApp.close();
    }
  });

  it("never shows a host's token or keeps its join code: hashes only, and the token's end once it is traded", async () => {
    const { host, token, joinCode } = await enroll("HP");
    expect(token).toMatch(/^ahk_[A-Za-z0-9_-]{43}$/);
    expect(host).toMatchObject({ label: "HP", state: "never_seen", tokenHint: "" });
    expect(await listedHost("HP")).toMatchObject({ tokenHint: token.slice(-4) });
    const stored = JSON.stringify(controlPlane.services.databaseHandle.database.select().from(hosts).all());
    expect(stored).not.toContain(token);
    expect(stored).not.toContain(decodeEnrolment(joinCode)!.enrolment);
    expect(JSON.stringify(await admin.get(API_ROUTES.hosts))).not.toContain(token);
    expect((await admin.post(API_ROUTES.hosts, { label: "hp" })).json()).toEqual({ error: "host_label_taken" });
  });

  it("records heartbeats from enrolled runners, and tells them where Ollama and the dashboard are", async () => {
    const { token } = await enroll("HP");
    const answer = await sendHeartbeat(token);
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toEqual({
      // The dashboard's address as it is configured, which the runner links to: not where its runner API listens.
      publicBaseUrl: PUBLIC_ORIGIN,
      ollama: { url: "https://localhost:1", model: "qwen3:4b-instruct", contextTokens: 16_384 },
      // The exact release this control plane runs, which "Update runner" moves a sidecar to: never a moving tag.
      release: { image: `ghcr.io/aiulian25/autoheal:${APP_VERSION}`, version: expect.stringMatching(/^\d+\.\d+\.\d+/) },
      // A host added now asks first for everything, until its page says otherwise.
      control: {
        restartByDefault: false,
        restart: { paperless: false },
        whenFailingByDefault: "ask",
        whenFailing: { paperless: "ask" },
        undoFailedUpdates: [],
        clearBuildCache: false,
        restartsResetAt: {},
        checkpointExceptions: {},
      },
    });
    expect(await listedHost("HP")).toMatchObject({
      state: "online",
      runnerVersion: "2.0.0",
      dryRun: true,
      eventStreamConnected: true,
      protectedContainers: ["autoheal", "npm"],
      restartBudget: { paperless: 1 },
    });
    controlPlane.clock.now += HOST_SILENT_AFTER_MILLISECONDS + 1;
    expect((await listedHost("HP")).state).toBe("silent");
  });

  it("refuses missing, wrong and revoked tokens", async () => {
    const { host, token } = await enroll("HP");
    expect((await sendHeartbeat(null)).statusCode).toBe(401);
    expect((await sendHeartbeat(`ahk_${"x".repeat(43)}`)).json()).toEqual({ error: "unknown_runner" });
    expect((await admin.post(apiPath(API_ROUTES.hostRevoke, { hostId: host.id }))).json()).toMatchObject({
      state: "revoked",
    });
    expect((await sendHeartbeat(token)).statusCode).toBe(401);
  });

  it("takes a count or a wait for as many containers as a host may report, and refuses one for more", async () => {
    const { token } = await enroll("HP");
    const forEach = <Value>(count: number, value: Value) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`container-${index}`, value]));
    const wait = { againAt: null, looksAgainAt: null };
    const most = REPORT_LIMITS.containers;

    const within = { ...heartbeat, restartBudget: forEach(most, 1), restartWait: forEach(most, wait) };
    expect((await sendHeartbeat(token, within)).statusCode).toBe(200);
    expect((await sendHeartbeat(token, { ...heartbeat, restartBudget: forEach(most + 1, 1) })).statusCode).toBe(400);
    expect((await sendHeartbeat(token, { ...heartbeat, restartWait: forEach(most + 1, wait) })).statusCode).toBe(400);
  });

  it("rejects malformed and oversized payloads", async () => {
    const { token } = await enroll("HP");
    expect((await sendHeartbeat(token, { ...heartbeat, dryRun: "yes" })).statusCode).toBe(400);
    const oversized = { ...heartbeat, runnerVersion: "x".repeat(RUNNER_BODY_LIMIT_BYTES) };
    expect((await sendHeartbeat(token, oversized)).statusCode).toBe(413);
  });

  describe("over real HTTPS", () => {
    const serveWith = async (certificate: string, key: string) => {
      const server = await buildRunnerServer({ cert: fixture(certificate), key: fixture(key) }, controlPlane.services);
      await server.listen({ host: "127.0.0.1", port: 0 });
      return { server, port: (server.server.address() as AddressInfo).port };
    };

    it("talks to a control plane whose certificate comes from the trusted CA", async () => {
      const { token } = await enroll("HP");
      const { server, port } = await serveWith("server.pem", "server-key.pem");
      try {
        const response = await fetch(`https://localhost:${port}${RUNNER_ROUTES.heartbeat}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(heartbeat),
        });
        expect(response.status).toBe(200);
      } finally {
        await server.close();
      }
    });

    it("refuses a server whose certificate comes from anyone else", async () => {
      const { server, port } = await serveWith("untrusted-server.pem", "untrusted-server-key.pem");
      try {
        const attempt = fetch(`https://localhost:${port}${RUNNER_ROUTES.heartbeat}`, { method: "POST" });
        await expect(attempt).rejects.toThrow(/fetch failed/);
      } finally {
        await server.close();
      }
    });
  });
});
