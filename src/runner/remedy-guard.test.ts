import { guardStateFixture } from "../../test/support/guard-state.js";
import { GuardState } from "./guard-state.js";
import { OperationJournal } from "./operation-journal.js";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DELIBERATE_STOP_WINDOW_SECONDS,
  HANDLE_COOLDOWN_SECONDS,
  MAX_RESTARTS_PER_WINDOW,
  REPORT_LIMITS,
  RESTART_WINDOW_SECONDS,
} from "../shared/constants.js";
import { RemedyGuard } from "./remedy-guard.js";

describe("RemedyGuard", () => {
  it("does not claim or spend restart credits during maintenance; ordinary policy resumes after expiry", () => {
    const guard = new RemedyGuard(new Set());
    let held = true;
    guard.maintenanceHeld = (name) => name === "db" && held;
    expect(guard.claim("db")).toBe(false);
    expect(guard.takeRestart("db")).toBe(false);
    expect(guard.claim("other")).toBe(true);
    held = false;
    expect(guard.claim("db")).toBe(true);
    expect(guard.takeRestart("db")).toBe(true);
  });
  it("reloads persistent recovery blocks in a reconstructed guard", async () => {
    const volumes = new Map<string, { Name: string; Labels: Record<string, string> }>();
    const store = {
      volumes: async () => [...volumes.values()],
      createVolume: async (name: string, labels: Record<string, string>) => {
        volumes.set(name, { Name: name, Labels: labels });
      },
      removeVolume: async (name: string) => {
        volumes.delete(name);
      },
    };
    await new OperationJournal(store).begin(
      "app",
      [{ name: "app", id: "original", replacementId: "replacement", running: true, restore: true }],
      null,
    );
    const guard = new RemedyGuard(new Set(), undefined, new OperationJournal(store));
    expect(await guard.rollbackOf("app")).toMatchObject({ phase: "prepared" });
    expect(await guard.rollbackOf("alias", "original")).toMatchObject({ owner: "app" });
    expect(await guard.rollbackOf("replacement")).toMatchObject({ owner: "app" });
  });

  it("retains a container hold until every owner releases it", () => {
    const guard = new RemedyGuard(new Set());
    guard.hold("dependent");
    guard.hold("dependent");
    guard.release("dependent");
    expect(guard.isHeld("dependent")).toBe(true);
    guard.release("dependent");
    expect(guard.isHeld("dependent")).toBe(false);
  });
  let now: number;
  let guard: RemedyGuard;

  beforeEach(() => {
    now = 1_000;
    guard = new RemedyGuard(new Set(["beszel"]), () => now);
  });

  it("claims once per cooldown", () => {
    expect(guard.claim("paperless")).toBe(true);
    expect(guard.claim("paperless")).toBe(false);
    now += HANDLE_COOLDOWN_SECONDS;
    expect(guard.claim("paperless")).toBe(true);
  });

  it("keeps healing away from a container while a person's action works on it, however long", () => {
    guard.hold("immich");
    now += 10 * DELIBERATE_STOP_WINDOW_SECONDS;
    expect(guard.claim("immich")).toBe(false);
    guard.release("immich");
    // What the action stopped on purpose still counts as deliberate for a while.
    expect(guard.claim("immich")).toBe(false);
    now += DELIBERATE_STOP_WINDOW_SECONDS;
    expect(guard.claim("immich")).toBe(true);
  });

  it("keeps healing away from the whole host while package runs go on, until the last one ends", () => {
    guard.holdHost();
    guard.holdHost();
    expect(guard.claim("paperless")).toBe(false);
    expect(guard.isHeld("tika")).toBe(true);

    guard.releaseHost();
    expect(guard.claim("paperless")).toBe(false);

    guard.releaseHost();
    guard.releaseHost();
    expect(guard.claim("paperless")).toBe(true);
  });

  it("ignores protected and deliberately stopped containers", () => {
    expect(guard.claim("beszel")).toBe(false);
    guard.noteKill("tika");
    expect(guard.claim("tika")).toBe(false);
    now += DELIBERATE_STOP_WINDOW_SECONDS;
    expect(guard.claim("tika")).toBe(true);
  });

  it("keeps an hourly restart budget per container", () => {
    for (let restart = 0; restart < MAX_RESTARTS_PER_WINDOW; restart += 1) {
      expect(guard.takeRestart("tika")).toBe(true);
    }
    expect(guard.takeRestart("tika")).toBe(false);
    expect(guard.takeRestart("paperless")).toBe(true);
    now += RESTART_WINDOW_SECONDS;
    expect(guard.takeRestart("tika")).toBe(true);
  });

  it("says when used-up restarts free again and when its wait ends, on the wall clock", () => {
    // The wall clock in step with the guard's own: 1_000 on the guard's is START on the wall.
    const START = 1_700_000_000_000;
    const wall = () => START + (now - 1_000) * 1_000;
    guard.claim("tika");
    guard.takeRestart("tika");
    now += HANDLE_COOLDOWN_SECONDS + 100;
    guard.claim("tika");
    guard.takeRestart("tika");
    // The first restart leaves the hour first; the wait runs from the last failure it handled.
    expect(guard.restartWait(wall())).toEqual({
      tika: { againAt: START + RESTART_WINDOW_SECONDS * 1_000, looksAgainAt: wall() + HANDLE_COOLDOWN_SECONDS * 1_000 },
    });
    now += HANDLE_COOLDOWN_SECONDS;
    expect(guard.restartWait(wall())).toEqual({
      tika: { againAt: START + RESTART_WINDOW_SECONDS * 1_000, looksAgainAt: null },
    });
    now += RESTART_WINDOW_SECONDS;
    expect(guard.restartWait(wall())).toEqual({});
  });

  it("says the restarts and the waits of as many containers as a report takes, and of none over", () => {
    const more = REPORT_LIMITS.containers + 5;
    for (let container = 0; container < more; container += 1) {
      guard.claim(`worker-${container}`);
      guard.takeRestart(`worker-${container}`);
    }

    expect(Object.keys(guard.restartsUsed())).toHaveLength(REPORT_LIMITS.containers);
    expect(Object.keys(guard.restartWait(Date.UTC(2026, 9, 20)))).toHaveLength(REPORT_LIMITS.containers);
  });

  it("restarts a third time at once after an admin's reset, and keeps counting what comes after it", () => {
    const START = 1_700_000_000_000;
    const wall = () => START + (now - 1_000) * 1_000;
    for (let restart = 0; restart < MAX_RESTARTS_PER_WINDOW; restart += 1) {
      expect(guard.claim("tika")).toBe(true);
      expect(guard.takeRestart("tika")).toBe(true);
      now += HANDLE_COOLDOWN_SECONDS;
    }
    // Its next failure finds its restarts used up: it goes to a person.
    expect(guard.claim("tika")).toBe(true);
    expect(guard.takeRestart("tika")).toBe(false);
    now += 1;
    const askedAt = wall();
    expect(guard.resetRestarts({ tika: askedAt }, wall())).toBe(true);
    now += 1;
    expect(guard.claim("tika")).toBe(true);
    expect(guard.takeRestart("tika")).toBe(true);
    // The same reset heard again, with a later answer, leaves the restart taken after it.
    now += 5;
    expect(guard.resetRestarts({ tika: askedAt }, wall())).toBe(false);
    expect(guard.restartsUsed()).toEqual({ tika: 1 });
    expect(guard.resetRestarts(undefined, wall())).toBe(false);
  });

  it("takes a reset once, though it is still to come by the control plane's clock, as after that is set back", () => {
    const START = 1_700_000_000_000;
    const AHEAD_MILLISECONDS = 5 * 60 * 1_000;
    const wall = () => START + (now - 1_000) * 1_000;
    expect(guard.claim("tika")).toBe(true);
    expect(guard.takeRestart("tika")).toBe(true);
    now += 1;
    const resets = { tika: wall() + AHEAD_MILLISECONDS };
    expect(guard.resetRestarts(resets, wall())).toBe(true);
    expect(guard.restartsUsed()).toEqual({});

    // Its next failure, a minute on, is waited after and counted, whatever the answers since repeat.
    now += 60;
    expect(guard.claim("tika")).toBe(true);
    expect(guard.takeRestart("tika")).toBe(true);
    now += 30;
    expect(guard.resetRestarts(resets, wall())).toBe(false);
    expect(guard.restartsUsed()).toEqual({ tika: 1 });
    expect(guard.claim("tika")).toBe(false);
  });

  it("forgets what came before the answer that had no word of a reset, though this host slept through the rest", () => {
    const START = 1_700_000_000_000;
    const SLEPT_MILLISECONDS = 5 * 60 * 1_000;
    const wall = () => START + (now - 1_000) * 1_000;
    for (let restart = 0; restart < MAX_RESTARTS_PER_WINDOW; restart += 1) {
      expect(guard.takeRestart("tika")).toBe(true);
    }
    now += 60;
    expect(guard.resetRestarts({}, wall())).toBe(false);

    // Asked soon after that answer, five minutes ago by the control plane's clock and ten seconds ago by this guard's.
    now += 10;
    expect(guard.resetRestarts({ tika: wall() }, wall() + SLEPT_MILLISECONDS)).toBe(true);
    expect(guard.restartsUsed()).toEqual({});
  });

  it("takes a later reset of the same container, and none a second time, though told of it again after an answer without", () => {
    const START = 1_700_000_000_000;
    const wall = () => START + (now - 1_000) * 1_000;
    expect(guard.takeRestart("tika")).toBe(true);
    now += 1;
    const first = wall();
    expect(guard.resetRestarts({ tika: first }, wall())).toBe(true);
    now += 60;
    expect(guard.takeRestart("tika")).toBe(true);
    now += 1;
    const second = wall();
    expect(guard.resetRestarts({ tika: second }, wall())).toBe(true);
    expect(guard.restartsUsed()).toEqual({});

    // As its hour ends and the control plane's clock is then set back a little.
    now += 60;
    expect(guard.takeRestart("tika")).toBe(true);
    expect(guard.resetRestarts({}, wall())).toBe(false);
    now += 30;
    expect(guard.resetRestarts({ tika: second }, wall())).toBe(false);
    expect(guard.restartsUsed()).toEqual({ tika: 1 });
  });

  it("gives a claim back, so the next failure is looked at without the wait", () => {
    expect(guard.claim("paperless")).toBe(true);
    expect(guard.claim("paperless")).toBe(false);
    guard.unclaim("paperless");
    expect(guard.claim("paperless")).toBe(true);
  });

  it("says how long the wait after a handled failure still runs, when that wait alone keeps a failure unseen", () => {
    expect(guard.waitLeft("paperless")).toBeNull();
    expect(guard.claim("paperless")).toBe(true);
    expect(guard.waitLeft("paperless")).toBe(HANDLE_COOLDOWN_SECONDS);
    now += 100;
    expect(guard.waitLeft("paperless")).toBe(HANDLE_COOLDOWN_SECONDS - 100);

    // A stop someone made is left for that reason, not for the wait.
    guard.noteKill("paperless");
    expect(guard.waitLeft("paperless")).toBeNull();
    now += DELIBERATE_STOP_WINDOW_SECONDS;
    expect(guard.waitLeft("paperless")).toBe(HANDLE_COOLDOWN_SECONDS - 100 - DELIBERATE_STOP_WINDOW_SECONDS);
    guard.hold("paperless");
    expect(guard.waitLeft("paperless")).toBeNull();
    guard.release("paperless");
    now += HANDLE_COOLDOWN_SECONDS;
    expect(guard.waitLeft("paperless")).toBeNull();
  });

  it("tells of a stop as it is noted and of an action as it lets go, though its state can no longer be saved", async () => {
    const fixture = guardStateFixture();
    const state = await GuardState.open(fixture.store, fixture.timing);
    fixture.store.createVolume = async () => {
      throw new Error("no space");
    };
    const unsaved = new RemedyGuard(new Set(), undefined, null, state);
    const told: string[] = [];
    unsaved.stopNoted = (name) => void told.push(name);

    unsaved.noteKill("paperless");
    await unsaved.persisted().catch(() => undefined);
    expect(state.unavailable()).toBe(true);
    unsaved.hold("tika");
    expect(told).toEqual(["paperless"]);
    unsaved.release("tika");

    expect(told).toEqual(["paperless", "tika"]);
  });

  it("does not re-trigger on its own restart", () => {
    guard.takeRestart("tika");
    expect(guard.claim("tika")).toBe(false);
  });

  it("tells a stop someone asked for, after a moment, from a container failing on its own", () => {
    guard.takeRestart("tika");
    const restarted = guard.now();
    expect(guard.stoppedOnPurposeSince("tika", restarted)).toBe(false);

    now += 1;
    guard.noteKill("tika");
    expect(guard.stoppedOnPurposeSince("tika", restarted)).toBe(true);
    // A kill before that moment says nothing about what happened since.
    expect(guard.stoppedOnPurposeSince("tika", guard.now())).toBe(false);

    guard.hold("paperless");
    expect(guard.stoppedOnPurposeSince("paperless", guard.now())).toBe(true);
    guard.holdHost();
    expect(guard.stoppedOnPurposeSince("immich", guard.now())).toBe(true);
  });
});

