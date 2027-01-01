import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containerIdOf, exitedContainer } from "../../test/fakes/fake-docker-engine.js";
import { guardStateFixture } from "../../test/support/guard-state.js";
import { containerSnapshot } from "../../test/support/inventory.js";
import {
  ACTION_ESCALATE,
  CATCH_UP_WINDOW_MILLISECONDS,
  COMPOSE_PROJECT_LABEL,
  DECIDED_BY,
  EVENT_DIE,
  EVENT_KILL,
  EVENT_OOM,
  HANDLE_COOLDOWN_SECONDS,
  HEARTBEAT_INTERVAL_MILLISECONDS,
  MILLISECONDS_PER_MINUTE,
  MILLISECONDS_PER_SECOND,
  OLD_CONTAINER_SUFFIX,
  OUTCOMES,
  RECOVERY_HOLD,
  RESTART_WINDOW_SECONDS,
  RESULT_JOURNAL_FULL_RETELL_MILLISECONDS,
  RUNNER_MESSAGES,
  SELF_UPDATE,
  TRIGGER_DIE,
  TRIGGER_OOM,
  VERDICT_ESCALATED,
  VERDICT_SKIPPED,
} from "../shared/constants.js";
import type { Decision } from "../shared/decision.js";
import type { ContainerSnapshot, IncidentNotice, IncidentSubmission, Outcome } from "../shared/protocol.js";
import type { ContainerSummary } from "./docker-client.js";
import type { ContainerDetails } from "./incident-report.js";
import { ControlPlaneClient } from "./control-plane-client.js";
import { Decider } from "./decider.js";
import { GuardState } from "./guard-state.js";
import { ResultJournal } from "./result-journal.js";
import { RemedyGuard } from "./remedy-guard.js";
import { Watcher, type WatcherDependencies } from "./watcher.js";

const NOW = Date.UTC(2026, 9, 24, 9);
const WINDOW_MINUTES = CATCH_UP_WINDOW_MILLISECONDS / MILLISECONDS_PER_MINUTE;
const PROTECTED = new Set(["npm"]);
const DOCKER_ERROR = new Error("Docker answered HTTP 500: context deadline exceeded");

const crashed = (name: string, minutesAgo: number, exitCode = 1): ContainerSnapshot =>
  containerSnapshot({
    name,
    state: "exited",
    health: "none",
    exitCode,
    finishedAt: NOW - minutesAgo * MILLISECONDS_PER_MINUTE,
  });

// The second look finds each container as `docker` has it (by default still down, exit 1); the decider notes what
// it is asked about. `unwatched`: the containers its host's page leaves unwatched.
// `summaries`: the containers `docker ps` lists, for a report's compose neighbours.
function setup(
  docker: Record<string, ContainerDetails> = {},
  unwatched: readonly string[] = [],
  summaries: ContainerSummary[] = [],
  decide?: WatcherDependencies["decider"]["decide"],
  guard = new RemedyGuard(PROTECTED),
  notify: WatcherDependencies["notify"] = async () => undefined,
) {
  const asked: IncidentSubmission[] = [];
  const actions: string[] = [];
  const outcomes: Outcome[] = [];
  const reads: WatcherDependencies["docker"] = {
    inspect: async (name) => docker[name] ?? exitedContainer(name),
    containerNames: async () => new Set(Object.keys(docker)),
    composeProjectNames: async () => new Set(),
    containerSummaries: async () => summaries,
    logs: async () => "",
    allEnvironmentEntries: async () => [],
  };
  const decider: WatcherDependencies["decider"] = {
    decide: async (submission) => {
      asked.push(submission);
      if (decide) return decide(submission);
      const decision: Decision = { action: ACTION_ESCALATE, target: submission.report.containerName, diagnosis: "" };
      return { incidentId: null, decision, decidedBy: DECIDED_BY.model };
    },
    recordOutcome: async (_submission, _decided, outcome) => void outcomes.push(outcome),
  };
  const watcher = new Watcher({
    docker: reads,
    guard,
    decider,
    executor: {
      carryOut: async (decision) => {
        actions.push(decision.target);
        return { outcome: "Escalated.", verdict: VERDICT_ESCALATED, executed: false };
      },
      watches: (name) => !unwatched.includes(name),
    },
    notify,
    settings: { protectedContainers: PROTECTED },
    settleMilliseconds: 0,
  });
  const handled = async () => {
    await watcher.settled();
    return asked.map(({ report }) => [report.containerName, report.trigger]);
  };
  return { watcher, handled, asked, actions, outcomes, reads, decider };
}

