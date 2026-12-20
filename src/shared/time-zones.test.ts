import { describe, expect, it } from "vitest";
import { FALLBACK_TIME_ZONE } from "./constants.js";
import { knownTimeZone, wallClock } from "./time-zones.js";

describe("the zone a host's clock is read in", () => {
  it("is the one it names when this machine knows it", () => {
    expect(knownTimeZone("Europe/Lisbon")).toBe("Europe/Lisbon");
  });

  it.each([
    ["names none", null],
    ["gave no package facts at all", undefined],
    ["names one this machine has not heard of", "Mars/Jezero"],
    ["names nothing a zone could be", ""],
  ])("is UTC for a host that %s, and a clock can then be read", (_case, named) => {
    const zone = knownTimeZone(named);

    expect(zone).toBe(FALLBACK_TIME_ZONE);
    expect(wallClock(Date.UTC(2026, 9, 21, 3, 30), zone)).toMatchObject({ hour: 3, minute: 30 });
  });
});
