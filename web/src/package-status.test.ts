import { describe, expect, it } from "vitest";
import type { AssessedPackageView, HostPackagesView, JobView } from "../../src/shared/api.js";
import { PACKAGE_STATUS, packageCounts, packageStatus } from "./package-status.js";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 31, 23);

const row = (name: string, security = true): AssessedPackageView => ({
  name,
  installed: "1",
  candidate: "2",
  security,
  kind: "routine",
  held: false,
  summary: null,
  source: "noble-security",
});
// E04-05: two ordinary libtirpc rows offered, three HWE tracking rows only the full simulation lists.
const LIBTIRPC = [row("libtirpc-common"), row("libtirpc3t64")];
const HWE = [
  row("linux-generic-hwe-24.04"),
  row("linux-headers-generic-hwe-24.04"),
  row("linux-image-generic-hwe-24.04"),
];

const view = (overrides: Partial<HostPackagesView> = {}): HostPackagesView => ({
  hostId: "h1",
  facts: {
    setting: "check",
    unsupported: null,
    unattendedUpgrades: true,
    rebootPackages: [],
    kernelWaiting: null,
    timeZone: null,
    recentChanges: [],
  },
  rebootRequired: false,
  rebootUnconfirmed: false,
  lifecycle: null,
  checkedAt: NOW - 11 * HOUR,
  refreshed: true,
  refreshProblem: null,
  needsRepair: false,
  packages: [],
  keptBack: [],
  removable: [],
  automatic: [],
  unattended: [],
  forPerson: [],
  running: null,
  recent: [],
  window: { securityInWindow: true, windowStart: "03:00", windowEnd: "05:00" },
  ...overrides,
});
const check = (status: JobView["status"], completedAt: number | null): JobView =>
  ({ id: "c1", action: "check_packages", status, createdAt: NOW - HOUR, completedAt, outcome: "exit 100" }) as JobView;

describe("how a host's packages stand", () => {
  it("dates an old empty result rather than calling the host current (E01-02)", () => {
    expect(packageStatus(view(), true)).toEqual({
      kind: PACKAGE_STATUS.none,
      counts: { available: 0, security: 0, offered: 0, notOffered: 0 },
      checkedAt: NOW - 11 * HOUR,
      failedCheck: null,
    });
  });

  it("counts every package once: two offered and three not offered yet are five, all five security (E04-05)", () => {
    const counts = packageCounts(view({ packages: LIBTIRPC, keptBack: HWE }));
    expect(counts).toEqual({ available: 5, security: 5, offered: 2, notOffered: 3 });
    // One listed twice is one package; a security mark on either list makes it one security update.
    expect(packageCounts(view({ packages: [row("curl", false)], keptBack: [row("curl")] }))).toEqual({
      available: 1,
      security: 1,
      offered: 1,
      notOffered: 1,
    });
  });

  it("is not a zero where only held packages wait (E03)", () => {
    expect(packageStatus(view({ keptBack: HWE }), true)).toMatchObject({
      kind: PACKAGE_STATUS.updates,
      counts: { available: 3, offered: 0, notOffered: 3 },
    });
  });

  it.each([
    ["lists that failed to refresh (E06-08)", { refreshed: false }, PACKAGE_STATUS.sourceFailed],
    ["a refresh problem it still reported", { refreshProblem: "Could not get lock" }, PACKAGE_STATUS.sourceFailed],
    ["an audit it could not read", { auditUnknown: true }, PACKAGE_STATUS.unverified],
    ["dpkg needing repair, before a failed refresh", { needsRepair: true, refreshed: false }, PACKAGE_STATUS.repair],
  ] as const)("says first, of %s, what changes how its counts read", (_case, overrides, kind) => {
    expect(packageStatus(view(overrides), true)?.kind).toBe(kind);
  });

  it("keeps a failed check in sight though the check before it went well, and not one older than the counts", () => {
    const failed = check("failed", NOW - HOUR);
    expect(packageStatus(view({ recent: [failed] }), true)).toMatchObject({
      kind: PACKAGE_STATUS.checkFailed,
      failedCheck: failed,
    });
    expect(packageStatus(view({ recent: [check("expired", NOW - 12 * HOUR)] }), true)?.kind).toBe(PACKAGE_STATUS.none);
  });

  it("says the host is silent, and what is being done, before the counts", () => {
    expect(packageStatus(view(), false)?.kind).toBe(PACKAGE_STATUS.offline);
    // Not known whether it reports: no word on it either way.
    expect(packageStatus(view(), null)?.kind).toBe(PACKAGE_STATUS.none);
    const upgrading = { ...check("delivered", null), action: "upgrade_packages" } as JobView;
    expect(packageStatus(view({ running: upgrading }), true)?.kind).toBe(PACKAGE_STATUS.verifying);
    expect(packageStatus(view({ running: check("pending", null) }), true)?.kind).toBe(PACKAGE_STATUS.checking);
  });

  it("says nothing where its packages are not listed, and tells never checked from a first check under way", () => {
    expect(packageStatus(view({ facts: null }), true)).toBeNull();
    expect(packageStatus(view({ facts: { ...view().facts!, setting: "off" } }), true)).toBeNull();
    expect(packageStatus(view({ checkedAt: null }), true)?.kind).toBe(PACKAGE_STATUS.notChecked);
    expect(packageStatus(view({ checkedAt: null, running: check("delivered", null) }), true)?.kind).toBe(
      PACKAGE_STATUS.firstCheck,
    );
  });

  // HPU-004: a routine check past due, beyond a short grace, makes what was found outdated.
  it("calls a result outdated once its routine check is overdue, and not before", () => {
    const due = NOW - 10 * 60 * 1000;
    expect(packageStatus(view({ nextCheckAt: due }), true, NOW)?.kind).toBe(PACKAGE_STATUS.outdated);
    expect(packageStatus(view({ nextCheckAt: NOW - 60 * 1000 }), true, NOW)?.kind).toBe(PACKAGE_STATUS.none);
    expect(packageStatus(view({ nextCheckAt: null }), true, NOW)?.kind).toBe(PACKAGE_STATUS.none);
  });
});
