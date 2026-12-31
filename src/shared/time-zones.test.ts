import { describe, expect, it } from "vitest";
import { FALLBACK_TIME_ZONE } from "./constants.js";
import { knownTimeZone, spanEndsAt, spanStartsAt, wallClock } from "./time-zones.js";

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

describe("where a span of local time starts and ends", () => {
  const LISBON = "Europe/Lisbon";
  const reading = (month: number, day: number, hour: number, minute: number, year = 2026) => ({
    year,
    month,
    day,
    hour,
    minute,
    second: 0,
  });

  it("is where the clock shows it on an ordinary day", () => {
    const threeInTheMorning = reading(10, 21, 3, 0);
    expect(spanStartsAt(threeInTheMorning, LISBON)).toBe(Date.UTC(2026, 9, 21, 2, 0));
    expect(spanEndsAt(threeInTheMorning, LISBON)).toBe(Date.UTC(2026, 9, 21, 2, 0));
  });

  it("starts at the first and ends at the last of a time the clocks show twice as they go back", () => {
    // 25 October 2026: at 02:00 summer time Lisbon's clocks go back to 01:00, so 01:30 comes twice.
    const shownTwice = reading(10, 25, 1, 30);
    expect(spanStartsAt(shownTwice, LISBON)).toBe(Date.UTC(2026, 9, 25, 0, 30));
    expect(spanEndsAt(shownTwice, LISBON)).toBe(Date.UTC(2026, 9, 25, 1, 30));
  });

  it("starts and ends at the jump for a time the clocks skip as they go forward", () => {
    // 28 March 2027: at 01:00 Lisbon's clocks go forward to 02:00, so 01:30 never shows.
    const skipped = reading(3, 28, 1, 30, 2027);
    const jump = Date.UTC(2027, 2, 28, 1, 0);
    expect(spanStartsAt(skipped, LISBON)).toBe(jump);
    expect(spanEndsAt(skipped, LISBON)).toBe(jump);
    expect(wallClock(jump - 1, LISBON)).toMatchObject({ hour: 0, minute: 59 });
    expect(wallClock(jump, LISBON)).toMatchObject({ hour: 2, minute: 0 });
  });
});
