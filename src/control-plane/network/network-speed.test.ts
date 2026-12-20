import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HTTP_HEADERS, MILLISECONDS_PER_SECOND, STREAMED_BODY } from "../../shared/constants.js";
import { SPEED_SOURCE, SPEED_TEST_LIMITS } from "../../shared/network.js";
import { NetworkSpeedRun, type NetworkSpeedDependencies } from "./network-speed.js";
import { measureSpeed } from "./own-speed-test.js";
import type { RouterAdapter } from "./router-adapter.js";

const NOW = 5_000_000;
const BITS_PER_BYTE = 8;
const BITS_PER_MEGABIT = 1_000_000;
// Of a way up, against the time a measurement lasts: an upload would take that many times as long.
const TIMES_TOO_SLOW = 2;
const ALLOWED_OVER = 1.25;
const REFUSAL = 429;
// What the stand-in for a slow line lets through at a time.
const LINE_SLICE_BYTES = 8_192;
// How far into the time that is counted a server stops taking an upload and refuses it.
const REFUSED_INTO_COUNTING_MILLISECONDS = 300;
const OLD_TEST = { at: 1_000, downMbps: 1, upMbps: 1, ping: 1 };
const NEW_TEST = { at: 2_000, downMbps: 900, upMbps: 50, ping: 8 };

function runWith(router: Partial<RouterAdapter> | null, overrides: Partial<NetworkSpeedDependencies> = {}) {
  const addSpeedTest = vi.fn();
  const measure = vi.fn(async () => ({ downMbps: 700, upMbps: 40 }));
  const run = new NetworkSpeedRun({
    store: { addSpeedTest },
    adapter: () => router as RouterAdapter | null,
    contractDownMbps: () => 1_000,
    quietBusyMbps: () => 5,
    clock: () => NOW,
    measure,
    routerPollMilliseconds: 1,
    ...overrides,
  });
  return { run, addSpeedTest, measure };
}

const internetAnswers = (...tests: (typeof OLD_TEST | null)[]) => {
  const internet = vi.fn(async () => ({ lines: [], publicAddress: null, busyMbps: 0, lastTest: tests.at(-1) ?? null }));
  tests.forEach((lastTest) =>
    internet.mockResolvedValueOnce({ lines: [], publicAddress: null, busyMbps: 0, lastTest }),
  );
  return internet;
};

describe("a speed test a person asks for", () => {
  it("is the router's own when it will run one", async () => {
    const { run, addSpeedTest, measure } = runWith({
      internet: internetAnswers(OLD_TEST, OLD_TEST, NEW_TEST),
      startSpeedTest: async () => true,
    });
    run.start();
    expect(run.status().status).toBe("running");
    await vi.waitFor(() => expect(run.status().status).toBe("idle"));
    expect(addSpeedTest).toHaveBeenCalledWith(NEW_TEST, 5, true, SPEED_SOURCE.router);
    expect(measure).not.toHaveBeenCalled();
  });

  it("is measured from this machine when this user may not start one", async () => {
    const { run, addSpeedTest } = runWith({ internet: internetAnswers(OLD_TEST), startSpeedTest: async () => false });
    run.start();
    await vi.waitFor(() => expect(run.status().status).toBe("idle"));
    expect(addSpeedTest).toHaveBeenCalledWith(
      { downMbps: 700, upMbps: 40, at: NOW, ping: null },
      5,
      true,
      SPEED_SOURCE.thisMachine,
    );
  });

  it("is measured from this machine when the router accepts and never reports", async () => {
    const { run, addSpeedTest } = runWith({
      internet: async () => ({ lines: [], publicAddress: null, busyMbps: 0, lastTest: OLD_TEST }),
      startSpeedTest: async () => true,
    });
    run.start();
    await vi.waitFor(() => expect(run.status().status).toBe("idle"));
    expect(addSpeedTest.mock.calls[0]?.[3]).toBe(SPEED_SOURCE.thisMachine);
  });

  it("does not count a busy line against the provider, from how busy it was before", async () => {
    const { run, addSpeedTest } = runWith(
      { internet: internetAnswers(OLD_TEST), startSpeedTest: async () => false },
      { quietBusyMbps: () => 800 },
    );
    run.start();
    await vi.waitFor(() => expect(run.status().status).toBe("idle"));
    expect(addSpeedTest.mock.calls[0]?.[2]).toBe(false);
  });

  it("starts only one at a time", async () => {
    const startSpeedTest = vi.fn(async () => false);
    const { run } = runWith({ internet: internetAnswers(null), startSpeedTest });
    run.start();
    run.start();
    await vi.waitFor(() => expect(run.status().status).toBe("idle"));
    expect(startSpeedTest).toHaveBeenCalledTimes(1);
  });

  it("says why it failed, and can be run again", async () => {
    const { run, addSpeedTest, measure } = runWith(null);
    measure.mockRejectedValueOnce(new Error("no way out"));
    run.start();
    await vi.waitFor(() => expect(run.status()).toEqual({ status: "failed", error: "no way out" }));
    run.start();
    await vi.waitFor(() => expect(run.status().status).toBe("idle"));
    expect(addSpeedTest).toHaveBeenCalledTimes(1);
  });
});

