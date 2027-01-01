import { describe, expect, it } from "vitest";
import { hostHealth } from "../../../test/support/inventory.js";
import type { HostPowerView, HostView } from "../../shared/api.js";
import {
  HOST_HEALTH_STALE_AFTER_MILLISECONDS,
  HOST_STATE,
  MILLISECONDS_PER_MINUTE,
  MILLISECONDS_PER_SECOND,
  POWER_PHASE,
} from "../../shared/constants.js";
import type { HostHealth, PackageFacts } from "../../shared/protocol.js";
import type { PackagePlan } from "./package-rules.js";
import { bootedAt, rebootNeedOf, markerReview } from "./reboot-need.js";

const NOW = Date.UTC(2026, 11, 17, 12);
const UP_SECONDS = 600;
const BOOTED_AT = NOW - UP_SECONDS * MILLISECONDS_PER_SECOND;
const PACKAGES: PackageFacts = {
  setting: "off",
  unsupported: null,
  unattendedUpgrades: false,
  rebootPackages: [],
  kernelWaiting: null,
  timeZone: "UTC",
  recentChanges: [],
};
const NEWER_KERNEL: PackageFacts = { ...PACKAGES, kernelWaiting: "6.8.0-90-generic" };
const NAMED: PackageFacts = { ...PACKAGES, rebootPackages: ["libc6"] };
const NEEDY = { rebootRequired: true };

const host = (health: Partial<HostHealth> | null, overrides: Partial<HostView> = {}): HostView => ({
  id: "h1",
  label: "Alder",
  state: HOST_STATE.online,
  tokenHint: "abcd",
  enrolledAt: 1,
  lastHeartbeatAt: NOW,
  runnerVersion: "2.0.0",
  dryRun: false,
  eventStreamConnected: true,
  protectedContainers: [],
  restartBudget: {},
  containerAccess: null,
  health: health === null ? null : hostHealth({ uptimeSeconds: UP_SECONDS, packages: PACKAGES, ...health }),
  healthAt: health === null ? null : NOW,
  metrics: null,
  containerCount: 0,
  runningCount: 0,
  problemCount: 0,
  ...overrides,
});
const plan = (rebootRequired: boolean): PackagePlan => ({
  packages: [],
  keptBack: [],
  removable: [],
  rebootRequired,
  automatic: [],
  unattended: [],
  forPerson: [],
});
const powering = (phase: HostPowerView["phase"], requestedAt: number): Partial<HostView> => ({
  power: {
    action: "reboot",
    jobId: "j1",
    phase,
    requestedAt,
    requestedBy: "admin",
    lastSeenAt: NOW,
    finishedAt: null,
    outcome: null,
  },
});
const SINCE_IT_BOOTED = BOOTED_AT + MILLISECONDS_PER_MINUTE;
const BEFORE_IT_BOOTED = BOOTED_AT - MILLISECONDS_PER_MINUTE;
const readAgo = (milliseconds: number) => ({ healthAt: NOW - milliseconds });

