import { mkdtempSync, rmSync } from "node:fs";
import { Agent as HttpAgent, get as httpGet } from "node:http";
import { Agent as HttpsAgent, get as httpsGet } from "node:https";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildHealthServer } from "../server.js";
import { ownCertificate, tlsOptionsOf } from "../tls/certificate.js";
import { closeWithin, createServer } from "./fastify.js";

const BODY_LIMIT_BYTES = 1024;
const LOOPBACK = "127.0.0.1";

it("closes without waiting for a connection that never sent a request", async () => {
  const app = createServer({ tls: null, isTrustedProxy: null, bodyLimit: BODY_LIMIT_BYTES });
  await app.listen({ host: LOOPBACK, port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const silent = connect(port, LOOPBACK);
  silent.on("error", () => undefined);
  await new Promise((resolve) => silent.once("connect", resolve));

  await app.close();

  silent.destroy();
  expect(app.server.listening).toBe(false);
});

// FIX-243: every listener stops in a bounded time, letting a finite reply finish and cutting what would hold it.
describe("stopping a listener within its bound", () => {
  const GRACE = 1_000;
  const EIGHT_MEBIBYTES = 8 * 1024 * 1024;
  const PIECE = 64 * 1024;
  let folder: string;
  let tls: { cert: Buffer; key: Buffer };
  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "autoheal-listener-"));
    const { material } = ownCertificate(join(folder, "tls"), [LOOPBACK], Date.now());
    tls = tlsOptionsOf(material);
  });
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  // A reply of 8 MiB sent a piece at a time, and one that never ends.
  const listening = async (secure: boolean) => {
    const app = createServer({ tls: secure ? tls : null, isTrustedProxy: null, bodyLimit: BODY_LIMIT_BYTES });
    app.get("/finite", (_request, reply) => {
      let sent = 0;
      const body = new Readable({
        read() {
          if (sent >= EIGHT_MEBIBYTES) return this.push(null);
          sent += PIECE;
          setTimeout(() => this.push(Buffer.alloc(PIECE, 1)), 1);
        },
      });
      return reply.header("content-length", String(EIGHT_MEBIBYTES)).send(body);
    });
    app.get("/endless", (_request, reply) => {
      const body = new Readable({
        read() {
          setTimeout(() => this.push(Buffer.alloc(16, 1)), 5);
        },
      });
      return reply.send(body);
    });
    await app.listen({ host: LOOPBACK, port: 0 });
    return { app, port: (app.server.address() as AddressInfo).port };
  };
  const timed = async (work: Promise<unknown>) => {
    const started = performance.now();
    await work;
    return performance.now() - started;
  };
  // A GET whose bytes are counted as they arrive; resolves with how many came and whether the reply ended whole.
  const fetched = (secure: boolean, port: number, path: string, onFirstBytes: () => void) =>
    new Promise<{ bytes: number; whole: boolean }>((resolve) => {
      const get = secure ? httpsGet : httpGet;
      let bytes = 0;
      let first = true;
      const request = get({ host: LOOPBACK, port, path, rejectUnauthorized: false, agent: false }, (response) => {
        response.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (first) {
            first = false;
            onFirstBytes();
          }
        });
        response.on("end", () => resolve({ bytes, whole: response.complete }));
        response.on("error", () => resolve({ bytes, whole: false }));
        response.on("aborted", () => resolve({ bytes, whole: false }));
      });
      request.on("error", () => resolve({ bytes, whole: false }));
    });

  it.each([false, true])("lets a finite 8 MiB reply already on its way finish whole (TLS: %s)", async (secure) => {
    const { app, port } = await listening(secure);
    let closing: Promise<void> = Promise.resolve();
    const got = await fetched(secure, port, "/finite", () => {
      closing = closeWithin(app, 20_000);
    });
    await closing;
    expect(got).toEqual({ bytes: EIGHT_MEBIBYTES, whole: true });
  });

  it.each([false, true])("cuts a reply that never ends at its bound, not at the deadline (TLS: %s)", async (secure) => {
    const { app, port } = await listening(secure);
    let closing: Promise<void> = Promise.resolve();
    const got = fetched(secure, port, "/endless", () => {
      closing = closeWithin(app, GRACE);
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const took = await timed(closing);
    expect((await got).whole).toBe(false);
    expect(took).toBeLessThan(GRACE * 3);
  });

  it("closes a connection whose TLS handshake never began at once, not at the deadline", async () => {
    const { app, port } = await listening(true);
    const silent = connect(port, LOOPBACK);
    silent.on("error", () => undefined);
    await new Promise((resolve) => silent.once("connect", resolve));
    const closed = new Promise((resolve) => silent.once("close", resolve));

    const took = await timed(closeWithin(app, GRACE));

    await closed;
    expect(took).toBeLessThan(GRACE / 2);
    expect(app.server.listening).toBe(false);
  });

  it("closes at once with only idle kept-alive clients, plain and over TLS", async () => {
    for (const secure of [false, true]) {
      const { app, port } = await listening(secure);
      const agent = secure ? new HttpsAgent({ keepAlive: true }) : new HttpAgent({ keepAlive: true });
      await new Promise<void>((resolve) => {
        const get = secure ? httpsGet : httpGet;
        get({ host: LOOPBACK, port, path: "/missing", rejectUnauthorized: false, agent }, (response) => {
          response.resume();
          response.on("end", () => resolve());
        });
      });
      expect(await timed(closeWithin(app, GRACE))).toBeLessThan(GRACE / 2);
      agent.destroy();
    }
  });

  it("stops the health listener, held open by a client, at its bound", async () => {
    const health = buildHealthServer(
      () => true,
      () => [],
    );
    await health.listen({ host: LOOPBACK, port: 0 });
    const { port } = health.server.address() as AddressInfo;
    const held = connect(port, LOOPBACK);
    held.on("error", () => undefined);
    await new Promise((resolve) => held.once("connect", resolve));
    held.write("GET /healthz HTTP/1.1\r\nHost: x\r\n");

    const took = await timed(closeWithin(health, GRACE));

    expect(took).toBeLessThan(GRACE * 3);
    expect(health.server.listening).toBe(false);
  });
});
