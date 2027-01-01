import { describe, expect, it } from "vitest";
import type { PackageCheck, PackageUpdate } from "../../shared/protocol.js";
import { INCOMPLETE_CHECK, observe, withoutVerifying, type Observation } from "./package-observations.js";

const update = (name: string): PackageUpdate => ({
  name,
  installed: "1",
  candidate: "2",
  security: true,
  summary: "a package",
  origins: ["noble-security"],
});
const check = (overrides: Partial<PackageCheck> = {}): PackageCheck => ({
  refreshed: true,
  refreshProblem: null,
  needsRepair: false,
  upgradable: [],
  keptBack: [],
  removable: [],
  rebootRequired: null,
  ...overrides,
});
const FIVE = ["libtirpc-common", "libtirpc3t64", "curl", "openssl", "tzdata"].map(update);
const kept = (overrides: Partial<Observation> = {}): Observation => ({
  checkedAt: 1_000,
  check: check({ upgradable: FIVE }),
  sequence: 7,
  attemptedAt: 1_000,
  attemptJobId: "b",
  attemptProblem: null,
  coverage: "complete",
  revision: 3,
  verifying: null,
  sourcesRefreshedAt: 1_000,
  ...overrides,
});

describe("what a check's answer makes of the evidence kept", () => {
  it("lets no older, equal or unnumbered answer replace numbered evidence: a late answer is history (E09)", () => {
    for (const sequence of [6, 7, null]) {
      expect(observe(kept(), { jobId: "a", sequence, at: 2_000 }, check())).toBeNull();
    }
  });

  it("takes an answer as before where neither has a number, evidence kept before checks were numbered", () => {
    const next = observe(kept({ sequence: null, coverage: null }), { jobId: "a", sequence: null, at: 2_000 }, check());
    expect(next).toMatchObject({ checkedAt: 2_000, coverage: "complete", sequence: null });
  });

  it("makes a newer complete answer the evidence, as of its arrival, and settles what a change awaited", () => {
    const next = observe(
      kept({ verifying: { packages: ["curl"], removed: false } }),
      { jobId: "c", sequence: 8, at: 2_000 },
      check(),
    );
    expect(next).toEqual({
      checkedAt: 2_000,
      check: check(),
      sequence: 8,
      attemptedAt: 2_000,
      attemptJobId: "c",
      attemptProblem: null,
      coverage: "complete",
      revision: 4,
      verifying: null,
      sourcesRefreshedAt: 2_000,
    });
  });

  it("keeps the lists and their time where an answer's lists were not refreshed, taking its dpkg word (E08)", () => {
    const failed = check({ refreshed: false, refreshProblem: "Temporary failure resolving 'archive.ubuntu.com'" });
    const next = observe(kept(), { jobId: "c", sequence: 8, at: 2_000 }, { ...failed, needsRepair: true });
    expect(next).toMatchObject({
      checkedAt: 1_000,
      coverage: "complete",
      attemptedAt: 2_000,
      attemptProblem: "Temporary failure resolving 'archive.ubuntu.com'",
      sequence: 8,
    });
    expect(next!.check.upgradable).toEqual(FIVE);
    expect(next!.check.needsRepair).toBe(true);
    expect(next!.check.refreshed).toBe(false);
  });

  it("keeps a first incomplete answer as partial, never as a complete zero, and says why", () => {
    const next = observe(null, { jobId: "a", sequence: 1, at: 2_000 }, check({ refreshed: false }));
    expect(next).toMatchObject({
      checkedAt: 2_000,
      coverage: "partial",
      attemptProblem: INCOMPLETE_CHECK,
      revision: 1,
    });
  });

  it("puts what a change awaits a check of out of the lists, and a removal's list too", () => {
    const evidence = check({
      upgradable: FIVE,
      keptBack: [update("tzdata")],
      removable: [{ name: "linux-image-old", installed: "1" }],
    });
    const shown = withoutVerifying(evidence, { packages: ["curl", "tzdata"], removed: true });
    expect(shown.upgradable.map(({ name }) => name)).toEqual(["libtirpc-common", "libtirpc3t64", "openssl"]);
    expect([shown.keptBack, shown.removable]).toEqual([[], []]);
    expect(withoutVerifying(evidence, null)).toBe(evidence);
  });

  // HPU-003: a check that could not see everything is partial, and never empties what was not offered before.
  it("keeps a refreshed check that could not see everything as partial, with its new offers and the old kept back", () => {
    const before = kept({ check: check({ upgradable: [], keptBack: [update("linux-generic-hwe-24.04")] }) });
    const next = observe(
      before,
      { jobId: "c", sequence: 8, at: 2_000 },
      check({ upgradable: [update("libtirpc3t64")], gaps: ["dist-upgrade"] }),
    );
    expect(next).toMatchObject({ checkedAt: 2_000, coverage: "partial", attemptProblem: "dist-upgrade" });
    expect(next!.check.upgradable.map(({ name }) => name)).toEqual(["libtirpc3t64"]);
    expect(next!.check.keptBack.map(({ name }) => name)).toEqual(["linux-generic-hwe-24.04"]);
  });

  it("takes a truncated or mixed check's lists as read, but never as complete", () => {
    for (const gap of ["truncated", "changed-during-check"] as const) {
      const next = observe(kept(), { jobId: "c", sequence: 8, at: 2_000 }, check({ gaps: [gap] }));
      expect(next).toMatchObject({ coverage: "partial", check: { keptBack: [] } });
    }
  });

  // HPU-004: a check of the lists as they were is read, but is no refresh of the sources.
  it("takes a rescan's lists as of its arrival, the sources' refresh time staying the last refresh's", () => {
    const next = observe(
      kept({ sourcesRefreshedAt: 500 }),
      { jobId: "r", sequence: 8, at: 2_000 },
      check({ refreshed: false, rescanned: true, upgradable: [update("curl")] }),
    );
    expect(next).toMatchObject({
      checkedAt: 2_000,
      coverage: "complete",
      sourcesRefreshedAt: 500,
      attemptProblem: null,
    });
    expect(next!.check.upgradable.map(({ name }) => name)).toEqual(["curl"]);
    const refreshed = observe(kept(), { jobId: "c", sequence: 9, at: 3_000 }, check());
    expect(refreshed?.sourcesRefreshedAt).toBe(3_000);
  });
});
