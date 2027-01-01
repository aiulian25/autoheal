import { describe, expect, it } from "vitest";
import { nextCheckAt } from "./package-check-schedule.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const ASKED = Date.UTC(2026, 11, 31, 12);

describe("when a host's next routine package check is due", () => {
  it("is never at night-only, nor before a first check was asked", () => {
    expect(nextCheckAt({ hostId: "alder", every: "nightly", lastAskedAt: ASKED, failures: 0 })).toBeNull();
    expect(nextCheckAt({ hostId: "alder", every: "1h", lastAskedAt: null, failures: 0 })).toBeNull();
  });

  it("is an interval after the last ask, at the host's own point within a tenth of it, the same each time", () => {
    const due = nextCheckAt({ hostId: "alder", every: "1h", lastAskedAt: ASKED, failures: 0 })!;
    expect(due - ASKED).toBeGreaterThanOrEqual(HOUR);
    expect(due - ASKED).toBeLessThan(HOUR + 6 * MINUTE);
    expect(nextCheckAt({ hostId: "alder", every: "1h", lastAskedAt: ASKED, failures: 0 })).toBe(due);
    // Ten hosts asked together do not all come due together.
    const hosts = ["alder", "birch", "cedar", "rowan", "orion", "hazel", "elm", "fir", "oak", "ash"];
    const times = new Set(hosts.map((hostId) => nextCheckAt({ hostId, every: "1h", lastAskedAt: ASKED, failures: 0 })));
    expect(times.size).toBeGreaterThan(5);
  });

  it("comes sooner after checks that brought nothing, then later each time, never past the interval", () => {
    const after = (failures: number, every: "1h" | "30m" = "1h") =>
      Math.floor((nextCheckAt({ hostId: "alder", every, lastAskedAt: ASKED, failures })! - ASKED) / MINUTE);
    // 5, 15, 30, then 60 minutes, each with its host's own point within a tenth of the wait.
    for (const [failures, minutes] of [
      [1, 5],
      [2, 15],
      [3, 30],
      [4, 60],
      [7, 60],
    ] as const) {
      expect(after(failures)).toBeGreaterThanOrEqual(minutes);
      expect(after(failures)).toBeLessThan(minutes * 1.1 + 1);
    }
    expect(after(4, "30m")).toBeGreaterThanOrEqual(30);
    expect(after(4, "30m")).toBeLessThan(34);
  });
});
