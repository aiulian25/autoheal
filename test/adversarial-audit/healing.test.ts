import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exitedContainer } from "../fakes/fake-docker-engine.js";
import {
  ACTION_ESCALATE,
  CONTAINER_STATE_RUNNING,
  DECIDED_BY,
  EVENT_DIE,
  HANDLE_COOLDOWN_SECONDS,
  MAX_RESTARTS_PER_WINDOW,
  MILLISECONDS_PER_MINUTE,
  MILLISECONDS_PER_SECOND,
  VERDICT_ESCALATED,
} from "../../src/shared/constants.js";
import type { Decision } from "../../src/shared/decision.js";
import type { ContainerDetails } from "../../src/runner/incident-report.js";
import { RemedyGuard } from "../../src/runner/remedy-guard.js";
import { Watcher } from "../../src/runner/watcher.js";

// Adversarial audit, 2026-12-12. Each test states the behaviour a correct build has; one that fails is a finding.

const CONTAINER = "web";
const SOON_AFTER_SECONDS = 120;
const TIMER_STEP_MILLISECONDS = 1;
const CLOCK_AHEAD_MILLISECONDS = 5 * MILLISECONDS_PER_MINUTE;
const MINUTE_SECONDS = 60;
const WALL_START = Date.UTC(2026, 11, 12, 9);
const ESCALATED_OUTCOME = "Escalated.";

const runningContainer = (name: string): ContainerDetails => ({
  ...exitedContainer(name),
  State: { Status: CONTAINER_STATE_RUNNING, Running: true, ExitCode: 0, OOMKilled: false, Error: "" },
});

describe("adversarial audit: a failure that follows one Docker recovered by itself", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // AUD-HEAL-01
  it("is handled, though a look two minutes earlier found nothing to do", async () => {
    let seconds = 0;
    let current = runningContainer(CONTAINER);
    const asked: string[] = [];
    const watcher = new Watcher({
      docker: {
        inspect: async () => current,
        containerNames: async () => new Set([CONTAINER]),
        composeProjectNames: async () => new Set(),
        containerSummaries: async () => [],
        logs: async () => "",
        allEnvironmentEntries: async () => [],
      },
      guard: new RemedyGuard(new Set(), () => seconds),
      decider: {
        decide: async ({ report }) => {
          asked.push(report.containerName);
          const decision: Decision = { action: ACTION_ESCALATE, target: report.containerName, diagnosis: "" };
          return { incidentId: null, decision, decidedBy: DECIDED_BY.model };
        },
        recordOutcome: async () => undefined,
      },
      executor: {
        carryOut: async () => ({ outcome: ESCALATED_OUTCOME, verdict: VERDICT_ESCALATED, executed: false }),
        watches: () => true,
      },
      notify: async () => undefined,
      settings: { protectedContainers: new Set() },
      settleMilliseconds: 0,
    });
    const died = { Action: EVENT_DIE, Actor: { Attributes: { name: CONTAINER } } };
    const looked = async (milliseconds: number) => {
      await vi.advanceTimersByTimeAsync(milliseconds);
      await watcher.settled();
    };

    // It died, and by the second look its own restart policy has it running again: nothing to handle.
    await watcher.handleEvent(died);
    await looked(TIMER_STEP_MILLISECONDS);
    expect(asked).toEqual([]);

    // Two minutes later it dies and stays down. Docker says so once; a container that is down sends nothing more.
    seconds += SOON_AFTER_SECONDS;
    current = exitedContainer(CONTAINER);
    await watcher.handleEvent(died);
    await looked(TIMER_STEP_MILLISECONDS);
    seconds += HANDLE_COOLDOWN_SECONDS;
    await looked(HANDLE_COOLDOWN_SECONDS * MILLISECONDS_PER_SECOND);

    expect(asked).toEqual([CONTAINER]);
  });
});

describe("adversarial audit: an admin's reset of a container's restarts", () => {
  // AUD-HEAL-02
  it("forgets nothing more when the same reset is heard again from a control plane whose clock runs ahead", () => {
    let seconds = MINUTE_SECONDS;
    const guard = new RemedyGuard(new Set(), () => seconds);
    const wallNow = () => WALL_START + seconds * MILLISECONDS_PER_SECOND;
    for (let restart = 0; restart < MAX_RESTARTS_PER_WINDOW; restart += 1) guard.takeRestart(CONTAINER);
    expect(guard.restartsUsed()).toEqual({ [CONTAINER]: MAX_RESTARTS_PER_WINDOW });

    // Stamped by the control plane's clock, five minutes ahead of this host's.
    const resets = { [CONTAINER]: wallNow() + CLOCK_AHEAD_MILLISECONDS };
    expect(guard.resetRestarts(resets, wallNow())).toBe(true);
    expect(guard.restartsUsed()).toEqual({});

    // It fails again a minute later and one restart is used; the next heartbeat's answer repeats the same reset.
    seconds += MINUTE_SECONDS;
    expect(guard.takeRestart(CONTAINER)).toBe(true);
    guard.resetRestarts(resets, wallNow());

    expect(guard.restartsUsed()).toEqual({ [CONTAINER]: 1 });
  });
});
