import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { guardStateFixture } from "../../test/support/guard-state.js";
import { ResultJournal, type ResultKind, type ResultReport } from "./result-journal.js";
import { Decider } from "./decider.js";
import { ControlPlaneClient, ControlPlaneError, refusedForGood } from "./control-plane-client.js";
import { ApprovedWork, type ApprovedWorkDependencies } from "./approved-work.js";
import type { IncidentSubmission, Outcome } from "../shared/protocol.js";
import { JOB_OUTCOMES } from "../shared/constants.js";

const outcome: Outcome = { outcome: "Restarted app.", verdict: "restarted", executed: true };
const submission: IncidentSubmission = {
  detectedAt: 1,
  report: {
    containerName: "app",
    image: "app:1",
    trigger: "die",
    stateSummary: "exited",
    healthOutputs: [],
    knownContainers: ["app"],
    protectedContainers: [],
    logs: "redacted",
  },
};
const kinds: ResultKind[] = ["incident", "handled", "work", "job"];
const reportFor = (kind: ResultKind, id: string): ResultReport =>
  kind === "job"
    ? { kind, id, result: { succeeded: true, outcome: "done", output: null } }
    : kind === "handled"
      ? {
          kind,
          id,
          result: {
            ...submission,
            resultId: id,
            decision: { action: "restart", target: "app", diagnosis: "crashed" },
            result: outcome,
          },
        }
      : { kind, id, result: outcome };

