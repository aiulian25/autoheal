import { afterEach, describe, expect, it, vi } from "vitest";
import type { ContainerView, JobView } from "../../src/shared/api.js";
import { jobsOf, progressOf, targetsOf, type BulkAction } from "./container-bulk.js";

// Only what the rules read: the name, the state, what the host says, and the image's update.
const container = (name: string, state: string, overrides: Partial<ContainerView> = {}) =>
  ({
    name,
    state,
    handsOff: null,
    update: { status: "current", checkedAt: 1, policy: "ask", remote: null, reason: null },
    ...overrides,
  }) as ContainerView;

const job = (id: string, status: JobView["status"]) => ({ id, status, outcome: null }) as JobView;

describe("what a bulk action reaches", () => {
  const ticked = [
    container("web", "running"),
    container("db", "exited"),
    container("cache", "paused"),
    container("nightly", "created"),
    container("runner", "running", { handsOff: "protected" }),
    container("app", "running", {
      update: { status: "available", checkedAt: 1, policy: "ask", remote: null, reason: null },
    }),
  ];
  const reached = (action: BulkAction) => targetsOf(action, ticked).map((container) => container.name);

  it("restarts and stops the running ones, starts the stopped ones, removes any, never one its host keeps", () => {
    expect(reached("restart")).toEqual(["web", "app"]);
    expect(reached("stop")).toEqual(["web", "app"]);
    expect(reached("start")).toEqual(["db", "nightly"]);
    expect(reached("remove")).toEqual(["web", "db", "cache", "nightly", "app"]);
    expect(reached("pause")).toEqual(["web", "app"]);
    expect(reached("unpause")).toEqual(["cache"]);
    expect(reached("update")).toEqual(["app"]);
    expect(reached("check_updates")).toEqual(["web", "db", "cache", "nightly", "app"]);
  });

  it("stops one Docker keeps starting again, and neither starts, restarts nor pauses it", () => {
    const looping = [container("looper", "restarting")];
    expect(targetsOf("stop", looping)).toEqual(looping);
    expect(targetsOf("remove", looping)).toEqual(looping);
    for (const action of ["start", "restart", "pause", "unpause"] as const) {
      expect(targetsOf(action, looping), action).toEqual([]);
    }
  });

  it("excludes recovering containers from normal starts and removals", () => {
    const recovering = container("db", "exited", { recovery: { owner: "db" } });
    expect(targetsOf("start", [recovering])).toEqual([]);
    expect(targetsOf("remove", [recovering])).toEqual([]);
  });

  it("follows the jobs it asked for until each ended, all waiting until the dashboard says, none it no longer lists", () => {
    const read = (jobs: JobView[]) => ({ jobs, unread: [], error: null });
    expect(progressOf(["a", "b"], undefined)).toMatchObject({ waiting: 2, succeeded: 0, failed: [], unknown: 0 });
    expect(
      progressOf(["a", "b", "c"], read([job("a", "succeeded"), job("b", "delivered"), job("x", "failed")])),
    ).toMatchObject({ waiting: 1, succeeded: 1, failed: [], unknown: 1, unread: 0 });
    const ended = progressOf(["a", "b", "c"], read([job("a", "succeeded"), job("b", "failed"), job("c", "expired")]));
    expect(ended.waiting).toBe(0);
    expect(ended.succeeded).toBe(1);
    expect(ended.failed.map((failed) => failed.id)).toEqual(["b", "c"]);
  });
});

describe("the jobs a bulk action follows", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("are asked for by their ids, in turns of a hundred, however many came after them", async () => {
    const ids = Array.from({ length: 151 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    const asked: URLSearchParams[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const query = new URLSearchParams(url.split("?")[1]);
        asked.push(query);
        const these = (query.get("ids") ?? "").split(",").map((id) => job(id, "succeeded"));
        return new Response(JSON.stringify(these), { headers: { "content-type": "application/json" } });
      }),
    );

    const jobs = await jobsOf("h1", ids);

    expect(asked.map((query) => query.get("ids")!.split(",").length)).toEqual([100, 51]);
    expect(asked.every((query) => query.get("hostId") === "h1")).toBe(true);
    expect(progressOf(ids, jobs)).toMatchObject({ waiting: 0, succeeded: 151, unknown: 0 });
  });

  // FIX-158: a status that could not be read is not a job still waiting, and not a job that is gone.
  describe("when a turn of them cannot be read", () => {
    const ids = Array.from({ length: 151 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    // The first hundred answer; the turn holding the rest fails while `failing` is set.
    const serving = (status: "succeeded" | "delivered", failing: { on: boolean }) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const asked = (new URLSearchParams(url.split("?")[1]).get("ids") ?? "").split(",");
          if (failing.on && asked.includes(ids[150]!)) return new Response("{}", { status: 503 });
          const these = asked.map((id) => job(id, status));
          return new Response(JSON.stringify(these), { headers: { "content-type": "application/json" } });
        }),
      );

    it("keeps what the other turn read, and counts the rest as not known rather than gone or done", async () => {
      serving("succeeded", { on: true });

      const read = await jobsOf("h1", ids);

      expect(read.jobs).toHaveLength(100);
      expect(read.unread).toHaveLength(51);
      expect(read.error).not.toBeNull();
      expect(progressOf(ids, read)).toMatchObject({ waiting: 0, succeeded: 100, unknown: 0, unread: 51 });
    });

    it("keeps what an earlier look read of the ones it cannot read now, and reads them again once it can", async () => {
      const failing = { on: false };
      serving("succeeded", failing);
      const first = await jobsOf("h1", ids);
      failing.on = true;

      const second = await jobsOf("h1", ids, first.jobs);

      expect(progressOf(ids, second)).toMatchObject({ succeeded: 151, unread: 0, unknown: 0, error: null });
      failing.on = false;
      expect(progressOf(ids, await jobsOf("h1", ids, second.jobs))).toMatchObject({ succeeded: 151, unread: 0 });
    });

    it("does not count every job as waiting when none could be read", async () => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 503 })),
      );

      const read = await jobsOf("h1", ["a", "b"]);

      expect(progressOf(["a", "b"], read)).toMatchObject({ waiting: 0, unread: 2, unknown: 0 });
      expect(progressOf(["a", "b"], read).error).not.toBeNull();
    });
  });
});