describe("a failed container's report", () => {
  it("carries how Docker shows the rest of its compose project", async () => {
    const labels = { [COMPOSE_PROJECT_LABEL]: "paperless" };
    const paperless = exitedContainer("paperless", { Config: { Image: "paperless:2", Labels: labels } });
    const database = {
      Id: "db",
      Names: ["/paperless-db"],
      State: "exited",
      Status: "Exited (0) 1 minute ago",
      Labels: labels,
    };
    const { watcher, handled, asked } = setup({ paperless }, [], [database]);
    watcher.catchUp([crashed("paperless", 5)], NOW, null);
    await handled();
    expect(asked[0]?.report.neighbours).toEqual([
      { name: "paperless-db", status: "Exited (0) 1 minute ago", logs: "" },
    ]);
  });
});

describe("catching up once the event stream connects", () => {
  it("handles a container that crashed while nobody listened", async () => {
    const { watcher, handled } = setup();
    expect(watcher.catchUp([crashed("paperless", 5)], NOW, null)).toBe(1);
    expect(await handled()).toEqual([["paperless", "die"]]);
  });

  it("leaves a container someone stopped", async () => {
    const { watcher, handled } = setup();
    expect(watcher.catchUp([crashed("paperless", 5, 143)], NOW, null)).toBe(0);
    expect(await handled()).toEqual([]);
  });

  it("leaves a crash older than the catch-up window", async () => {
    const { watcher, handled } = setup();
    expect(watcher.catchUp([crashed("paperless", WINDOW_MINUTES + 1)], NOW, null)).toBe(0);
    expect(await handled()).toEqual([]);
  });

  it("handles a running container that is unhealthy as unhealthy", async () => {
    const unhealthy = { Status: "running", Running: true, Health: { Status: "unhealthy" } };
    const { watcher, handled } = setup({ paperless: exitedContainer("paperless", { State: unhealthy }) });
    expect(watcher.catchUp([containerSnapshot({ health: "unhealthy" })], NOW, null)).toBe(1);
    expect(await handled()).toEqual([["paperless", "unhealthy"]]);
  });

  it("leaves a protected container", async () => {
    const { watcher, handled } = setup();
    expect(watcher.catchUp([crashed("npm", 5)], NOW, null)).toBe(0);
    expect(await handled()).toEqual([]);
  });

  it("after the stream dropped, handles only what broke since: the events told it about the rest", async () => {
    const { watcher, handled } = setup();
    expect(
      watcher.catchUp([crashed("paperless", 12), crashed("tika", 8)], NOW, NOW - 10 * MILLISECONDS_PER_MINUTE),
    ).toBe(1);
    expect(await handled()).toEqual([["tika", "die"]]);
  });

  it("leaves the old container an update keeps aside", async () => {
    const { watcher, handled } = setup();
    expect(watcher.catchUp([crashed(`paperless${OLD_CONTAINER_SUFFIX}`, 5)], NOW, null)).toBe(0);
    expect(await handled()).toEqual([]);
  });

  it("leaves a container its host's page leaves unwatched, and still handles the others", async () => {
    const { watcher, handled } = setup({}, ["attic"]);
    expect(watcher.catchUp([crashed("attic", 5), crashed("paperless", 5)], NOW, null)).toBe(2);
    expect(await handled()).toEqual([["paperless", "die"]]);
  });

  it("never takes on one of Autoheal's own helpers, as an update's that stays, failed, to say how it went", async () => {
    const { watcher, handled } = setup();
    const labels = { name: SELF_UPDATE.helperName, [SELF_UPDATE.label]: "1", exitCode: "1" };
    await watcher.handleEvent({ Type: "container", Action: TRIGGER_DIE, Actor: { Attributes: labels } });
    expect(await handled()).toEqual([]);
  });

  it("handles a crash once when its die event comes as well", async () => {
    const { watcher, handled } = setup();
    expect(watcher.catchUp([crashed("paperless", 0)], NOW, null)).toBe(1);
    watcher.handleEvent({ Type: "container", Action: "die", Actor: { Attributes: { name: "paperless" } } });
    expect(await handled()).toEqual([["paperless", "die"]]);
  });
});

