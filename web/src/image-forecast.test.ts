import { describe, expect, it } from "vitest";
import { imageForecast } from "./image-forecast.js";

const DAY = 24 * 60 * 60 * 1000;
// A Friday at noon; the schedule's next run opens on Sunday.
const NOW = Date.UTC(2026, 11, 25, 12);
const SUNDAY = Date.UTC(2026, 11, 27, 3);
const weekly = { imageCleanup: "weekly", nextCleanupAt: SUNDAY, timeZone: "UTC" } as const;
const ordinary = { keptByUpdate: false, unusedSince: NOW - 4 * DAY };
const kept = (daysUnused: number) => ({ keptByUpdate: true, unusedSince: NOW - daysUnused * DAY });

describe("why an unused image is still here, and when it may first go", () => {
  it("has an ordinary image wait for the schedule's next run, however long it has been unused", () => {
    expect(imageForecast(ordinary, weekly, false, NOW)).toBe(
      "Goes with the next scheduled clean-up, Sunday, if still unused.",
    );
    expect(imageForecast(ordinary, { ...weekly, nextCleanupAt: null }, false, NOW)).toBe(
      "Goes with the next scheduled clean-up, if still unused.",
    );
  });

  it("keeps one an update replaced for its three days, then says the night takes it", () => {
    expect(imageForecast(kept(1), weekly, false, NOW)).toBe("Kept for going back until Sunday, then removed at night.");
    expect(imageForecast(kept(3), weekly, false, NOW)).toBe(
      "Its days for going back are over: removed in the next night window.",
    );
    // Unused before the dashboard began to note it: its days are over.
    expect(imageForecast({ keptByUpdate: true, unusedSince: null }, weekly, false, NOW)).toContain("are over");
  });

  it("says it stays where nothing is removed: the clean-up off, or a host that only watches", () => {
    expect(imageForecast(ordinary, { ...weekly, imageCleanup: "off" }, false, NOW)).toBe(
      "Stays: the clean-up is off on this host.",
    );
    expect(imageForecast(kept(9), weekly, true, NOW)).toBe("Stays: this host only watches.");
  });
});
