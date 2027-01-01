import { describe, expect, it } from "vitest";
import { containerSnapshot } from "../../../test/support/inventory.js";
import type { HostRow } from "../hosts/hosts-service.js";
import { beforeReboot, checkRecovery, recoveryNotice } from "./service-recovery.js";

// FIX-236: what a reboot's recovery is judged on is the list of containers, and nothing a report left out beside it.
const NOW = Date.UTC(2026, 11, 31, 12, 0);
const running = (name: string, health: "healthy" | "none" | "unhealthy" = "healthy") =>
  containerSnapshot({ name, state: "running", health });
const hostWith = (overrides: Partial<HostRow> = {}) =>
  ({
    docker: true,
    containersJson: JSON.stringify([
      running("app"),
      running("db", "none"),
      containerSnapshot({ name: "old", state: "exited" }),
    ]),
    containersStaleSince: null,
    reportTrimmedJson: null,
    dockerLostAt: null,
    eventStreamConnected: true,
    lastHeartbeatAt: NOW,
    healthAt: NOW,
    ...overrides,
  }) as HostRow;
const leftOut = (...parts: string[]) => JSON.stringify(parts);

describe("what a host ran before a reboot", () => {
  it("is every running container, whatever else its last report left out to fit", () => {
    const whole = beforeReboot(hostWith());
    expect(JSON.parse(whole!)).toEqual({ expected: ["app", "db"] });
    for (const parts of [["topology"], ["topology", "stackDrift", "unusedImages", "networks", "volumes"], ["host"]]) {
      expect(beforeReboot(hostWith({ reportTrimmedJson: leftOut(...parts) }))).toBe(whole);
    }
  });

  it("is not known when the list of containers is not that moment's, or Docker was gone", () => {
    expect(JSON.parse(beforeReboot(hostWith({ containersStaleSince: NOW - 60_000 }))!)).toEqual({ expected: null });
    expect(JSON.parse(beforeReboot(hostWith({ dockerLostAt: NOW - 60_000 }))!)).toEqual({ expected: null });
    expect(beforeReboot(hostWith({ docker: false }))).toBeNull();
  });
});

describe("whether its services are back after it", () => {
  const baseline = beforeReboot(hostWith())!;

  it("is yes at once when all of them run and are well, with or without parts of the report left out", () => {
    for (const reportTrimmedJson of [null, leftOut("topology"), leftOut("networks", "volumes")]) {
      const checked = checkRecovery(baseline, hostWith({ reportTrimmedJson }), NOW);
      expect(checked).toMatchObject({ missing: [], recoveredAt: NOW });
      expect(recoveryNotice(JSON.stringify(checked), NOW)).toBeNull();
    }
  });

  it("names the ones not back yet, and a baseline taken with a part left out is judged the same", () => {
    const afterwards = hostWith({ containersJson: JSON.stringify([running("app"), running("db", "unhealthy")]) });
    const fromTrimmed = beforeReboot(hostWith({ reportTrimmedJson: leftOut("topology") }))!;
    expect(checkRecovery(fromTrimmed, afterwards, NOW)).toEqual(checkRecovery(baseline, afterwards, NOW));
    expect(checkRecovery(baseline, afterwards, NOW)).toMatchObject({ missing: ["db"] });
  });

  it.each([
    ["the list of containers is from an earlier report", { containersStaleSince: NOW - 60_000 }],
    ["Docker is gone", { dockerLostAt: NOW - 60_000 }],
    ["the runner does not hear Docker's events", { eventStreamConnected: false }],
    ["this report left out the host's own facts", { healthAt: NOW - 60_000, reportTrimmedJson: leftOut("host") }],
  ])("is not known while %s", (_why, overrides) => {
    const checked = checkRecovery(baseline, hostWith(overrides), NOW);
    expect(checked.missing).toEqual(["inventory unverified"]);
    expect(checked.recoveredAt).toBeUndefined();
  });

  it("stays not known for a baseline that was not known, however well what runs now is: none is made from survivors", () => {
    const unknown = beforeReboot(hostWith({ containersStaleSince: NOW - 60_000 }))!;
    const checked = checkRecovery(unknown, hostWith(), NOW);
    expect(checked).toMatchObject({ expected: null, missing: ["inventory unverified"] });
    expect(checked.recoveredAt).toBeUndefined();
    const later = checkRecovery(JSON.stringify(checked), hostWith(), NOW + 121_000);
    expect(later).toMatchObject({ expected: null, missing: ["inventory unverified"] });
    expect(recoveryNotice(JSON.stringify(later), NOW + 121_000)?.overdue).toBe(true);
  });
});
