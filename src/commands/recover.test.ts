import { describe, expect, it } from "vitest";
import { recoveryJournal, runRecover } from "./recover.js";
import { EXIT_FAILURE, EXIT_SUCCESS } from "../shared/constants.js";
import { ShutdownJournal, type ShutdownRecord } from "../runner/shutdown-journal.js";
import type { DockerVolume } from "../runner/docker-client.js";
import { DEFAULT_DOCKER_SOCKET_PATH, HOST_RUN_FOLLOW_WINDOW_MILLISECONDS } from "../shared/constants.js";

const record = (change: Partial<ShutdownRecord> = {}): ShutdownRecord => ({
  version: 1,
  id: "24225df3-1f68-403a-9821-634f47efbe17",
  operation: "job:bb98afa4-fd27-4a98-9b19-efd85b976154:install",
  target: "adult-media-manager",
  step: 10,
  phase: "remove",
  reference: "autoheal-terminal-c6af53f0",
  at: Date.UTC(2026, 10, 3, 18, 20),
  ...change,
});

/** A journal holding what the runner will not step over, which clearing lets go of. */
function journalWith(blocking: ShutdownRecord[]) {
  const state = { blocking, cleared: 0 };
  return {
    state,
    journal: {
      blocking: async () => state.blocking,
      clearBlocking: async (shown: readonly { id: string }[]) => {
        state.cleared += 1;
        const gone = state.blocking.filter(({ id }) => shown.some((record) => record.id === id));
        state.blocking = state.blocking.filter((record) => !gone.includes(record));
        return gone;
      },
    },
  };
}
const said = () => {
  const lines: string[] = [];
  return { lines, output: { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) } };
};

describe("which engine's records it reads and clears", () => {
  const OTHER_SOCKET = "/run/user/1000/docker.sock";
  // Two engines, each with an interrupted operation of its own; connecting names which, and never a real one.
  const engines = () => {
    const stores = new Map<string, Map<string, DockerVolume>>();
    const connect = (socketPath: string) => {
      const volumes = stores.get(socketPath);
      if (volumes === undefined) throw new Error(`no engine at ${socketPath} in this test`);
      return {
        volumes: async () => [...volumes.values()],
        createVolume: async (Name: string, Labels: Record<string, string>) => void volumes.set(Name, { Name, Labels }),
        removeVolume: async (name: string) => void volumes.delete(name),
      };
    };
    return { stores, connect };
  };
  const interrupted = async (journal: ShutdownJournal, target: string) => {
    let begun!: () => void;
    const running = new Promise<void>((resolve) => (begun = resolve));
    void journal.run(`job:${target}:remove`, target, async () => {
      begun();
      await new Promise(() => undefined);
    });
    await running;
  };

  it("uses the engine DOCKER_SOCKET_PATH names, and leaves the usual one's records alone", async () => {
    const { stores, connect } = engines();
    stores.set(DEFAULT_DOCKER_SOCKET_PATH, new Map());
    stores.set(OTHER_SOCKET, new Map());
    await interrupted(new ShutdownJournal(connect(DEFAULT_DOCKER_SOCKET_PATH)), "on-the-usual-engine");
    await interrupted(new ShutdownJournal(connect(OTHER_SOCKET)), "on-the-runners-engine");
    const usualBefore = [...stores.get(DEFAULT_DOCKER_SOCKET_PATH)!.keys()];
    const { lines, output } = said();

    const code = await runRecover(["--clear"], output, recoveryJournal({ DOCKER_SOCKET_PATH: OTHER_SOCKET }, connect));

    expect(code).toBe(EXIT_SUCCESS);
    expect(lines.join("\n")).toContain("on-the-runners-engine");
    expect(lines.join("\n")).not.toContain("on-the-usual-engine");
    expect([...stores.get(OTHER_SOCKET)!.keys()]).toEqual([]);
    expect([...stores.get(DEFAULT_DOCKER_SOCKET_PATH)!.keys()]).toEqual(usualBefore);
  });

  it("uses Docker's usual socket where the runner names none", async () => {
    const { stores, connect } = engines();
    stores.set(DEFAULT_DOCKER_SOCKET_PATH, new Map());
    await interrupted(new ShutdownJournal(connect(DEFAULT_DOCKER_SOCKET_PATH)), "on-the-usual-engine");
    const { lines, output } = said();

    expect(await runRecover([], output, recoveryJournal({}, connect))).toBe(EXIT_SUCCESS);
    expect(lines.join("\n")).toContain("on-the-usual-engine");
  });
});

