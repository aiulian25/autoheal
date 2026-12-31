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
    expect(progressOf(["a", "b"], undefined)).toEqual({ waiting: 2, succeeded: 0, failed: [], unknown: 0 });
    expect(progressOf(["a", "b", "c"], [job("a", "succeeded"), job("b", "delivered"), job("x", "failed")])).toEqual({
      waiting: 1,
      succeeded: 1,
      failed: [],
      unknown: 1,
    });
    const ended = progressOf(["a", "b", "c"], [job("a", "succeeded"), job("b", "failed"), job("c", "expired")]);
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
});