describe("measuring from this machine", () => {
  let server: Server;
  let wholeUploads: string[];
  const serve = async (status: number, uploadsRefusedAfterMilliseconds?: number) => {
    wholeUploads = [];
    server = createServer((request, response) => {
      const refusedPartWay = request.method === "POST" && uploadsRefusedAfterMilliseconds !== undefined;
      if (refusedPartWay) {
        request.resume();
        return void setTimeout(() => response.writeHead(REFUSAL).end(), uploadsRefusedAfterMilliseconds);
      }
      let bytes = 0;
      request.on("data", (chunk: Buffer) => (bytes += chunk.byteLength));
      request.on("end", () => {
        const saidBytes = request.headers[HTTP_HEADERS.contentLength];
        if (request.method === "POST") wholeUploads.push(`${saidBytes} said, ${bytes} sent`);
        response.writeHead(status);
        if (status !== 200 || request.method === "POST") return void response.end();
        response.end(Buffer.alloc(1_000_000));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  // A way up that carries so many bytes a second on each connection. This machine's own loopback takes a whole upload
  // at once, so the slow line is stood in for: whatever is handed over, in one piece or in many, goes on to the
  // server a slice at a time, each no sooner than a line that slow would have carried it.
  const overAWayUpCarrying = (bytesASecond: number) => {
    const send = fetch;
    const sliceMilliseconds = (LINE_SLICE_BYTES / bytesASecond) * MILLISECONDS_PER_SECOND;
    vi.stubGlobal("fetch", (address: string, request: RequestInit = {}) => {
      const handedOver = new Response(request.body).body;
      if (handedOver === null) return send(address, request);
      const carried = new TransformStream<Uint8Array, Uint8Array>({
        async transform(piece, controller) {
          for (let from = 0; from < piece.byteLength; from += LINE_SLICE_BYTES) {
            await pause(sliceMilliseconds, undefined, { signal: request.signal ?? undefined });
            controller.enqueue(piece.subarray(from, from + LINE_SLICE_BYTES));
          }
        },
      });
      return send(address, { ...request, body: handedOver.pipeThrough(carried), ...STREAMED_BODY });
    });
  };

  afterEach(async () => {
    vi.unstubAllGlobals();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  // What is counted is what gets through after the warm-up, for two seconds: a third of a second was at times too
  // short for a machine busy with other tests, when an upload still had to get through whole to count.
  const COUNTED_MILLISECONDS = 2_000;
  const milliseconds = SPEED_TEST_LIMITS.warmUpMilliseconds + COUNTED_MILLISECONDS;
  const megabitsASecond = (bytesASecond: number) => (bytesASecond * BITS_PER_BYTE) / BITS_PER_MEGABIT;
  const slowBytesASecond = SPEED_TEST_LIMITS.uploadBytes / (TIMES_TOO_SLOW * (milliseconds / MILLISECONDS_PER_SECOND));

  it("gives a figure each way", async () => {
    const { downMbps, upMbps } = await measureSpeed(await serve(200), milliseconds);
    expect(downMbps).toBeGreaterThan(0);
    expect(upMbps).toBeGreaterThan(0);
  });

  it("gives a figure for a way up too slow to get one upload through whole, from what did get through", async () => {
    const baseUrl = await serve(200);
    overAWayUpCarrying(slowBytesASecond);
    const { upMbps } = await measureSpeed(baseUrl, milliseconds);
    expect(wholeUploads).toEqual([]);
    expect(upMbps).toBeGreaterThan(0);
    // No more than the line carries. Something is allowed over it for the pieces in hand as the counting starts and
    // stops, and nothing is asked under it, as a machine busy with other tests carries less.
    expect(upMbps).toBeLessThan(megabitsASecond(SPEED_TEST_LIMITS.workers * slowBytesASecond) * ALLOWED_OVER);
  });

  it("says how long an upload is before sending it, as it did when one went in a single piece", async () => {
    await measureSpeed(await serve(200), milliseconds);
    const whole = SPEED_TEST_LIMITS.uploadBytes;
    expect([...new Set(wholeUploads)]).toEqual([`${whole} said, ${whole} sent`]);
  });

  it("fails plainly when the server refuses", async () => {
    await expect(measureSpeed(await serve(REFUSAL), milliseconds)).rejects.toThrow(String(REFUSAL));
  });

  it("fails as plainly when the server refuses an upload part-way, whatever had gone up by then", async () => {
    const refusedAfter = SPEED_TEST_LIMITS.warmUpMilliseconds + REFUSED_INTO_COUNTING_MILLISECONDS;
    const baseUrl = await serve(200, refusedAfter);
    overAWayUpCarrying(slowBytesASecond);
    // Twice the time to count, so that on a machine busy with other tests the refusal is still in long before the
    // time is up.
    const longer = milliseconds + COUNTED_MILLISECONDS;
    await expect(measureSpeed(baseUrl, longer)).rejects.toThrow(String(REFUSAL));
  });
});