describe("the way past a runner that will not start", () => {
  it("lists and clears a package run handed to systemd long enough ago that it can no longer be followed", async () => {
    const volumes = new Map<string, DockerVolume>();
    const store = {
      volumes: async () => [...volumes.values()],
      createVolume: async (Name: string, Labels: Record<string, string>) => void volumes.set(Name, { Name, Labels }),
      removeVolume: async (name: string) => void volumes.delete(name),
    };
    const handedAt = Date.UTC(2026, 10, 15, 8, 0);
    const handing = new ShutdownJournal(store, { clock: () => handedAt });
    let delegated!: () => void;
    const handedOver = new Promise<void>((resolve) => (delegated = resolve));
    void handing.run("host:job-4", "", async () => {
      await handing.delegate("job-4");
      delegated();
      await new Promise(() => undefined);
    });
    await handedOver;
    const journal = new ShutdownJournal(store, { clock: () => handedAt + HOST_RUN_FOLLOW_WINDOW_MILLISECONDS });
    const { lines, output } = said();

    expect(await runRecover(["--clear"], output, journal)).toBe(EXIT_SUCCESS);
    expect(lines[0]).toMatch(/^host:job-4 \(step 1, 2026-11-15 08:00\)$/);
    expect(lines.at(-1)).toContain("1 unfinished operation cleared");
    expect(volumes.size).toBe(0);
  });

  // FIX-238: what it prints is what it clears, though more comes to hold the runner back in between.
  it("clears only the operations it listed, where a hand-over passes its limit between listing and clearing", async () => {
    const volumes = new Map<string, DockerVolume>();
    const store = {
      volumes: async () => [...volumes.values()],
      createVolume: async (Name: string, Labels: Record<string, string>) => void volumes.set(Name, { Name, Labels }),
      removeVolume: async (name: string) => void volumes.delete(name),
    };
    const start = Date.UTC(2026, 11, 31, 8, 0);
    const handing = new ShutdownJournal(store, { clock: () => start });
    let delegated!: () => void;
    const handedOver = new Promise<void>((resolve) => (delegated = resolve));
    void handing.run("host:job-4", "", async () => {
      await handing.delegate("job-4");
      delegated();
      await new Promise(() => undefined);
    });
    await handedOver;
    void handing.run("job:job-6:edit", "wiki", () => new Promise(() => undefined));
    await new Promise((resolve) => setImmediate(resolve));
    // The first look is a moment before the hand-over's limit; every one after, past it.
    let looks = 0;
    const clock = () => start + HOST_RUN_FOLLOW_WINDOW_MILLISECONDS - ((looks += 1) === 1 ? 1 : 0);
    const { lines, output } = said();

    expect(await runRecover(["--clear"], output, new ShutdownJournal(store, { clock }))).toBe(EXIT_SUCCESS);

    expect(lines.filter((line) => line.includes("(step"))).toHaveLength(1);
    expect(lines.at(-1)).toContain("1 unfinished operation cleared");
    const left = await new ShutdownJournal(store, {
      clock: () => start + HOST_RUN_FOLLOW_WINDOW_MILLISECONDS,
    }).blocking();
    expect(left.map(({ operation }) => operation)).toEqual(["host:job-4"]);
  });

  it("says what holds it back, in words rather than a dump, and changes nothing", async () => {
    const { journal, state } = journalWith([
      record(),
      record({
        id: "05d9e759-d637-44d0-8ef2-b288eb3d2cb4",
        operation: "job:29efb614:remove_images",
        target: "",
        step: 1,
      }),
    ]);
    const { lines, output } = said();

    expect(await runRecover([], output, journal)).toBe(EXIT_SUCCESS);

    expect(lines[0]).toContain("install on adult-media-manager (step 10, 2026-11-03 18:20)");
    expect(lines[1]).toContain("remove_images (step 1,");
    expect(lines.join("\n")).not.toContain('"version"');
    expect(state.cleared).toBe(0);
    expect(state.blocking).toHaveLength(2);
  });

  it("tells the person how to let the runner start, without doing it for them", async () => {
    const { journal } = journalWith([record()]);
    const { lines, output } = said();

    await runRecover([], output, journal);

    expect(lines.at(-1)).toContain("--clear");
    expect(lines.at(-1)).toContain("Nothing is undone or retried");
  });

  it("clears only when asked, and says how many it let go of", async () => {
    const { journal, state } = journalWith([record(), record({ id: "f51ec05d-0afd-41f0-a4ab-2b022ad47015", step: 1 })]);
    const { lines, output } = said();

    expect(await runRecover(["--clear"], output, journal)).toBe(EXIT_SUCCESS);

    expect(state.cleared).toBe(1);
    expect(state.blocking).toEqual([]);
    expect(lines.at(-1)).toContain("2 unfinished operations cleared");
  });

  it("says plainly when nothing holds it back", async () => {
    const { journal } = journalWith([]);
    const { lines, output } = said();

    expect(await runRecover(["--clear"], output, journal)).toBe(EXIT_SUCCESS);

    expect(lines).toEqual(["Nothing is unfinished here: the runner is not held back by its journal."]);
  });

  it("reports a journal it cannot read rather than pretending it is clear", async () => {
    const journal = {
      blocking: async () => {
        throw new Error("Cannot connect to the Docker daemon");
      },
      clearBlocking: async () => [],
    };
    const { lines, output } = said();

    expect(await runRecover([], output, journal)).toBe(EXIT_FAILURE);
    expect(lines[0]).toContain("Cannot connect to the Docker daemon");
  });
});
