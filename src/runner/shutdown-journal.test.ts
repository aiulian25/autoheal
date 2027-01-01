import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ClearingIncomplete, RecoveryNeeded, ShutdownJournal, type ShutdownRecord } from "./shutdown-journal.js";
import type { DockerVolume } from "./docker-client.js";
import { HOST_RUN_FOLLOW_WINDOW_MILLISECONDS, RUNNER_MESSAGES } from "../shared/constants.js";
const barrier = () => {
  let release!: () => void;
  return {
    promise: new Promise<void>((resolve) => {
      release = resolve;
    }),
    release: () => release(),
  };
};
const store = () => {
  const volumes = new Map<string, DockerVolume>();
  return {
    volumes: async () => [...volumes.values()],
    createVolume: async (Name: string, Labels: Record<string, string>) => {
      volumes.set(Name, { Name, Labels });
    },
    removeVolume: async (name: string) => {
      volumes.delete(name);
    },
  };
};
describe("shutdown write-ahead records", () => {
  it.each(["pull", "stop", "create", "start", "runCommand"])(
    "retains %s before mutation and blocks unsafe replay after reconstruction",
    async (phase) => {
      const storage = store();
      const journal = new ShutdownJournal(storage);
      const gate = barrier();
      const entered = barrier();
      const docker = journal.docker({
        [phase]: async (_id: string, _payload: object) => {
          entered.release();
          await gate.promise;
        },
      });
      const work = journal.run("job:synthetic:update", "app", () =>
        docker[phase]!("immutable-original-id", { Env: ["SYNTHETIC_SECRET"], command: "PRIVATE_COMMAND" }),
      );
      await entered.promise;
      const recovered = new ShutdownJournal(storage);
      const pending = await recovered.pending();
      expect(pending).toMatchObject([
        { operation: "job:synthetic:update", target: "app", phase, reference: "immutable-original-id" },
      ]);
      expect(JSON.stringify(pending)).not.toContain("SYNTHETIC_SECRET");
      expect(JSON.stringify(pending)).not.toContain("PRIVATE_COMMAND");
      await expect(recovered.assertClean()).rejects.toThrow("needs clearing before this runner can start");
      gate.release();
      await work;
      await recovered.assertClean();
      expect(await storage.volumes()).toEqual([]);
    },
  );
  it("never mutates if a phase cannot be persisted", async () => {
    const storage = store();
    let calls = 0;
    const journal = new ShutdownJournal({
      ...storage,
      createVolume: async (name, labels) => {
        if (JSON.parse(labels["autoheal.shutdown.record"]!).phase !== "admitted") throw new Error("disk unavailable");
        await storage.createVolume(name, labels);
      },
    });
    const docker = journal.docker({
      stop: async () => {
        calls++;
      },
    });
    await expect(journal.run("job:stop", "app", () => docker.stop())).rejects.toThrow("disk unavailable");
    expect(calls).toBe(0);
  });
  it("keeps an interrupted record if the operation throws and rejects malformed state", async () => {
    const storage = store();
    const journal = new ShutdownJournal(storage);
    await expect(
      journal.run("job:restore", "app", async () => {
        throw new Error("interrupted");
      }),
    ).rejects.toThrow();
    const refusal = await new ShutdownJournal(storage).assertClean().catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(RecoveryNeeded);
    expect((refusal as RecoveryNeeded).message).toContain("needs clearing before this runner can start");
    // What a person is shown to look at, record by record, rather than read out of the sentence.
    expect((refusal as RecoveryNeeded).records).toMatchObject([{ operation: "job:restore", target: "app", step: 0 }]);
    await storage.createVolume("bad", { "autoheal.shutdown.journal": "1", "autoheal.shutdown.record": "{}" });
    await expect(journal.pending()).rejects.toThrow();
  });
  it("hands running systemd jobs to restart reconciliation while retaining launch failures", async () => {
    const storage = store();
    const journal = new ShutdownJournal(storage);
    const started = barrier();
    const finish = barrier();
    const running = journal.run("host:host-job-1", "host", async () => {
      await journal.delegate("host-job-1");
      started.release();
      await finish.promise;
    });
    await started.promise;
    const recovered = new ShutdownJournal(storage);
    await recovered.assertClean();
    await recovered.hostLaunchesSettled();
    expect([...(await recovered.handedOver())]).toEqual(["host-job-1"]);
    await expect(recovered.reconcileHostRuns([])).rejects.toThrow("status files are unavailable");
    const result = finish.promise.then(() => ({ succeeded: true, outcome: "done", output: null }));
    await recovered.reconcileHostRuns([{ jobId: "host-job-1", result }]);
    finish.release();
    await running;
    // Ended on record: nothing is owed to it any more, whatever its log still says.
    expect([...(await new ShutdownJournal(storage).handedOver())]).toEqual([]);
  });
  it("retains a finished tombstone on cleanup failure without hiding the operation result", async () => {
    const storage = store();
    const journal = new ShutdownJournal({
      ...storage,
      removeVolume: async () => {
        throw new Error("cleanup unavailable");
      },
    });
    expect(await journal.run("job:start", "app", async () => 42)).toBe(42);
    expect(await journal.pending()).toEqual([]);
    await new ShutdownJournal(storage).assertClean();
    expect((await storage.volumes()).length).toBeGreaterThan(0);
  });

  it("clears a reboot's record and removes its helper at the next start, booted again or not", async () => {
    const storage = store();
    const removed: string[] = [];
    const engine = { ...storage, remove: async (name: string) => void removed.push(name) };
    const journal = new ShutdownJournal(engine);
    const entered = barrier();
    const docker = journal.docker({
      start: async (_name: string) => {
        entered.release();
        // The reboot ends the runner here, before it can note the hand-over to systemd.
        await new Promise(() => undefined);
      },
    });
    void journal.run("host:job-1", "", () => docker.start!("autoheal-helper-job-1"), { reboot: true });
    await entered.promise;

    const next = new ShutdownJournal(engine);
    await next.settleReboots();
    await next.assertClean();
    expect(removed).toEqual(["autoheal-helper-job-1"]);
    expect(await storage.volumes()).toEqual([]);
  });

  it("lets a runner start past a reboot handed to systemd, whose run is never followed again", async () => {
    const storage = store();
    const journal = new ShutdownJournal(storage);
    const handedOver = barrier();
    void journal.run(
      "host:job-3",
      "",
      async () => {
        await journal.delegate("job-3");
        handedOver.release();
        await new Promise(() => undefined);
      },
      { reboot: true },
    );
    await handedOver.promise;

    const next = new ShutdownJournal(storage);
    await next.settleReboots();
    await next.assertClean();
    await next.reconcileHostRuns([]);
    expect(await storage.volumes()).toEqual([]);
  });

  it("clears a reboot's record that a runner up to 1.5.3 left on a host reached over SSH, with no boot", async () => {
    const storage = store();
    const id = randomUUID();
    const record = { version: 1, id, operation: "host:job-4", target: "", at: 1, bootId: null };
    const labels = (step: number, phase: string, reference: string | null) => ({
      "autoheal.shutdown.journal": "1",
      "autoheal.shutdown.record": JSON.stringify({ ...record, step, phase, reference }),
    });
    await storage.createVolume(`autoheal-shutdown-${id}-0`, labels(0, "admitted", null));
    await storage.createVolume(`autoheal-shutdown-${id}-1`, labels(1, "delegated", "job-4"));

    const journal = new ShutdownJournal(storage);
    await journal.settleReboots();
    await journal.assertClean();
    await journal.reconcileHostRuns([]);
    expect(await storage.volumes()).toEqual([]);
  });

  it("leaves any other interrupted host job for a person", async () => {
    const storage = store();
    const journal = new ShutdownJournal(storage);
    const entered = barrier();
    const docker = journal.docker({
      start: async (_name: string) => {
        entered.release();
        await new Promise(() => undefined);
      },
    });
    void journal.run("host:job-2", "", () => docker.start!("autoheal-helper-job-2"));
    await entered.promise;
    const next = new ShutdownJournal(storage);
    await next.settleReboots();
    await expect(next.assertClean()).rejects.toThrow("needs clearing before this runner can start");
  });

  describe("a package run handed to systemd that never said how it ended", () => {
    const HANDED_AT = Date.UTC(2026, 10, 15, 8, 0);
    // Handed over, then the runner went: its record is left delegated, dated when it was handed over.
    const handOver = async (storage: ReturnType<typeof store>) => {
      const journal = new ShutdownJournal(storage, { clock: () => HANDED_AT });
      const delegated = barrier();
      void journal.run("host:job-3", "", async () => {
        await journal.delegate("job-3");
        delegated.release();
        await new Promise(() => undefined);
      });
      await delegated.promise;
    };
    const after = (storage: ReturnType<typeof store>, milliseconds: number) =>
      new ShutdownJournal(storage, { clock: () => HANDED_AT + milliseconds });

    it("waits within the window, while its run may still be read, and is no one's to clear yet", async () => {
      const storage = store();
      await handOver(storage);
      const soon = after(storage, HOST_RUN_FOLLOW_WINDOW_MILLISECONDS - 1);
      await soon.assertClean();
      expect(await soon.blocking()).toEqual([]);
      await expect(soon.reconcileHostRuns([])).rejects.toThrow("status files are unavailable");
    });

    it("needs clearing past the window, when nothing can say how it ended, and is cleared by a person", async () => {
      const storage = store();
      await handOver(storage);
      const past = after(storage, HOST_RUN_FOLLOW_WINDOW_MILLISECONDS);
      // The start still reaches its runs: one that can still be read is followed, however long ago it was handed over.
      await past.assertClean();
      await past.reconcileHostRuns([{ jobId: "job-3", result: new Promise(() => undefined) }]);
      await expect(past.reconcileHostRuns([])).rejects.toThrow(
        "1 unfinished operation needs clearing before this runner can start: host:job-3",
      );
      expect(await past.blocking()).toMatchObject([{ operation: "host:job-3", phase: "delegated" }]);
      expect(await past.clearBlocking(await past.blocking())).toHaveLength(1);
      expect(await storage.volumes()).toEqual([]);
      await past.reconcileHostRuns([]);
    });

    it("names the way past it where the runner is: its recover command, or the host's page over SSH", async () => {
      const storage = store();
      await handOver(storage);
      const window = HOST_RUN_FOLLOW_WINDOW_MILLISECONDS;
      await expect(after(storage, window).reconcileHostRuns([])).rejects.toThrow(RUNNER_MESSAGES.clearWithRecover);
      const overSsh = new ShutdownJournal(storage, {
        clock: () => HANDED_AT + window,
        wayOut: RUNNER_MESSAGES.clearOnHostPage,
      });
      await expect(overSsh.reconcileHostRuns([])).rejects.toThrow(RUNNER_MESSAGES.clearOnHostPage);
    });
  });

  describe("an action interrupted before it changed anything", () => {
    const interrupted = (storage: ReturnType<typeof store>, operation: string) => {
      void new ShutdownJournal(storage).run(operation, "app", () => new Promise(() => undefined));
    };
    const settled = async (storage: ReturnType<typeof store>) => {
      await new Promise((resolve) => setImmediate(resolve));
      const next = new ShutdownJournal(storage);
      await next.settleUntouched();
      return next;
    };

    it.each(["start", "stop", "restart", "pause", "unpause", "update"])("clears a %s by itself", async (action) => {
      const storage = store();
      interrupted(storage, `job:job-1:${action}`);
      await (await settled(storage)).assertClean();
      expect(await storage.volumes()).toEqual([]);
    });

    it.each(["job:job-1:edit", "job:job-1:deploy", "job:job-1:stack_up", "host:job-1", "healing:restart", "file:r"])(
      "leaves %s for a person, as it may change a host where no note sees it",
      async (operation) => {
        const storage = store();
        interrupted(storage, operation);
        await expect((await settled(storage)).assertClean()).rejects.toThrow(
          "needs clearing before this runner can start",
        );
      },
    );

    it("leaves one that had already asked Docker for a change", async () => {
      const storage = store();
      const journal = new ShutdownJournal(storage);
      const docker = journal.docker({ pull: (_image: string) => new Promise(() => undefined) });
      void journal.run("job:job-1:update", "app", () => docker.pull!("redis"));
      await expect((await settled(storage)).assertClean()).rejects.toThrow(
        "needs clearing before this runner can start",
      );
    });
  });

  // FIX-238: a person clears what they were shown, and nothing else.
  describe("clearing what a person was shown", () => {
    const install = (storage: ReturnType<typeof store>, at: number) => {
      const journal = new ShutdownJournal(storage, { clock: () => at });
      const docker = journal.docker({ pull: (_image: string) => new Promise(() => undefined) });
      void journal.run("job:job-7:install", "wiki", () => docker.pull!("wiki"));
    };
    const handOver = async (storage: ReturnType<typeof store>, at: number) => {
      const journal = new ShutdownJournal(storage, { clock: () => at });
      let handed!: () => void;
      const done = new Promise<void>((resolve) => (handed = resolve));
      void journal.run("host:job-8", "", async () => {
        await journal.delegate("job-8");
        handed();
        await new Promise(() => undefined);
      });
      await done;
    };
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const at = (storage: ReturnType<typeof store>, moment: number) =>
      new ShutdownJournal(storage, { clock: () => moment });
    const START = Date.UTC(2026, 11, 31, 8, 0);

    it("clears only what was listed, though a hand-over crossed its limit between the listing and the clearing", async () => {
      const storage = store();
      install(storage, START);
      await handOver(storage, START);
      await settle();
      const listed = await at(storage, START + HOST_RUN_FOLLOW_WINDOW_MILLISECONDS - 1).blocking();
      expect(listed.map(({ operation }) => operation)).toEqual(["job:job-7:install"]);

      const later = at(storage, START + HOST_RUN_FOLLOW_WINDOW_MILLISECONDS);
      expect(await later.clearBlocking(listed)).toMatchObject([{ operation: "job:job-7:install" }]);

      expect((await later.blocking()).map(({ operation }) => operation)).toEqual(["host:job-8"]);
      // Listed once past its limit, it is cleared like any other.
      expect(await later.clearBlocking(await later.blocking())).toMatchObject([{ operation: "host:job-8" }]);
      expect(await later.blocking()).toEqual([]);
    });

    it("leaves a record that came up after the listing", async () => {
      const storage = store();
      install(storage, START);
      await settle();
      const listed = await at(storage, START).blocking();
      const another = new ShutdownJournal(storage);
      void another.run("job:job-9:edit", "db", () => new Promise(() => undefined));
      await settle();

      expect(await at(storage, START).clearBlocking(listed)).toHaveLength(1);

      expect((await at(storage, START).blocking()).map(({ operation }) => operation)).toEqual(["job:job-9:edit"]);
    });

    it.each([
      ["moved on a step", (shown: ShutdownRecord) => ({ ...shown, step: shown.step - 1 })],
      ["shown with another target", (shown: ShutdownRecord) => ({ ...shown, target: "other" })],
      ["shown as another operation", (shown: ShutdownRecord) => ({ ...shown, operation: "job:job-7:update" })],
      ["gone, or never there", (shown: ShutdownRecord) => ({ ...shown, id: randomUUID() })],
    ])("clears nothing where a record shown has %s, and says to look again", async (_what, as) => {
      const storage = store();
      install(storage, START);
      await settle();
      const [shown] = await at(storage, START).blocking();
      const before = await storage.volumes();

      await expect(at(storage, START).clearBlocking([as(shown!)])).rejects.toThrow(RUNNER_MESSAGES.recoveryChanged);

      expect(await storage.volumes()).toEqual(before);
    });

    // An action that had stepped on to Docker before it was cut short: its first record and the one after it.
    const twoSteps = async () => {
      const storage = store();
      const journal = new ShutdownJournal(storage);
      const docker = journal.docker({ pull: (_image: string) => new Promise(() => undefined) });
      void journal.run("job:job-1:update", "app", () => docker.pull!("redis"));
      await settle();
      return storage;
    };
    const failingRemoval = (storage: ReturnType<typeof store>, which: (name: string) => boolean) => ({
      ...storage,
      removeVolume: async (name: string) => {
        if (which(name)) throw new Error("volume is in use");
        return storage.removeVolume(name);
      },
    });

    it.each([
      ["its first record", (name: string) => name.endsWith("-0")],
      ["the one after it", (name: string) => name.endsWith("-1")],
    ])(
      "never leaves an untouched-looking record for a restart to discard when removing %s fails",
      async (_which, which) => {
        const storage = await twoSteps();
        const journal = new ShutdownJournal(failingRemoval(storage, which));
        const shown = await journal.blocking();
        expect(shown).toMatchObject([{ operation: "job:job-1:update", step: 1 }]);

        const stopped = await journal.clearBlocking(shown).catch((error: unknown) => error);

        expect(stopped).toBeInstanceOf(ClearingIncomplete);
        expect((stopped as ClearingIncomplete).cleared).toMatchObject([{ operation: "job:job-1:update" }]);
        // What is left reads as done: nothing for a start to take as untouched and settle by itself, nothing blocking.
        const next = new ShutdownJournal(storage);
        expect(await next.pending()).toEqual([]);
        await next.settleUntouched();
        await next.assertClean();
      },
    );

    it("clears nothing, and keeps the record as it was, where its end cannot be written down", async () => {
      const storage = await twoSteps();
      const before = await storage.volumes();
      const refusing = { ...storage, createVolume: async () => Promise.reject(new Error("no space left on device")) };
      const journal = new ShutdownJournal(refusing);

      const stopped = await journal.clearBlocking(await journal.blocking()).catch((error: unknown) => error);

      expect(stopped).toBeInstanceOf(ClearingIncomplete);
      expect((stopped as ClearingIncomplete).cleared).toEqual([]);
      expect(await storage.volumes()).toEqual(before);
      await expect(new ShutdownJournal(storage).assertClean()).rejects.toThrow("needs clearing");
    });
  });
});
