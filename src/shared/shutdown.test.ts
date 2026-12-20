import { afterEach, describe, expect, it, vi } from "vitest";
import { withoutTheRunnersListeners } from "../../test/support/uncaught-errors.js";
import { untilShutdown } from "./shutdown.js";
import { EXIT_FAILURE, SHUTDOWN_SIGNALS, UNCAUGHT_ERROR_EVENTS } from "./constants.js";

const previous = new Map(SHUTDOWN_SIGNALS.map((signal) => [signal, process.listeners(signal)]));
afterEach(() => {
  for (const signal of SHUTDOWN_SIGNALS) {
    for (const listener of process.listeners(signal)) {
      if (!previous.get(signal)!.includes(listener)) process.removeListener(signal, listener);
    }
  }
});
describe("process shutdown", () => {
  it("runs cleanup once across SIGTERM and SIGINT and waits for it", async () => {
    let release!: () => void;
    let calls = 0;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const result = untilShutdown(async () => {
      calls++;
      await waiting;
    });
    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGINT", "SIGINT");
    release();
    expect(await result).toBe(0);
    expect(calls).toBe(1);
  });
  it("returns failure when cleanup rejects", async () => {
    const result = untilShutdown(async () => {
      throw new Error("cleanup failure");
    });
    process.emit("SIGTERM", "SIGTERM");
    expect(await result).toBe(1);
  });
  it("bounds a stuck cleanup and keeps the failure result after late completion", async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const result = untilShutdown(() => waiting, 5);
    process.emit("SIGTERM", "SIGTERM");
    expect(await result).toBe(1);
    release();
    expect(await result).toBe(1);
  });
});

describe("an error that nothing handled", () => {
  const NOBODY_CAUGHT = "nobody caught this";
  const REASON = "connect ECONNREFUSED 192.0.2.1:11434";
  const printed = () => vi.mocked(console.log).mock.calls.flat().join("\n");

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ["uncaughtException", "an error"],
    ["unhandledRejection", "a failed promise"],
  ] as const)(
    "runs the cleanup and ends as a failure, with where it came from in the log: %s",
    async (event, words) => {
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      let calls = 0;

      const code = await withoutTheRunnersListeners(async () => {
        const result = untilShutdown(async () => {
          calls++;
        });
        process.emit(event as "uncaughtException", new Error(NOBODY_CAUGHT));
        return result;
      });

      expect(code).toBe(EXIT_FAILURE);
      expect(calls).toBe(1);
      expect(printed()).toContain(`${words} that nothing handled`);
      expect(printed()).toContain(NOBODY_CAUGHT);
      expect(printed()).toContain("shutdown.test.ts");
    },
  );

  it.each([
    ["the reason it hides", new TypeError("fetch failed", { cause: new Error(REASON) }), REASON],
    ["whatever was thrown, though it cannot be turned into text", Object.create(null), "null prototype"],
    ["nothing at all, where nothing was thrown", undefined, "undefined"],
  ])("is logged with %s, and still runs the cleanup", async (_what, thrown, said) => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let calls = 0;

    const code = await withoutTheRunnersListeners(async () => {
      const result = untilShutdown(async () => {
        calls++;
      });
      // Whatever this handler throws itself, Node ends the process over on the spot.
      expect(() => process.emit("uncaughtException", thrown as Error)).not.toThrow();
      return result;
    });

    expect(code).toBe(EXIT_FAILURE);
    expect(calls).toBe(1);
    expect(printed()).toContain(said);
  });

  it("is logged each time, while the cleanup runs once", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let release!: () => void;
    let calls = 0;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });

    const code = await withoutTheRunnersListeners(async () => {
      const result = untilShutdown(async () => {
        calls++;
        await waiting;
      });
      process.emit("uncaughtException", new Error("the first"));
      process.emit("uncaughtException", new Error("the second"));
      release();
      return result;
    });

    expect(code).toBe(EXIT_FAILURE);
    expect(calls).toBe(1);
    expect(printed()).toContain("the first");
    expect(printed()).toContain("the second");
  });

  it("makes a failure of a stop that was asked for and was going well", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });

    const code = await withoutTheRunnersListeners(async () => {
      const result = untilShutdown(() => waiting);
      process.emit("SIGTERM", "SIGTERM");
      process.emit("uncaughtException", new Error(NOBODY_CAUGHT));
      release();
      return result;
    });

    expect(code).toBe(EXIT_FAILURE);
  });

  it("is listened for only until the daemon has stopped", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const listening = () => UNCAUGHT_ERROR_EVENTS.map((event) => process.listenerCount(event));
    const before = listening();

    const result = untilShutdown(async () => undefined);
    expect(listening()).toEqual(before.map((count) => count + 1));
    process.emit("SIGTERM", "SIGTERM");
    await result;

    expect(listening()).toEqual(before);
  });
});
