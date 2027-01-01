import { describe, expect, it } from "vitest";
import { FIXTURE_LABEL, JOURNAL_LABEL, engineSocket, removeOwned } from "../checkpoint/owned-cleanup.mjs";

const PREFIX = "autoheal-app-proof-made-up";
const OWN = { prefix: PREFIX, containers: [`${PREFIX}-a`, `${PREFIX}-b`], volumes: [`${PREFIX}-one`] };
const journal = (name: string, member: string) => ({
  Name: name,
  Labels: { "autoheal.application-backup.record": JSON.stringify({ members: [{ name: member }] }) },
});

// An engine that asks nothing of Docker: what it holds, what was asked of it, and the removals it refuses.
function engineWith(refusing: string[] = [], listing = true) {
  const containers = new Set([...OWN.containers, "someone-elses-app"]);
  const fixtures = new Set([...OWN.volumes, "someone-elses-data"]);
  const journals = new Map([
    ["record-own", journal("record-own", `${PREFIX}-a`)],
    ["record-other", journal("record-other", "someone-elses-app")],
  ]);
  const asked: string[] = [];
  const refuse = (name: string) => {
    if (refusing.includes(name)) throw new Error("the engine refused");
  };
  const docker = {
    inspect: async (name: string) => (containers.has(name) ? { Name: name } : null),
    stop: async (name: string) => void asked.push(`stop ${name}`),
    removeStopped: async (name: string) => {
      asked.push(`remove ${name}`);
      refuse(name);
      containers.delete(name);
    },
    removeVolume: async (name: string) => {
      asked.push(`remove volume ${name}`);
      refuse(name);
      fixtures.delete(name);
      journals.delete(name);
    },
    volumes: async (label: string) => {
      if (!listing) throw new Error("the engine did not answer");
      if (label === JOURNAL_LABEL) return [...journals.values()];
      return label === FIXTURE_LABEL ? [...fixtures].map((Name) => ({ Name })) : [];
    },
  };
  return { docker, asked, left: () => [...containers, ...fixtures, ...journals.keys()].toSorted() };
}
const SOMEONE_ELSES = ["record-other", "someone-elses-app", "someone-elses-data"];

describe("the application runtime check's clean-up", () => {
  it("reaches the engine the docker command is pointed at, and refuses one it has no socket for", () => {
    expect(engineSocket({})).toBe("/var/run/docker.sock");
    expect(engineSocket({ DOCKER_HOST: "unix:///run/sandbox/docker.sock" })).toBe("/run/sandbox/docker.sock");
    expect(() => engineSocket({ DOCKER_HOST: "tcp://192.0.2.7:2376" })).toThrow("tcp://192.0.2.7:2376");
  });

  it("removes what the run made and the records naming it, asks about nothing else, and reports nothing left", async () => {
    const engine = engineWith();

    expect(await removeOwned(engine.docker, OWN)).toEqual([]);

    expect(engine.left()).toEqual(SOMEONE_ELSES);
    expect(engine.asked.filter((ask) => ask.includes("someone-elses") || ask.includes("record-other"))).toEqual([]);
  });

  it("names each thing a refused removal left, with the engine's reason, and still removes the rest", async () => {
    const engine = engineWith([`${PREFIX}-b`, `${PREFIX}-one`, "record-own"]);

    expect(await removeOwned(engine.docker, OWN)).toEqual([
      `container ${PREFIX}-b (the engine refused)`,
      `volume ${PREFIX}-one (the engine refused)`,
      "recovery record record-own (the engine refused)",
    ]);

    expect(engine.left()).toEqual([`${PREFIX}-b`, `${PREFIX}-one`, "record-own", ...SOMEONE_ELSES].toSorted());
  });

  // FIX-221: an engine that does not answer has not said a container is gone.
  describe("when a container cannot be looked at", () => {
    const TIMED_OUT = "the engine did not answer in time";
    // Looks that fail: the first of each container, the last, or every one.
    const failingLooks = (engine: ReturnType<typeof engineWith>, fails: (look: number) => boolean) => {
      const inspect = engine.docker.inspect;
      const looks = new Map<string, number>();
      engine.docker.inspect = async (name: string) => {
        const look = (looks.get(name) ?? 0) + 1;
        looks.set(name, look);
        if (fails(look)) throw new Error(TIMED_OUT);
        return inspect(name);
      };
    };

    it("still removes it when only the first look fails, and reports nothing left once it is seen to be gone", async () => {
      const engine = engineWith();
      failingLooks(engine, (look) => look === 1);

      expect(await removeOwned(engine.docker, OWN)).toEqual([]);
      expect(engine.left()).toEqual(SOMEONE_ELSES);
    });

    it("says it may remain, and why, when the last look fails, though its removal was asked for", async () => {
      const engine = engineWith();
      failingLooks(engine, (look) => look === 2);

      const left = await removeOwned(engine.docker, OWN);

      expect(left).toEqual(
        OWN.containers.map((name) => `container ${name} could not be looked at, so it may remain (${TIMED_OUT})`),
      );
      expect(engine.asked.filter((ask) => ask.includes("someone-elses"))).toEqual([]);
    });

    it("says nothing of one the engine plainly says is not there", async () => {
      const engine = engineWith();
      engine.docker.inspect = async () => null;

      expect(await removeOwned(engine.docker, OWN)).toEqual([]);
      expect(engine.asked.filter((ask) => ask.startsWith("remove ") && !ask.startsWith("remove volume"))).toEqual([]);
    });
  });

  it("says its volumes may remain when the engine cannot list them, removing none on a guess", async () => {
    const engine = engineWith([], false);

    const left = await removeOwned(engine.docker, OWN);

    expect(left).toEqual([`volumes could not be listed, so these may remain: ${PREFIX}-one`]);
    expect(engine.asked.filter((ask) => ask.startsWith("remove volume"))).toEqual([]);
  });
});