describe("a stop someone made", () => {
  const event = (Action: string, name: string) => ({ Type: "container", Action, Actor: { Attributes: { name } } });

  it("saves the stops of a burst together, as a stack taken down gives, not one save for each", async () => {
    const fixture = guardStateFixture();
    const state = await GuardState.open(fixture.store, fixture.timing);
    let saves = 0;
    const createVolume = fixture.store.createVolume;
    // As an engine takes a moment over each save.
    fixture.store.createVolume = async (name, labels) => {
      saves += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await createVolume(name, labels);
    };
    const guard = new RemedyGuard(PROTECTED, undefined, null, state);
    const { watcher } = setup({}, [], [], undefined, guard);

    for (const name of Array.from({ length: 10 }, (_, index) => `service-${index}`)) {
      await watcher.handleEvent(event(EVENT_KILL, name));
    }
    await guard.persisted();
    expect(saves).toBeLessThanOrEqual(2);
    // Each stop is kept, and each was deliberate: none of them is a failure to heal.
    expect(guard.claim("service-9")).toBe(false);
  });

  it("goes on to the next event once the guard can no longer save: its hold says so, not a lost stream", async () => {
    const fixture = guardStateFixture();
    const state = await GuardState.open(fixture.store, fixture.timing);
    fixture.store.createVolume = async () => {
      throw new Error("no space");
    };
    const guard = new RemedyGuard(PROTECTED, undefined, null, state);
    const { watcher } = setup({}, [], [], undefined, guard);

    // The first stop's save fails; neither it nor the next stop takes Docker's event stream down with it.
    await expect(watcher.handleEvent(event(EVENT_KILL, "paperless"))).resolves.toBeUndefined();
    await guard.persisted().catch(() => undefined);
    expect(guard.recoveryHold()).toMatchObject({ reason: RECOVERY_HOLD.saveFailed });
    await expect(watcher.handleEvent(event(EVENT_KILL, "redis"))).resolves.toBeUndefined();
    await expect(watcher.handleEvent(event(TRIGGER_DIE, "redis"))).resolves.toBeUndefined();
    // Claims stay refused while nothing can be saved: nothing is restarted meanwhile.
    expect(guard.claim("redis")).toBe(false);
  });
});