describe("durable action results", () => {
  it.each(kinds)("replays only the %s report after a response is lost and the runner restarts", async (kind) => {
    const { store, volumes } = guardStateFixture();
    const journal = await ResultJournal.open(store);
    const id = randomUUID();
    let executions = 0;
    if (await journal.reserve(kind, id)) executions++;
    await journal.complete(reportFor(kind, id));
    const accepted = new Map();
    const send = vi.fn(async (report: ResultReport) => {
      accepted.set(`${report.kind}:${report.id}`, report);
      if (send.mock.calls.length === 1) throw new Error("response lost after commit");
    });
    await journal.flush(kinds, send);
    const restarted = await ResultJournal.open(store);
    if (await restarted.reserve(kind, id)) executions++;
    await restarted.flush(kinds, send);
    expect(executions).toBe(1);
    expect(accepted.size).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    expect((await ResultJournal.open(store)).count(kinds)).toBe(0);
    expect(volumes.size).toBe(1);
  });

  it("drops a result the control plane refuses for good, and keeps one refused for now", async () => {
    const { store } = guardStateFixture();
    const journal = await ResultJournal.open(store);
    const [finished, busy] = [randomUUID(), randomUUID()];
    for (const id of [finished, busy]) {
      await journal.reserve("job", id);
      await journal.complete(reportFor("job", id));
    }
    // A job already over, as a runner that re-follows an old package run reports it; and a moment of rate limiting.
    const send = vi.fn(async (report: ResultReport) => {
      throw new ControlPlaneError(report.id === finished ? 404 : 429, "{}");
    });
    await journal.flush(kinds, send, refusedForGood);
    expect(journal.count(kinds)).toBe(1);

    const restarted = await ResultJournal.open(store);
    await restarted.flush(kinds, send, refusedForGood);
    expect(send.mock.calls.slice(2).map(([report]) => report.id)).toEqual([busy]);
  });

  it("fails closed on capacity, interruption, corrupt storage and publication errors", async () => {
    const f = guardStateFixture();
    const journal = await ResultJournal.open(f.store, 1);
    await journal.reserve("job", "first");
    await expect(journal.reserve("job", "second")).rejects.toThrow("full");
    const restarted = await ResultJournal.open(f.store, 1);
    expect(await restarted.reserve("job", "first")).toBe(false);
    await expect(restarted.complete(reportFor("job", "first"))).rejects.toThrow("reconciliation");
    expect(restarted.count(kinds)).toBe(1);
    f.store.createVolume = async () => {
      throw new Error("disk full");
    };
    await expect(ResultJournal.open(f.store)).rejects.toThrow("unavailable");
    f.volumes.values().next().value!.Labels!["autoheal.result.record"] = "corrupt";
    await expect(ResultJournal.open(f.store)).rejects.toThrow("corrupt");
  });

  it("says Docker could not be read, not that the journal is damaged, when Docker is not up yet", async () => {
    const f = guardStateFixture();
    const notUp = Object.assign(new Error("connect ECONNREFUSED /var/run/docker.sock"), { code: "ECONNREFUSED" });
    const opening = ResultJournal.open({
      ...f.store,
      volumes: async () => {
        throw notUp;
      },
    });
    await expect(opening).rejects.toThrow(/from Docker \(connect ECONNREFUSED/);
    await expect(opening).rejects.not.toThrow("corrupt");
    await expect(ResultJournal.open(f.store)).resolves.toBeInstanceOf(ResultJournal);
  });

  it("retains an acknowledged report if local acknowledgement persistence fails", async () => {
    const f = guardStateFixture();
    const journal = await ResultJournal.open(f.store);
    await journal.reserve("job", "first");
    await journal.complete(reportFor("job", "first"));
    f.store.createVolume = async () => {
      throw new Error("disk full");
    };
    await expect(journal.flush(kinds, async () => {})).rejects.toThrow("persistence failed");
    const restarted = await ResultJournal.open({
      ...f.store,
      createVolume: async (Name, Labels) => {
        f.volumes.set(Name, { Name, Labels });
      },
    });
    expect(restarted.count(kinds)).toBe(1);
    const send = vi.fn(async () => {});
    await restarted.flush(kinds, send);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([null, randomUUID()])(
    "recovers Decider delivery with incident ID %s without repeating the action",
    async (incidentId) => {
      const f = guardStateFixture();
      const client = new ControlPlaneClient({ url: "https://unused.test", token: "unused", pin: null });
      let online = false;
      const send = vi.fn(async () => {
        if (!online) throw new Error("offline");
      });
      client.reportOutcome = send;
      client.submitHandled = send;
      const first = new Decider(client, () => null, undefined, await ResultJournal.open(f.store));
      const decided = {
        incidentId,
        decision: { action: "restart" as const, target: "app", diagnosis: "crashed" },
        decidedBy: "model" as const,
      };
      await first.prepareOutcome(submission, decided);
      await first.recordOutcome(submission, decided, outcome);
      await first.flushOutbox();
      online = true;
      const restored = new Decider(client, () => null, undefined, await ResultJournal.open(f.store));
      await restored.flushOutbox();
      expect(restored.pendingHandled).toBe(0);
      expect(send.mock.calls.length).toBeGreaterThan(1);
    },
  );

  it("saves approved outcomes before notifications and refuses execution when full", async () => {
    const f = guardStateFixture();
    const journal = await ResultJournal.open(f.store, 1);
    const run = vi.fn(async () => ({ succeeded: true, outcome: "done", output: null }));
    const dependencies: ApprovedWorkDependencies = {
      controlPlane: {
        startWork: async () => true,
        takeWork: async () => ({
          items: [],
          jobs: [{ id: "job", action: "start", containerName: "app", requestedBy: "admin", expiresAt: 100 }],
        }),
        reportWorkResult: async () => {},
        reportJobResult: async () => {
          throw new Error("offline");
        },
      },
      docker: { inspect: async () => null, containerNames: async () => new Set() },
      executor: { carryOut: async () => outcome },
      jobs: { run },
      hostJobs: { run, followable: async () => [] },
      notify: async () => {
        throw new Error("notification failed");
      },
      settings: { protectedContainers: new Set() },
    };
    const first = new ApprovedWork(dependencies, journal);
    await first.runOnce();
    await first.settled();
    const reportJobResult = vi.fn(async () => {});
    const restored = new ApprovedWork(
      { ...dependencies, controlPlane: { ...dependencies.controlPlane, reportJobResult } },
      await ResultJournal.open(f.store, 1),
    );
    await restored.flush();
    expect(reportJobResult).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    const full = await ResultJournal.open(f.store, 1);
    await full.reserve("job", "occupied");
    const blocked = new ApprovedWork(dependencies, full);
    await blocked.runOnce();
    await blocked.settled();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

it("keeps an entry of a kind a later version wrote, sends none of it, and blocks its container while unfinished", async () => {
  const RECORD = "autoheal.result.record";
  const { store, volumes } = guardStateFixture();
  const journal = await ResultJournal.open(store);
  const id = randomUUID();
  await journal.reserve("job", id, "app");
  await journal.complete(reportFor("job", id));
  const later = { id: "later-1", target: "web", kind: "rollout", report: null, step: 3 };
  const [volume] = [...volumes.values()];
  const record = JSON.parse(volume!.Labels![RECORD]!) as { entries: unknown[] };
  record.entries.push(later);
  volume!.Labels = { ...volume!.Labels, [RECORD]: JSON.stringify(record) };

  const reopened = await ResultJournal.open(store);
  const send = vi.fn(async () => undefined);
  await reopened.flush(kinds, send);

  expect(send).toHaveBeenCalledTimes(1);
  await expect(reopened.reserve("job", randomUUID(), "web")).rejects.toThrow("requires reconciliation");
  const saved = JSON.parse([...volumes.values()].at(-1)!.Labels![RECORD]!) as { entries: unknown[] };
  expect(saved.entries).toEqual([later]);
});

it("does not deliver a result while its durable publication is still pending", async () => {
  const f = guardStateFixture();
  const journal = await ResultJournal.open(f.store);
  await journal.reserve("job", "job");
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const create = f.store.createVolume;
  f.store.createVolume = async (name, labels) => {
    await barrier;
    await create(name, labels);
  };
  const saving = journal.complete(reportFor("job", "job"));
  await new Promise((resolve) => setImmediate(resolve));
  const send = vi.fn(async () => {});
  const sending = journal.flush(kinds, send);
  await new Promise((resolve) => setImmediate(resolve));
  expect(send).not.toHaveBeenCalled();
  release();
  await saving;
  await sending;
  expect(send).toHaveBeenCalledTimes(1);
});

it("retains an approved outcome despite a failed notification and retries it after restart", async () => {
  const f = guardStateFixture();
  const journal = await ResultJournal.open(f.store);
  const execute = vi.fn(async () => outcome);
  const reportWorkResult = vi.fn(async () => {});
  const deps: ApprovedWorkDependencies = {
    controlPlane: {
      startWork: async () => true,
      takeWork: async () => ({
        items: [
          {
            id: "work",
            incidentId: "incident",
            containerName: "app",
            action: "restart",
            target: "app",
            approvedBy: "admin",
            expiresAt: 100,
          },
        ],
        jobs: [],
      }),
      reportWorkResult,
      reportJobResult: async () => {},
    },
    docker: {
      inspect: async () => ({
        Id: "app",
        Name: "/app",
        Config: { Image: "app:1" },
        State: { Running: false, Status: "exited", ExitCode: 1 },
        HostConfig: { RestartPolicy: { Name: "no" } },
      }),
      containerNames: async () => new Set(["app"]),
    },
    executor: { carryOut: execute },
    jobs: { run: async () => ({ succeeded: true, outcome: "done", output: null }) },
    hostJobs: { run: async () => ({ succeeded: true, outcome: "done", output: null }), followable: async () => [] },
    notify: async () => {
      throw new Error("notification unavailable");
    },
    settings: { protectedContainers: new Set() },
  };
  const work = new ApprovedWork(deps, journal);
  await work.runOnce();
  await work.settled();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(reportWorkResult).not.toHaveBeenCalled();
  const restored = new ApprovedWork(deps, await ResultJournal.open(f.store));
  await restored.flush();
  expect(reportWorkResult).toHaveBeenCalledWith("work", outcome);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("keeps standalone outcomes durably without waiting for a nonexistent server acknowledgement", async () => {
  const f = guardStateFixture();
  const journal = await ResultJournal.open(f.store);
  const decider = new Decider(null, () => null, undefined, journal);
  const decision = {
    incidentId: null,
    decision: { action: "restart" as const, target: "app", diagnosis: "crashed" },
    decidedBy: "agent_fallback" as const,
  };
  await decider.prepareOutcome(submission, decision);
  await decider.recordOutcome(submission, decision, outcome);
  expect(decider.pendingHandled).toBe(0);
  expect((await ResultJournal.open(f.store)).count(["handled"])).toBe(1);
});

it("resumes a host result from an interrupted reservation without launching the host job again", async () => {
  const f = guardStateFixture();
  const before = await ResultJournal.open(f.store);
  await before.reserve("job", "host-job");
  const journal = await ResultJournal.open(f.store);
  const run = vi.fn(async () => ({ succeeded: true, outcome: "finished", output: null }));
  const reportJobResult = vi.fn(async () => {});
  const work = new ApprovedWork(
    {
      controlPlane: {
        startWork: async () => true,
        takeWork: async () => ({ items: [], jobs: [] }),
        reportWorkResult: async () => {},
        reportJobResult,
      },
      docker: { inspect: async () => null, containerNames: async () => new Set() },
      executor: { carryOut: async () => outcome },
      jobs: { run },
      hostJobs: {
        run,
        followable: async () => [
          { jobId: "host-job", result: Promise.resolve({ succeeded: true, outcome: "finished", output: null }) },
        ],
      },
      notify: async () => {},
      settings: { protectedContainers: new Set() },
    },
    journal,
  );
  // A delegated host run is not an unacknowledged result until it has ended.
  await work.flush();
  await work.resumeHostRuns();
  await new Promise((resolve) => setImmediate(resolve));
  await work.settled();
  await work.flush();
  expect(run).not.toHaveBeenCalled();
  expect(reportJobResult).toHaveBeenCalledWith("host-job", { succeeded: true, outcome: "finished", output: null });
  expect(journal.count(kinds)).toBe(0);
});

it("reports a host run that outlived its runner with its own end, though a starting runner settles what was cut short", async () => {
  const f = guardStateFixture();
  const before = await ResultJournal.open(f.store);
  await before.reserve("job", "host-job", "host");
  const journal = await ResultJournal.open(f.store);
  const finished = { succeeded: true, outcome: "finished", output: null };
  let finish!: () => void;
  const ending = new Promise<typeof finished>((resolve) => {
    finish = () => resolve(finished);
  });
  const run = vi.fn(async () => finished);
  const reportJobResult = vi.fn(async () => {});
  const work = new ApprovedWork(
    {
      controlPlane: {
        startWork: async () => true,
        takeWork: async () => ({ items: [], jobs: [] }),
        reportWorkResult: async () => {},
        reportJobResult,
      },
      docker: { inspect: async () => null, containerNames: async () => new Set() },
      executor: { carryOut: async () => outcome },
      jobs: { run },
      // Still going on the host when the runner came back.
      hostJobs: { run, followable: async () => [{ jobId: "host-job", result: ending }] },
      notify: async () => {},
      settings: { protectedContainers: new Set() },
    },
    journal,
  );

  // As a runner starts: the host's runs are taken up first, then whatever else was cut short is settled.
  await work.resumeHostRuns();
  await journal.settleInterrupted();
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  await work.settled();
  await work.flush();

  expect(run).not.toHaveBeenCalled();
  expect(reportJobResult.mock.calls).toEqual([["host-job", finished]]);
  expect(journal.count(kinds)).toBe(0);
});

it("closes a host job left behind with no run to follow, so the host's next jobs run; a container's stays blocked", async () => {
  const f = guardStateFixture();
  const before = await ResultJournal.open(f.store);
  // A reboot whose runner went down with the host, and an update interrupted on a container.
  await before.reserve("job", "reboot", "host");
  await before.reserve("job", "update", "paperless");
  const journal = await ResultJournal.open(f.store);
  await expect(journal.reserve("job", "check", "host")).rejects.toThrow("requires reconciliation");
  const reportJobResult = vi.fn(async () => {});
  const run = vi.fn(async () => ({ succeeded: true, outcome: "finished", output: null }));
  const work = new ApprovedWork(
    {
      controlPlane: {
        startWork: async () => true,
        takeWork: async () => ({ items: [], jobs: [] }),
        reportWorkResult: async () => {},
        reportJobResult,
      },
      docker: { inspect: async () => null, containerNames: async () => new Set() },
      executor: { carryOut: async () => outcome },
      jobs: { run },
      // Too long ago: the host has no run of it left to follow.
      hostJobs: { run, followable: async () => [] },
      notify: async () => {},
      settings: { protectedContainers: new Set() },
    },
    journal,
  );
  await work.resumeHostRuns();
  await new Promise((resolve) => setImmediate(resolve));
  await work.settled();
  await work.runOnce();
  expect(reportJobResult).toHaveBeenCalledWith("reboot", {
    succeeded: false,
    outcome: JOB_OUTCOMES.interruptedByRestart,
    output: null,
  });
  expect(run).not.toHaveBeenCalled();
  expect(await journal.reserve("job", "check", "host")).toBe(true);
  await expect(journal.reserve("job", "restart", "paperless")).rejects.toThrow("requires reconciliation");
});

it("answers at once a job the journal will not admit, and never starts it", async () => {
  const f = guardStateFixture();
  await (await ResultJournal.open(f.store)).reserve("job", "update", "paperless");
  const journal = await ResultJournal.open(f.store);
  const reportJobResult = vi.fn(async () => {});
  const run = vi.fn(async () => ({ succeeded: true, outcome: "restarted", output: null }));
  const restart = {
    id: "restart",
    action: "restart" as const,
    containerName: "paperless",
    requestedBy: "admin",
    expiresAt: Date.now() + 60_000,
  };
  const work = new ApprovedWork(
    {
      controlPlane: {
        startWork: async () => true,
        takeWork: async () => ({ items: [], jobs: [restart] }),
        reportWorkResult: async () => {},
        reportJobResult,
      },
      docker: { inspect: async () => null, containerNames: async () => new Set() },
      executor: { carryOut: async () => outcome },
      jobs: { run },
      hostJobs: { run, followable: async () => [] },
      notify: async () => {},
      settings: { protectedContainers: new Set() },
    },
    journal,
  );
  await work.runOnce();
  await work.settled();
  expect(run).not.toHaveBeenCalled();
  expect(reportJobResult).toHaveBeenCalledWith("restart", {
    succeeded: false,
    outcome: expect.stringContaining("requires reconciliation"),
    output: null,
  });
});

it("blocks a new action ID from bypassing an interrupted action on the same container", async () => {
  const f = guardStateFixture();
  const first = await ResultJournal.open(f.store);
  await first.reserve("handled", randomUUID(), "app");
  const restarted = await ResultJournal.open(f.store);
  await expect(restarted.reserve("handled", randomUUID(), "app")).rejects.toThrow("cannot bypass");
  await expect(restarted.reserve("job", "other-job", "other-app")).resolves.toBe(true);
});

it("closes jobs an earlier runner never finished once asked, so their containers take new jobs, never running them again", async () => {
  const f = guardStateFixture();
  const before = await ResultJournal.open(f.store);
  await before.reserve("job", "start-redis", "redis");
  const journal = await ResultJournal.open(f.store);
  await expect(journal.reserve("job", "start-again", "redis")).rejects.toThrow("requires reconciliation");

  await journal.settleInterrupted();

  expect(await journal.reserve("job", "start-redis", "redis")).toBe(false);
  expect(await journal.reserve("job", "start-again", "redis")).toBe(true);
  const sent: ResultReport[] = [];
  await journal.flush(["job"], async (report) => void sent.push(report));
  expect(sent).toEqual([
    {
      kind: "job",
      id: "start-redis",
      result: { succeeded: false, outcome: JOB_OUTCOMES.interruptedByRestart, output: null },
    },
  ]);
});

it("closes an interrupted recovery or approved action too, so Docker restarting mid-way never locks a container", async () => {
  const f = guardStateFixture();
  const before = await ResultJournal.open(f.store);
  await before.reserve("incident", "restart-redis", "redis");
  await before.reserve("work", "approved-restart", "recipes");
  await before.reserve("handled", "decided-here", "library");
  const journal = await ResultJournal.open(f.store);
  await expect(journal.reserve("job", "start-redis", "redis")).rejects.toThrow("requires reconciliation");

  await journal.settleInterrupted();

  for (const [id, target] of [
    ["start-redis", "redis"],
    ["start-recipes", "recipes"],
    ["start-library", "library"],
  ]) {
    expect(await journal.reserve("job", id!, target!)).toBe(true);
  }
  // Never run again by their ids; each that can be told says it needs a person to look.
  expect(await journal.reserve("incident", "restart-redis", "redis")).toBe(false);
  expect(await journal.reserve("work", "approved-restart", "recipes")).toBe(false);
  const sent: ResultReport[] = [];
  await journal.flush(["incident", "work", "handled"], async (report) => void sent.push(report));
  const interrupted = { outcome: JOB_OUTCOMES.actionInterrupted, verdict: "needs you", executed: false };
  expect(sent).toEqual([
    { kind: "incident", id: "restart-redis", result: interrupted },
    { kind: "work", id: "approved-restart", result: interrupted },
  ]);
});

it("keeps taking actions when an old snapshot is in use for a moment, and removes it at the next change", async () => {
  const f = guardStateFixture();
  const journal = await ResultJournal.open(f.store);
  const remove = f.store.removeVolume;
  f.store.removeVolume = async () => {
    throw new Error("volume is in use");
  };
  expect(await journal.reserve("job", "first", "app")).toBe(true);
  expect(f.volumes.size).toBe(2);

  f.store.removeVolume = remove;
  expect(await journal.reserve("job", "second", "other")).toBe(true);
  expect(f.volumes.size).toBe(1);
  expect((await ResultJournal.open(f.store)).count(["job"])).toBe(2);
});

// FIX-245: a journal whose old revisions Docker would not let go never writes past its bound, and comes back from one
// over it once removals work again.
describe("revisions kept while Docker will not remove them", () => {
  const BOUND = 32;
  const journalVolumes = (f: ReturnType<typeof guardStateFixture>) =>
    [...f.volumes.keys()].filter((name) => name.startsWith("autoheal-results-"));
  const removalsRefused = (f: ReturnType<typeof guardStateFixture>) => {
    const remove = f.store.removeVolume;
    f.store.removeVolume = async () => {
      throw new Error("volume is in use");
    };
    return () => {
      f.store.removeVolume = remove;
    };
  };
  // What a version that wrote before checking left: `count` sound revisions, the newest holding `ids` finished.
  const leftByOlderVersion = (f: ReturnType<typeof guardStateFixture>, count: number, ids: readonly string[]) => {
    for (let revision = 1; revision <= count; revision += 1) {
      const entries = ids.map((id) => ({ id, target: `app-${id}`, kind: "job", report: reportFor("job", id) }));
      const record = JSON.stringify({ version: 1, revision, entries: revision === count ? entries : [] });
      const name = `autoheal-results-${revision}`;
      f.volumes.set(name, { Name: name, Labels: { "autoheal.result.journal": "1", "autoheal.result.record": record } });
    }
  };

  it("takes actions up to its bound, then refuses the next without writing it, and goes on once removals work", async () => {
    const f = guardStateFixture();
    const journal = await ResultJournal.open(f.store);
    const restore = removalsRefused(f);
    for (let index = 0; index < 15; index += 1) {
      expect(await journal.reserve("job", `job-${index}`, `app-${index}`)).toBe(true);
      await journal.complete({
        kind: "job",
        id: `job-${index}`,
        result: reportFor("job", `job-${index}`).result as never,
      });
    }
    expect(journalVolumes(f)).toHaveLength(31);
    expect(await journal.reserve("job", "job-15", "app-15")).toBe(true);
    expect(journalVolumes(f)).toHaveLength(BOUND);

    await expect(journal.reserve("job", "job-16", "app-16")).rejects.toThrow("persistence failed");
    expect(journalVolumes(f)).toHaveLength(BOUND);

    // Storage works again: a runner that starts reads all of it, keeps the newest, and goes on.
    restore();
    const reopened = await ResultJournal.open(f.store);
    expect(journalVolumes(f)).toHaveLength(1);
    expect(reopened.finished()).toHaveLength(15);
    expect(reopened.held()).toBe(16);
    expect(await reopened.reserve("job", "job-16", "app-16")).toBe(true);
  });

  it.each([31, 32, 33])(
    "opens %i sound revisions left by an older version once removals work, keeping the newest's results",
    async (count) => {
      const f = guardStateFixture();
      leftByOlderVersion(f, count, ["one", "two"]);

      const journal = await ResultJournal.open(f.store);

      expect(journal.finished().map(({ id }) => id)).toEqual(["one", "two"]);
      expect(journalVolumes(f)).toHaveLength(1);
    },
  );

  it("refuses to open, on every try, while it is over its bound and Docker still will not remove, losing nothing", async () => {
    const f = guardStateFixture();
    leftByOlderVersion(f, 33, ["one"]);
    const restore = removalsRefused(f);
    for (let tries = 0; tries < 2; tries += 1) {
      await expect(ResultJournal.open(f.store)).rejects.toThrow("unavailable or corrupt");
      expect(journalVolumes(f)).toHaveLength(33);
    }
    restore();
    expect((await ResultJournal.open(f.store)).finished()).toHaveLength(1);
  });

  it("refuses, removing nothing, a set over its bound with one unsound, or past what it recovers", async () => {
    const broken = guardStateFixture();
    leftByOlderVersion(broken, 33, ["one"]);
    broken.volumes.set("autoheal-results-7", {
      Name: "autoheal-results-7",
      Labels: { "autoheal.result.journal": "1", "autoheal.result.record": "{" },
    });
    await expect(ResultJournal.open(broken.store)).rejects.toThrow("unavailable or corrupt");
    expect(journalVolumes(broken)).toHaveLength(33);

    const tooMany = guardStateFixture();
    leftByOlderVersion(tooMany, 2 * BOUND + 1, ["one"]);
    await expect(ResultJournal.open(tooMany.store)).rejects.toThrow("unavailable or corrupt");
    expect(journalVolumes(tooMany)).toHaveLength(2 * BOUND + 1);
  });

  it("is archived whole once storage works again, after two archives failed on it", async () => {
    const f = guardStateFixture();
    leftByOlderVersion(f, 33, ["one", "two"]);
    const restore = removalsRefused(f);
    const archiving = () => ResultJournal.open(f.store, undefined, true);
    await expect(archiving()).rejects.toThrow();
    await expect(archiving()).rejects.toThrow();
    restore();
    const journal = await archiving();
    const finished = journal.finished();
    expect(await journal.forget(finished)).toBe(2);
    expect((await ResultJournal.open(f.store)).held()).toBe(0);
  });
});
