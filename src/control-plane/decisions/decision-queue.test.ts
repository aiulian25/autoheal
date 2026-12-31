import { describe, expect, it } from "vitest";
import { DecisionQueue } from "./decision-queue.js";

const deferred = () => {
  let resolve!: (value: string) => void;
  const promise = new Promise<string>((done) => (resolve = done));
  return { promise, resolve };
};

const abortable = (gate: Promise<string>, signal: AbortSignal) =>
  new Promise<string>((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason));
    void gate.then(resolve);
  });

describe("DecisionQueue", () => {
  it("takes another host's live work before more of the host it just served", async () => {
    const queue = new DecisionQueue();
    const first = deferred();
    const order: string[] = [];
    const work = (name: string) => async () => {
      order.push(name);
      return name;
    };
    const asked = [
      queue.enqueue(
        "live",
        async () => {
          order.push("a1");
          return first.promise;
        },
        { owner: "a" },
      ),
      queue.enqueue("live", work("a2"), { owner: "a" }),
      queue.enqueue("live", work("a3"), { owner: "a" }),
      queue.enqueue("live", work("b1"), { owner: "b" }),
    ];

    first.resolve("a1");
    await Promise.all(asked);

    expect(order).toEqual(["a1", "b1", "a2", "a3"]);
  });

  it("lets go at once of waiting work its runner gave up on, and never runs it", async () => {
    const queue = new DecisionQueue();
    const first = deferred();
    const gone = new AbortController();
    let ran = false;
    const running = queue.enqueue("live", () => first.promise, { owner: "a" });
    const abandoned = queue.enqueue(
      "live",
      async () => {
        ran = true;
        return "late";
      },
      { owner: "a", signal: gone.signal },
    );
    expect(queue.pending).toBe(1);

    gone.abort(new Error("runner gone"));

    expect(queue.pending).toBe(0);
    await expect(abandoned).rejects.toThrow("runner gone");
    first.resolve("done");
    await running;
    expect(ran).toBe(false);
  });

  it("cancels queued work and isolates late completion from the resumed queue", async () => {
    const queue = new DecisionQueue();
    const old = deferred();
    const fresh = deferred();
    const running = queue.enqueue("live", () => old.promise);
    const queued = queue.enqueue("replay", async () => "must not run");
    queue.cancelAll();
    await expect(running).rejects.toThrow("restore_maintenance");
    await expect(queued).rejects.toThrow("restore_maintenance");
    await expect(queue.enqueue("live", async () => "paused")).rejects.toThrow("restore_maintenance");
    queue.resume();
    const next = queue.enqueue("live", () => fresh.promise);
    old.resolve("late");
    await Promise.resolve();
    await Promise.resolve();
    fresh.resolve("fresh");
    expect(await next).toBe("fresh");
  });

  describe("a replay stopped for live work", () => {
    // A replay that waits until it is stopped; started again, it would finish at once.
    const startedReplay = async (queue: DecisionQueue, signal?: AbortSignal) => {
      const starts = { count: 0 };
      const replay = queue.enqueue(
        "replay",
        (stop) => {
          starts.count += 1;
          return starts.count === 1 ? abortable(deferred().promise, stop) : Promise.resolve("ran again");
        },
        { signal },
      );
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { replay, starts };
    };

    it("is never run again once a cancellation took it before its stop was heard", async () => {
      const queue = new DecisionQueue();
      const { replay, starts } = await startedReplay(queue);
      const live = queue.enqueue("live", async () => "live");
      queue.cancelAll();

      await expect(replay).rejects.toThrow("restore_maintenance");
      await expect(live).rejects.toThrow("restore_maintenance");
      expect(queue.pending).toBe(0);
      queue.resume();
      expect(await queue.enqueue("live", async () => "fresh")).toBe("fresh");
      expect(starts.count).toBe(1);
      expect(queue.pending).toBe(0);
    });

    it("is not run again for whoever stopped waiting for it while it ran", async () => {
      const queue = new DecisionQueue();
      const gone = new AbortController();
      const { replay, starts } = await startedReplay(queue, gone.signal);
      gone.abort(new Error("runner gone"));

      expect(await queue.enqueue("live", async () => "live")).toBe("live");
      await expect(replay).rejects.toThrow("runner gone");
      expect(starts.count).toBe(1);
      expect(queue.pending).toBe(0);
    });
  });

  it("runs one job at a time", async () => {
    const queue = new DecisionQueue();
    let running = 0;
    let mostAtOnce = 0;
    const job = async () => {
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return "done";
    };
    await Promise.all([queue.enqueue("live", job), queue.enqueue("live", job), queue.enqueue("replay", job)]);
    expect(mostAtOnce).toBe(1);
  });

  it("stops a running replay for a live incident and re-runs it afterwards", async () => {
    const queue = new DecisionQueue();
    const finished: string[] = [];
    let replayStarts = 0;
    const replayGate = deferred();
    const replay = queue
      .enqueue("replay", (signal) => {
        replayStarts += 1;
        return replayStarts === 1 ? abortable(replayGate.promise, signal) : Promise.resolve("replay");
      })
      .then((value) => finished.push(value));
    const secondReplay = queue.enqueue("replay", async () => "second replay").then((value) => finished.push(value));
    await new Promise((resolve) => setTimeout(resolve, 1));
    const live = queue.enqueue("live", async () => "live").then((value) => finished.push(value));
    await Promise.all([replay, secondReplay, live]);
    expect(finished).toEqual(["live", "replay", "second replay"]);
    expect(replayStarts).toBe(2);
  });

  it("lets a failing job fail alone", async () => {
    const queue = new DecisionQueue();
    const failing = queue.enqueue("live", async () => {
      throw new Error("model crashed");
    });
    const healthy = queue.enqueue("live", async () => "fine");
    await expect(failing).rejects.toThrow("model crashed");
    await expect(healthy).resolves.toBe("fine");
  });
});