describe("a failure that nothing sends again", () => {
  const APP = "app";
  const SOON_AFTER_SECONDS = 120;
  const MOMENT_SECONDS = 1;
  const HEARTBEAT_SECONDS = HEARTBEAT_INTERVAL_MILLISECONDS / MILLISECONDS_PER_SECOND;
  const event = (Action: string) => ({ Type: "container", Action, Actor: { Attributes: { name: APP } } });
  const running = exitedContainer(APP, {
    State: { Status: "running", Running: true, ExitCode: 0, OOMKilled: false, Error: "" },
  });
  let fixture: ReturnType<typeof guardStateFixture>;
  let guard: RemedyGuard;
  // With the saved state a runner's guard has: one without it never forgets a stop, which this one does in a minute.
  const openGuard = async () =>
    new RemedyGuard(PROTECTED, undefined, null, await GuardState.open(fixture.store, fixture.timing));
  // The guard's clock and the timers move together, as they do on a host, and each heartbeat drops what is over.
  const after = async (elapsedSeconds: number) => {
    for (let left = elapsedSeconds; left > 0; left -= HEARTBEAT_SECONDS) {
      const step = Math.min(left, HEARTBEAT_SECONDS);
      fixture.advance(step);
      await vi.advanceTimersByTimeAsync(step * MILLISECONDS_PER_SECOND);
      guard.restartsUsed();
    }
  };
  // One failure, handled, and another soon after it.
  const failTwice = async (watcher: Watcher) => {
    await watcher.handleEvent(event(EVENT_DIE));
    await after(MOMENT_SECONDS + SOON_AFTER_SECONDS);
    await watcher.handleEvent(event(EVENT_DIE));
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    fixture = guardStateFixture();
    guard = await openGuard();
    // A runner with no saved state yet restarts nothing for its first hour.
    fixture.advance(RESTART_WINDOW_SECONDS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("a failure that follows another of the same container within minutes", () => {
    it("is looked at at once when the look before found the container running again", async () => {
      const docker: Record<string, ContainerDetails> = { [APP]: running };
      const { watcher, handled } = setup(docker, [], [], undefined, guard);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);
      expect(await handled()).toEqual([]);

      docker[APP] = exitedContainer(APP);
      await after(SOON_AFTER_SECONDS);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
    });

    it("is looked at when the wait after the one that was handled ends, as a container that stays down says nothing more", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);
      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);

      await after(SOON_AFTER_SECONDS);
      await watcher.handleEvent(event(EVENT_OOM));
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);
      expect(await handled()).toHaveLength(1);

      await after(HANDLE_COOLDOWN_SECONDS);
      expect(await handled()).toEqual([
        [APP, TRIGGER_DIE],
        [APP, TRIGGER_OOM],
      ]);
    });

    it("is looked at a moment later when its timer fires before the guard's clock has the wait over", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      await failTwice(watcher);

      await vi.advanceTimersByTimeAsync(HANDLE_COOLDOWN_SECONDS * MILLISECONDS_PER_SECOND);
      expect(await handled()).toHaveLength(1);
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toHaveLength(2);
    });

    it("is looked at though that wait ends in the very moment the guard is asked about it", async () => {
      // Time goes on between two readings of a clock: the wait is still on at the first one here, and over at the next.
      let now = 0;
      let betweenReadings = 0;
      const ticking = new RemedyGuard(PROTECTED, () => (now += betweenReadings));
      const { watcher, handled } = setup({}, [], [], undefined, ticking);
      await watcher.handleEvent(event(EVENT_DIE));
      await vi.advanceTimersByTimeAsync(MOMENT_SECONDS * MILLISECONDS_PER_SECOND);
      expect(await handled()).toHaveLength(1);

      betweenReadings = 1;
      now = HANDLE_COOLDOWN_SECONDS - 1.5 * betweenReadings;
      await watcher.handleEvent(event(EVENT_DIE));
      await vi.advanceTimersByTimeAsync(MOMENT_SECONDS * MILLISECONDS_PER_SECOND);

      expect(await handled()).toHaveLength(2);
    });

    it("is looked at when that wait ends, though it came while the one before was still being told of", async () => {
      const TELLING_SECONDS = 15;
      const telling = () =>
        new Promise<void>((resolve) => void setTimeout(resolve, TELLING_SECONDS * MILLISECONDS_PER_SECOND));
      const { watcher, asked } = setup({}, [], [], undefined, guard, telling);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);
      expect(asked).toHaveLength(1);

      await watcher.handleEvent(event(EVENT_DIE));
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(asked).toHaveLength(2);
    });

    it("is looked at when that wait ends, though Docker's events were lost as it came", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(SOON_AFTER_SECONDS);

      // Not taken on now: the wait is not over.
      expect(watcher.catchUp([crashed(APP, 1)], NOW, NOW - 2 * MILLISECONDS_PER_MINUTE)).toBe(0);
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toHaveLength(2);
    });

    it("is looked at when that wait ends, though the runner has started again since", async () => {
      const earlier = setup({}, [], [], undefined, guard);
      await failTwice(earlier.watcher);
      earlier.watcher.stop();
      await guard.persisted();

      fixture.restart();
      guard = await openGuard();
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      expect(watcher.catchUp([crashed(APP, 1)], NOW, null)).toBe(0);
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
    });

    it("is left to the person who stopped the container before that wait ended", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      await failTwice(watcher);

      await after(SOON_AFTER_SECONDS);
      await watcher.handleEvent(event(EVENT_KILL));
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
    });

    it("is left to the action someone ran on the container before that wait ended, though nothing ran to be stopped", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      await failTwice(watcher);

      // An update, say, that leaves the old container stopped on purpose.
      guard.hold(APP);
      await after(MOMENT_SECONDS);
      guard.release(APP);
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
    });

    it("is looked at when that wait ends, when someone had restarted the container in between and it failed again", async () => {
      const docker: Record<string, ContainerDetails> = {};
      const { watcher, handled } = setup(docker, [], [], undefined, guard);
      await failTwice(watcher);

      docker[APP] = running;
      await watcher.handleEvent(event(EVENT_KILL));
      await watcher.handleEvent(event(EVENT_DIE));
      await after(SOON_AFTER_SECONDS);
      delete docker[APP];
      await watcher.handleEvent(event(EVENT_DIE));
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toHaveLength(2);
    });

    it("is looked at once when an admin's reset ended that wait and the container failed again", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      await failTwice(watcher);

      const wall = fixture.time.wall * MILLISECONDS_PER_SECOND;
      expect(guard.resetRestarts({ [APP]: wall }, wall)).toBe(true);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);
      expect(await handled()).toHaveLength(2);
      await after(2 * HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toHaveLength(2);
    });

    it("is not looked for after the events of the one failure being handled, out of memory and then die", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      await watcher.handleEvent(event(EVENT_OOM));
      await watcher.handleEvent(event(EVENT_DIE));
      await after(2 * HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_OOM]]);
    });

    it("is not looked for after the events that came while the one before was being decided on", async () => {
      const DECIDING_SECONDS = 15;
      const decide = async ({ report }: IncidentSubmission) => {
        await new Promise<void>((resolve) => void setTimeout(resolve, DECIDING_SECONDS * MILLISECONDS_PER_SECOND));
        const decision: Decision = { action: ACTION_ESCALATE, target: report.containerName, diagnosis: "" };
        return { incidentId: null, decision, decidedBy: DECIDED_BY.model };
      };
      const { watcher, asked } = setup({}, [], [], decide, guard);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);
      expect(asked).toHaveLength(1);

      await watcher.handleEvent(event(EVENT_DIE));
      await after(2 * HANDLE_COOLDOWN_SECONDS);

      expect(asked).toHaveLength(1);
    });

    it("is not looked for after a stop someone made", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(SOON_AFTER_SECONDS);
      await watcher.handleEvent(event(EVENT_KILL));
      await watcher.handleEvent(event(EVENT_DIE));
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
    });

    it("is not looked at once the watcher has stopped", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      await failTwice(watcher);

      watcher.stop();
      expect(vi.getTimerCount()).toBe(0);
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
    });

    it("keeps the wait after a look at a container its host's page leaves unwatched", async () => {
      const { watcher, handled } = setup({}, [APP], [], undefined, guard);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);

      expect(await handled()).toEqual([]);
      expect(guard.claim(APP)).toBe(false);
    });
  });

  describe("a failure whose look ended in an error", () => {
    const inStack = exitedContainer(APP, {
      Config: { Image: "app:1", Labels: { [COMPOSE_PROJECT_LABEL]: "stack" } },
    });

    it.each(["inspect", "containerNames", "composeProjectNames", "allEnvironmentEntries"] as const)(
      "is looked at again when the wait ends, where Docker gave one for %s",
      async (read) => {
        const { watcher, handled, reads } = setup({ [APP]: inStack }, [], [], undefined, guard);
        vi.spyOn(reads, read).mockRejectedValueOnce(DOCKER_ERROR);
        await watcher.handleEvent(event(EVENT_DIE));
        await after(MOMENT_SECONDS + SOON_AFTER_SECONDS);
        expect(await handled()).toEqual([]);

        await after(HANDLE_COOLDOWN_SECONDS);

        expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
      },
    );

    it("is looked at once in each wait until Docker answers, and handled once", async () => {
      const { watcher, handled, reads } = setup({}, [], [], undefined, guard);
      const inspect = vi.spyOn(reads, "inspect");
      for (let failing = 0; failing < 3; failing += 1) inspect.mockRejectedValueOnce(DOCKER_ERROR);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS + 2 * HANDLE_COOLDOWN_SECONDS);
      expect(inspect).toHaveBeenCalledTimes(3);
      expect(await handled()).toEqual([]);

      await after(3 * HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
      expect(inspect).toHaveBeenCalledTimes(4);
    });

    it("is looked at again however long the runner could not save its own state for", async () => {
      const { watcher, handled } = setup({}, [], [], undefined, guard);
      const createVolume = fixture.store.createVolume;
      fixture.store.createVolume = async () => {
        throw new Error("no space left on device");
      };
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS + 3 * HANDLE_COOLDOWN_SECONDS);
      expect(guard.recoveryHold()).toMatchObject({ reason: RECOVERY_HOLD.saveFailed });
      expect(await handled()).toEqual([]);

      fixture.store.createVolume = createVolume;
      await after(HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
    });

    it("is left to the person who stopped the container while that look was under way", async () => {
      const { watcher, handled, reads } = setup({}, [], [], undefined, guard);
      let fail!: (error: Error) => void;
      const answer = new Promise<never>((_resolve, reject) => {
        fail = reject;
      });
      vi.spyOn(reads, "inspect").mockReturnValueOnce(answer);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);

      await watcher.handleEvent(event(EVENT_KILL));
      await watcher.handleEvent(event(EVENT_DIE));
      fail(DOCKER_ERROR);
      await after(2 * HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([]);
    });

    it("is not looked at again once Docker answered, as of a container that runs again", async () => {
      const { watcher, handled, reads } = setup({ [APP]: running }, [], [], undefined, guard);
      const inspect = vi.spyOn(reads, "inspect");
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS + 2 * HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toEqual([]);
      expect(inspect).toHaveBeenCalledTimes(1);
    });

    it("is not decided on again when only keeping its result or telling of it failed", async () => {
      const unreachable = async () => {
        throw new Error("unreachable");
      };
      const untold = setup({}, [], [], undefined, guard, unreachable);
      await untold.watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS + 2 * HANDLE_COOLDOWN_SECONDS);
      expect(await untold.handled()).toHaveLength(1);

      const unkept = setup({}, [], [], undefined, guard);
      unkept.decider.prepareOutcome = unreachable;
      await unkept.watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS + 2 * HANDLE_COOLDOWN_SECONDS);
      expect(await unkept.handled()).toHaveLength(1);
    });
  });

  describe("a failure whose logs Docker could not give", () => {
    it.each([
      ["logging is turned off", "Docker answered HTTP 501: configured logging driver does not support reading"],
      ["its log server is away", "Docker answered HTTP 500: dial tcp 192.0.2.7:514: connect: connection refused"],
    ])("is handled at its first look, and once, its report saying why: %s", async (_why, problem) => {
      const { watcher, handled, asked, reads } = setup({}, [], [], undefined, guard);
      vi.spyOn(reads, "logs").mockRejectedValue(new Error(problem));
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);
      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
      expect(asked[0]?.report).toMatchObject({ logs: "", logsProblem: problem });

      await after(2 * HANDLE_COOLDOWN_SECONDS);

      expect(await handled()).toHaveLength(1);
    });

    it("is left alone while its container is being removed, and the next one of its name is handled at once", async () => {
      const docker: Record<string, ContainerDetails> = {
        [APP]: exitedContainer(APP, { State: { Status: "removing", Running: false, ExitCode: 1 } }),
      };
      const { watcher, handled, reads } = setup(docker, [], [], undefined, guard);
      vi.spyOn(reads, "logs").mockRejectedValueOnce(
        new Error("Docker answered HTTP 409: can not get logs from container which is dead or marked for removal"),
      );
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS + SOON_AFTER_SECONDS);
      expect(await handled()).toEqual([]);

      docker[APP] = exitedContainer(APP);
      await watcher.handleEvent(event(EVENT_DIE));
      await after(MOMENT_SECONDS);

      expect(await handled()).toEqual([[APP, TRIGGER_DIE]]);
    });
  });
});