describe("whether a host needs a reboot", () => {
  it.each<[string, Partial<HostHealth>, PackagePlan | null, boolean]>([
    ["nothing it says asks for one", {}, plan(false), false],
    ["its marker is there", NEEDY, null, true],
    ["a newer kernel is installed, which no package said", { packages: NEWER_KERNEL }, null, true],
    ["dnf says so", {}, plan(true), true],
    ["an older runner says only that its marker is gone", { packages: null }, null, false],
  ])("is the host's own word: %s", (_said, health, itsPlan, asked) => {
    expect(rebootNeedOf(host(health), itsPlan)).toEqual({ asked, confirmed: true });
  });

  it.each<[string, HostView, boolean]>([
    ["it never reported its system", host(null), false],
    ["its files are not mounted, so nobody can look", host({ rebootRequired: null, packages: null }), false],
    ["it is quiet", host(NEEDY, { state: HOST_STATE.silent }), true],
    ["it left the fleet", host(NEEDY, { state: HOST_STATE.revoked }), true],
    ["its reading is old", host(NEEDY, readAgo(HOST_HEALTH_STALE_AFTER_MILLISECONDS + 1)), true],
    ["its reading is old, though clean", host({}, readAgo(HOST_HEALTH_STALE_AFTER_MILLISECONDS + 1)), false],
    ["it names packages without the marker they come with", host({ packages: NAMED }), true],
  ])("waits for its next reading while %s, and keeps its last word", (_why, view, asked) => {
    expect(rebootNeedOf(view, plan(false))).toEqual({ asked, confirmed: false });
  });

  it("holds for a reading a report or two old: some carry the containers alone", () => {
    const readBefore = readAgo(HOST_HEALTH_STALE_AFTER_MILLISECONDS);
    expect(rebootNeedOf(host(NEEDY, readBefore), null)).toEqual({ asked: true, confirmed: true });
    expect(rebootNeedOf(host({}, readBefore), null)).toEqual({ asked: false, confirmed: true });
  });

  it.each([POWER_PHASE.asked, POWER_PHASE.goingDown, POWER_PHASE.offline, POWER_PHASE.starting, POWER_PHASE.off])(
    "waits for the next boot once one is asked for on this one (%s)",
    (phase) => {
      const onItsWay = powering(phase, SINCE_IT_BOOTED);
      for (const [health, itsPlan] of [
        [NEEDY, null],
        [{ packages: NEWER_KERNEL }, null],
        [{}, plan(true)],
      ] as const) {
        expect(rebootNeedOf(host(health, onItsWay), itsPlan)).toEqual({ asked: true, confirmed: false });
      }
      // Nothing to wait for: it asks for none already.
      expect(rebootNeedOf(host({}, onItsWay), null)).toEqual({ asked: false, confirmed: true });
    },
  );

  it("is confirmed again when the host refused, and on any boot begun since it was asked", () => {
    const refused = powering(POWER_PHASE.failed, SINCE_IT_BOOTED);
    expect(rebootNeedOf(host(NEEDY, refused), null)).toEqual({ asked: true, confirmed: true });
    // Back, and its containers still starting: what it says is of its new boot.
    const starting = powering(POWER_PHASE.starting, BEFORE_IT_BOOTED);
    expect(rebootNeedOf(host(NEEDY, starting), null)).toEqual({ asked: true, confirmed: true });
    expect(rebootNeedOf(host({}, starting), null)).toEqual({ asked: false, confirmed: true });
    const ready = powering(POWER_PHASE.ready, BEFORE_IT_BOOTED);
    expect(rebootNeedOf(host(NEEDY, ready), null)).toEqual({ asked: true, confirmed: true });
  });

  it("dates a boot from the reading that gave its uptime, not from reports without one since", () => {
    const unreadSince = host({}, { healthAt: NOW, lastHeartbeatAt: NOW + 10 * MILLISECONDS_PER_MINUTE });
    expect(bootedAt(unreadSince)).toBe(BOOTED_AT);
    // A host known from before readings were dated.
    expect(bootedAt(host({}, { healthAt: null }))).toBe(BOOTED_AT);
  });
});

it("preserves kernel review through missing timestamps and clock skew without suppressing later requests", () => {
  const matching = { ...PACKAGES, rebootPackages: ["linux-image-6.8.0-85-generic", "linux-base"] };
  const review = host({ ...NEEDY, packages: { ...matching, rebootMarkerAt: NOW + 30000 } }, { clockOffsetSeconds: 60 });
  expect(markerReview(review)).toContain("11:59 UTC");
  expect(markerReview(host({ ...NEEDY, packages: matching }))).toContain("time unverified");
  expect(markerReview(host({ ...NEEDY, packages: { ...matching, kernelWaiting: "6.8.0-90-generic" } }))).toBeNull();
  expect(markerReview(host({ ...NEEDY, packages: NAMED }))).toBeNull();
  expect(markerReview(host({ packages: matching }))).toBeNull();
});