it("retains spent credits when the runner guard is reconstructed within the hour", async () => {
  const fixture = guardStateFixture();
  const state = await GuardState.open(fixture.store, fixture.timing);
  fixture.advance(RESTART_WINDOW_SECONDS);
  const before = new RemedyGuard(new Set(), undefined, null, state);
  expect(before.takeRestart("synthetic-app")).toBe(true);
  expect(before.takeRestart("synthetic-app")).toBe(true);
  await before.persisted();
  fixture.restart();
  const restored = await GuardState.open(fixture.store, fixture.timing);
  const after = new RemedyGuard(new Set(), undefined, null, restored);
  expect(after.takeRestart("synthetic-app")).toBe(false);
  expect(after.restartsUsed()).toEqual({ "synthetic-app": MAX_RESTARTS_PER_WINDOW });
});

it("keeps what a reset cleared through a restart of the runner, though nothing else changed meanwhile", async () => {
  const fixture = guardStateFixture();
  const wall = () => fixture.time.wall * 1_000;
  const state = await GuardState.open(fixture.store, fixture.timing);
  fixture.advance(RESTART_WINDOW_SECONDS);
  const before = new RemedyGuard(new Set(), undefined, null, state);
  expect(before.takeRestart("synthetic-app")).toBe(true);
  await before.persisted();
  fixture.advance(1);
  expect(before.resetRestarts({ "synthetic-app": wall() }, wall())).toBe(true);
  await before.persisted();

  fixture.restart();
  const restored = await GuardState.open(fixture.store, fixture.timing);

  expect(new RemedyGuard(new Set(), undefined, null, restored).restartsUsed()).toEqual({});
});

it("takes a reset once through a restart of the runner, whose saved state remembers it", async () => {
  const AHEAD_SECONDS = 5 * 60;
  const MILLISECONDS = 1_000;
  const fixture = guardStateFixture();
  const wall = () => fixture.time.wall * MILLISECONDS;
  const state = await GuardState.open(fixture.store, fixture.timing);
  fixture.advance(RESTART_WINDOW_SECONDS);
  const before = new RemedyGuard(new Set(), undefined, null, state);
  expect(before.takeRestart("synthetic-app")).toBe(true);
  fixture.advance(1);
  const resets = { "synthetic-app": wall() + AHEAD_SECONDS * MILLISECONDS };
  expect(before.resetRestarts(resets, wall())).toBe(true);
  fixture.advance(60);
  expect(before.takeRestart("synthetic-app")).toBe(true);
  await before.persisted();

  fixture.restart();
  const restored = await GuardState.open(fixture.store, fixture.timing);
  const after = new RemedyGuard(new Set(), undefined, null, restored);

  expect(after.resetRestarts(resets, wall())).toBe(false);
  expect(after.restartsUsed()).toEqual({ "synthetic-app": 1 });
});