describe("watcher shutdown", () => {
  it("wakes pending settle timers and admits no new failures", async () => {
    const { watcher, asked } = setup();
    watcher.catchUp([crashed("app", 1)], NOW, null);
    watcher.stop();
    await watcher.settled();
    expect(asked).toEqual([]);
    expect(watcher.catchUp([crashed("another", 1)], NOW, null)).toBe(0);
  });
  it("does not execute a model decision that arrives after shutdown begins", async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { watcher, actions } = setup({}, [], [], async () => {
      entered();
      await gate;
      return {
        incidentId: "incident",
        decidedBy: DECIDED_BY.model,
        decision: { action: "restart", target: "app", diagnosis: "synthetic" },
      };
    });
    watcher.catchUp([crashed("app", 1)], NOW, null);
    await started;
    watcher.stop();
    release();
    await watcher.settled();
    expect(actions).toEqual([]);
  });
});

describe("a restart the model decided while it took its time", () => {
  const ORIGINAL = containerIdOf("app");
  // The model holds its answer until told: meanwhile the container may come back, or be replaced.
  function heldModel() {
    let release!: () => void;
    let entered!: () => void;
    const asking = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const answer = new Promise<void>((resolve) => {
      release = resolve;
    });
    const decide = async () => {
      entered();
      await answer;
      return {
        incidentId: "incident",
        decidedBy: DECIDED_BY.model,
        decision: { action: "restart", target: "app", diagnosis: "synthetic" } as Decision,
      };
    };
    return { decide, asking, release };
  }

  it.each([
    ["came back by itself", { State: { Status: "running", Running: true, ExitCode: 0, OOMKilled: false, Error: "" } }],
    ["was replaced by another", { Id: containerIdOf("app-replacement") }],
  ])("is not carried out once the container %s, and says so", async (_meanwhile, change) => {
    const docker: Record<string, ContainerDetails> = { app: exitedContainer("app", { Id: ORIGINAL }) };
    const model = heldModel();
    const { watcher, actions, outcomes } = setup(docker, [], [], model.decide);
    watcher.catchUp([crashed("app", 1)], NOW, null);
    await model.asking;

    docker.app = exitedContainer("app", { Id: ORIGINAL, ...change });
    model.release();
    await watcher.settled();

    expect(actions).toEqual([]);
    expect(outcomes).toEqual([{ outcome: OUTCOMES.decidedTooLate("app"), verdict: VERDICT_SKIPPED, executed: false }]);
  });

  it("is told as one that failed when Docker cannot say whether the container is still down", async () => {
    const docker: Record<string, ContainerDetails> = { app: exitedContainer("app", { Id: ORIGINAL }) };
    const model = heldModel();
    const told: string[] = [];
    const tell = async (notice: IncidentNotice) => void told.push(notice.outcome);
    const { watcher, actions, outcomes, reads } = setup(docker, [], [], model.decide, undefined, tell);
    watcher.catchUp([crashed("app", 1)], NOW, null);
    await model.asking;

    vi.spyOn(reads, "inspect").mockRejectedValueOnce(DOCKER_ERROR);
    model.release();
    await watcher.settled();

    const outcome = OUTCOMES.restartFailed("app", DOCKER_ERROR.message);
    expect(actions).toEqual([]);
    expect(outcomes).toEqual([{ outcome, verdict: VERDICT_ESCALATED, executed: false }]);
    expect(told).toEqual([outcome]);
  });

  it("is carried out when the same container is still down", async () => {
    const docker: Record<string, ContainerDetails> = { app: exitedContainer("app", { Id: ORIGINAL }) };
    const model = heldModel();
    const { watcher, actions } = setup(docker, [], [], model.decide);
    watcher.catchUp([crashed("app", 1)], NOW, null);
    await model.asking;

    model.release();
    await watcher.settled();

    expect(actions).toEqual(["app"]);
  });
});

// FIX-255: a full result journal pauses every action, and the owner is told, not only the log.
describe("a full result journal", () => {
  const CAPACITY = 2;
  // A real decider with a journal of two places; with a control plane that decides but never takes results.
  const fullAfterTwo = (withControlPlane: boolean) => {
    const results = new ResultJournal(null, CAPACITY);
    let controlPlane: ControlPlaneClient | null = null;
    if (withControlPlane) {
      controlPlane = new ControlPlaneClient({ url: "https://control-plane.test", token: "unused", pin: null });
      let incident = 0;
      controlPlane.submitIncident = async (submission) => ({
        incidentId: `incident-${(incident += 1)}`,
        decision: { action: ACTION_ESCALATE, target: submission.report.containerName, diagnosis: "" },
      });
      controlPlane.reportOutcome = async () => {
        throw new Error("the control plane is away");
      };
    }
    const decider = new Decider(controlPlane, () => null, undefined, results);
    const notices: IncidentNotice[] = [];
    const actions: string[] = [];
    let now = NOW;
    const watcher = new Watcher({
      docker: {
        inspect: async (name) => exitedContainer(name),
        containerNames: async () => new Set(),
        composeProjectNames: async () => new Set(),
        containerSummaries: async () => [],
        logs: async () => "",
        allEnvironmentEntries: async () => [],
      },
      guard: new RemedyGuard(PROTECTED),
      decider,
      executor: {
        carryOut: async (decision) => {
          actions.push(decision.target);
          return { outcome: "Escalated.", verdict: VERDICT_ESCALATED, executed: false };
        },
        watches: () => true,
      },
      notify: async (notice) => void notices.push(notice),
      settings: { protectedContainers: PROTECTED },
      settleMilliseconds: 0,
      clock: () => now,
    });
    const fails = async (name: string) => {
      const failed = containerSnapshot({
        name,
        state: "exited",
        health: "none",
        exitCode: 1,
        finishedAt: now - MILLISECONDS_PER_MINUTE,
      });
      watcher.catchUp([failed], now, null);
      await watcher.settled();
    };
    return { results, notices, actions, fails, later: (milliseconds: number) => void (now += milliseconds) };
  };

  it.each([
    ["with no control plane", false],
    ["with a control plane that takes no results", true],
  ])("%s: tells the owner once, acts on nothing, tells again later, and heals once room is made", async (_how, cp) => {
    const { results, notices, actions, fails, later } = fullAfterTwo(cp);
    await fails("alder");
    await fails("birch");
    expect(actions).toEqual(["alder", "birch"]);
    expect(notices.at(-1)!.outcome).toContain(RUNNER_MESSAGES.resultJournalPlacesLeft(0));

    await fails("cedar");
    await fails("hazel");

    expect(actions).toEqual(["alder", "birch"]);
    const full = notices.filter(({ outcome }) => outcome === RUNNER_MESSAGES.resultJournalFullNotice(CAPACITY));
    expect(full.map(({ containerName }) => containerName)).toEqual(["cedar"]);

    later(RESULT_JOURNAL_FULL_RETELL_MILLISECONDS);
    await fails("rowan");
    expect(actions).toEqual(["alder", "birch"]);
    expect(notices.at(-1)).toMatchObject({
      containerName: "rowan",
      outcome: RUNNER_MESSAGES.resultJournalFullNotice(CAPACITY),
    });

    // Room made, as archive-results does: the next failure is acted on again.
    expect(await results.forget(results.finished())).toBe(2);
    await fails("orion");
    expect(actions).toEqual(["alder", "birch", "orion"]);
  });
});
