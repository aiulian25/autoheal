import { describe, expect, it } from "vitest";
import type { OldImageView } from "../../shared/api.js";
import {
  cleansOn,
  cleanupWindowAt,
  controlOf,
  imagesPastKeeping,
  isDatabaseImage,
  lastClosedCleanupWindow,
  nextCleanupAt,
  policyOf,
} from "./host-control.js";

const WINDOW = { securityInWindow: true, windowStart: "03:00", windowEnd: "05:00" };
const LONDON = "Europe/Lisbon";
// Thursday 22 October 2026, 13:00 in London; the clocks go back on Sunday the 25th.
const THURSDAY = Date.UTC(2026, 9, 22, 12, 0);
const SUNDAY_OPENS = Date.UTC(2026, 9, 25, 3, 0);
const FIRST_OF_NOVEMBER_OPENS = Date.UTC(2026, 10, 1, 3, 0);
const DAY = 24 * 60 * 60 * 1000;

// A host's two defaults: when a container dies, and when a new image is out.
const ASK = { restart: "ask", update: "ask" } as const;
const RESTART = { restart: "restart", update: "ask" } as const;
const BOTH = { restart: "restart", update: "apply" } as const;

describe("what a container may have Autoheal do on its own", () => {
  const app = { name: "attic", image: "ghcr.io/lmmendes/attic:2.7.0", updatePolicy: null };

  it("takes its host's default until someone answers for it, and then that answer", () => {
    expect(controlOf(app, false, undefined, ASK)).toEqual({
      restart: "ask",
      update: "ask",
      restartLock: null,
      updateLock: null,
    });
    expect(controlOf(app, false, undefined, RESTART)).toMatchObject({ restart: "restart", update: "ask" });
    expect(controlOf(app, false, undefined, BOTH)).toMatchObject({ restart: "restart", update: "apply" });
    expect(controlOf(app, false, { restart: "ask", update: "apply" }, RESTART)).toMatchObject({
      restart: "ask",
      update: "apply",
    });
  });

  it("answers its host's two questions apart: asking first when one dies, yet applying a safe new image", () => {
    expect(controlOf(app, false, undefined, { restart: "ask", update: "apply" })).toMatchObject({
      restart: "ask",
      update: "apply",
    });
  });

  it("only tells, or never updates, when its host or its own answer says so", () => {
    const quiet = { restart: "tell", update: "never" } as const;
    expect(controlOf(app, false, undefined, quiet)).toMatchObject({ restart: "tell", update: "never" });
    expect(policyOf(controlOf(app, false, undefined, quiet))).toBe("off");
    expect(controlOf(app, false, { restart: "restart", update: "ask" }, quiet)).toMatchObject({
      restart: "restart",
      update: "ask",
    });
    expect(controlOf(app, false, { restart: "tell", update: "never" }, BOTH)).toMatchObject({
      restart: "tell",
      update: "never",
    });
  });

  it("reads a label's auto or ask until someone answers for it", () => {
    expect(controlOf({ ...app, updatePolicy: "auto" }, false, undefined, ASK).update).toBe("apply");
    expect(controlOf({ ...app, updatePolicy: "ask" }, false, undefined, BOTH).update).toBe("ask");
    expect(controlOf({ ...app, updatePolicy: "auto" }, false, { restart: "restart", update: "ask" }, ASK).update).toBe(
      "ask",
    );
  });

  it("locks what the host's .env, a label or the database rule fixes", () => {
    const everything = { restart: "restart", update: "apply" } as const;
    expect(controlOf(app, true, everything, BOTH)).toEqual({
      restart: "ask",
      update: "ask",
      restartLock: "protected",
      updateLock: "protected",
    });
    const offByLabel = controlOf({ ...app, updatePolicy: "off" }, false, everything, BOTH);
    expect(offByLabel).toMatchObject({ restart: "restart", update: "ask", updateLock: "labelled_off" });
    expect(policyOf(offByLabel)).toBe("off");
    const database = controlOf({ name: "attic-postgres", image: "postgres:16-alpine" }, false, everything, BOTH);
    expect(database).toMatchObject({ restart: "restart", update: "ask", updateLock: "database" });
    expect(policyOf(database)).toBe("ask");
  });

  it.each(["attic-autoheal-old", "autoheal-autoheal-previous"])(
    "fixes both answers of the old container an update keeps aside (%s), and never updates it",
    (name) => {
      const parked = { ...app, name, updatePolicy: "auto" as const };
      const control = controlOf(parked, false, { restart: "restart", update: "apply" }, BOTH);

      expect(control).toEqual({ restart: "ask", update: "ask", restartLock: "parked", updateLock: "parked" });
      expect(policyOf(control)).toBe("off");
    },
  );

  it("gives the update rules auto only for a container Autoheal may update on its own", () => {
    expect(policyOf(controlOf(app, false, { restart: "ask", update: "apply" }, ASK))).toBe("auto");
    expect(policyOf(controlOf(app, false, undefined, ASK))).toBe("ask");
  });

  it.each([
    ["postgres:16-alpine", true],
    ["ghcr.io/immich-app/postgres:14", true],
    ["bitnami/postgresql:16", true],
    ["redis:7-alpine", true],
    ["registry.lan:5000/mariadb@sha256:0123", true],
    ["valkey/valkey:8", true],
    ["nginx:latest", false],
    ["ghcr.io/lmmendes/attic:2.7.0", false],
  ])("knows %s as a database's image: %s", (image, database) => {
    expect(isDatabaseImage(image)).toBe(database);
  });
});

describe("the images containers ran before an update", () => {
  const image = (id: string, keptByUpdate: boolean, unusedSince: number | null): OldImageView => ({
    id,
    tags: [],
    repository: null,
    sizeBytes: 1,
    createdAt: 0,
    keptByUpdate,
    unusedSince,
  });

  it("have been kept long enough after three days, and so has one unused since before that was noted", () => {
    const images = [
      image("three-days", true, THURSDAY - 3 * DAY),
      image("almost", true, THURSDAY - 3 * DAY + 1),
      image("before-it-was-noted", true, null),
      image("never-kept", false, THURSDAY - 30 * DAY),
    ];
    expect(imagesPastKeeping(images, THURSDAY)).toEqual(["three-days", "before-it-was-noted"]);
  });
});

describe("when unused images are removed", () => {
  const sunday = { year: 2026, month: 10, day: 25 };

  it("cleans only on a Sunday, the first of the month for monthly, and once in its period", () => {
    expect(cleansOn("weekly", sunday, SUNDAY_OPENS, null)).toBe(true);
    expect(cleansOn("weekly", { year: 2026, month: 10, day: 24 }, SUNDAY_OPENS, null)).toBe(false);
    expect(cleansOn("off", sunday, SUNDAY_OPENS, null)).toBe(false);
    expect(cleansOn("monthly", sunday, SUNDAY_OPENS, null)).toBe(false);
    expect(cleansOn("monthly", { year: 2026, month: 11, day: 1 }, FIRST_OF_NOVEMBER_OPENS, null)).toBe(true);
    expect(cleansOn("weekly", sunday, SUNDAY_OPENS, SUNDAY_OPENS - 7 * DAY)).toBe(true);
    expect(cleansOn("fortnightly", sunday, SUNDAY_OPENS, SUNDAY_OPENS - 7 * DAY)).toBe(false);
  });

  it("opens next in the host's window, on its own clock across the change to winter time", () => {
    expect(nextCleanupAt("weekly", null, LONDON, WINDOW, THURSDAY)).toBe(SUNDAY_OPENS);
    expect(nextCleanupAt("monthly", null, LONDON, WINDOW, THURSDAY)).toBe(FIRST_OF_NOVEMBER_OPENS);
    expect(nextCleanupAt("fortnightly", SUNDAY_OPENS - 7 * DAY, LONDON, WINDOW, THURSDAY)).toBe(
      FIRST_OF_NOVEMBER_OPENS,
    );
    expect(nextCleanupAt("off", null, LONDON, WINDOW, THURSDAY)).toBeNull();
  });

  it("counts a window by the day it opens, so one that runs past midnight cleans on Sunday night, not Saturday's", () => {
    const LATE = { securityInWindow: true, windowStart: "23:00", windowEnd: "02:00" };
    const UTC = "UTC";
    const saturdayOpens = Date.UTC(2026, 9, 24, 23, 0);
    const sundayOpens = Date.UTC(2026, 9, 25, 23, 0);
    const HOUR = 60 * 60 * 1000;
    // Sunday 00:30 is inside the window that opened on Saturday: not the schedule's, which opens that evening.
    const earlySunday = Date.UTC(2026, 9, 25, 0, 30);
    expect(cleanupWindowAt("weekly", null, UTC, LATE, earlySunday)).toEqual({
      opensAt: sundayOpens,
      closesAt: sundayOpens + 3 * HOUR,
    });
    expect(nextCleanupAt("weekly", null, UTC, LATE, earlySunday)).toBe(sundayOpens);
    // Monday 00:30 is still Sunday's window: open now.
    const earlyMonday = Date.UTC(2026, 9, 26, 0, 30);
    expect(cleanupWindowAt("weekly", null, UTC, LATE, earlyMonday)?.opensAt).toBe(sundayOpens);
    expect(nextCleanupAt("weekly", null, UTC, LATE, earlyMonday)).toBe(earlyMonday);
    // Once it has closed, the last closed one is Sunday's, and never Saturday's.
    expect(lastClosedCleanupWindow("weekly", UTC, LATE, earlyMonday)?.opensAt).toBe(sundayOpens - 7 * DAY);
    expect(lastClosedCleanupWindow("weekly", UTC, LATE, earlyMonday + 2 * HOUR)?.opensAt).toBe(sundayOpens);
    expect(saturdayOpens).toBeLessThan(earlySunday);
  });

  it("keeps to the host's own clock across the change to summer time, and has no window while off", () => {
    // The last Sunday of March 2027: 03:00 in Lisbon is 02:00 UTC from that night on.
    const beforeChange = Date.UTC(2027, 2, 25, 12, 0);
    expect(nextCleanupAt("weekly", null, LONDON, WINDOW, beforeChange)).toBe(Date.UTC(2027, 2, 28, 2, 0));
    expect(cleanupWindowAt("off", null, LONDON, WINDOW, THURSDAY)).toBeNull();
    expect(lastClosedCleanupWindow("off", LONDON, WINDOW, THURSDAY)).toBeNull();
  });

  describe("with a clock change inside the window", () => {
    const NIGHT = { securityInWindow: true, windowStart: "00:00", windowEnd: "03:00" };

    it("keeps its local times as the clocks go back: four hours, still open at half past two", () => {
      // Sunday 25 October 2026: midnight is summer time, 23:00 UTC on Saturday; 03:00 is winter time.
      const halfPastTwo = Date.UTC(2026, 9, 25, 2, 30);
      expect(cleanupWindowAt("weekly", null, LONDON, NIGHT, halfPastTwo)).toEqual({
        opensAt: Date.UTC(2026, 9, 24, 23, 0),
        closesAt: Date.UTC(2026, 9, 25, 3, 0),
      });
      expect(nextCleanupAt("weekly", null, LONDON, NIGHT, halfPastTwo)).toBe(halfPastTwo);
    });

    it("keeps its local times as the clocks go forward: two hours, then the next Sunday's", () => {
      // Sunday 28 March 2027: midnight is winter time; 03:00 is summer time, 02:00 UTC.
      expect(cleanupWindowAt("weekly", null, LONDON, NIGHT, Date.UTC(2027, 2, 27, 12, 0))).toEqual({
        opensAt: Date.UTC(2027, 2, 28, 0, 0),
        closesAt: Date.UTC(2027, 2, 28, 2, 0),
      });
      expect(cleanupWindowAt("weekly", null, LONDON, NIGHT, Date.UTC(2027, 2, 28, 2, 0))?.opensAt).toBe(
        Date.UTC(2027, 3, 3, 23, 0),
      );
    });

    it("ends on the next day where it runs past midnight, an hour later than its length would say", () => {
      const ALL_DAY = { securityInWindow: true, windowStart: "00:30", windowEnd: "00:15" };
      // Sunday's opens at 00:30 summer time; the clocks go back; it ends at 00:15 on Monday, winter time.
      expect(cleanupWindowAt("weekly", null, LONDON, ALL_DAY, Date.UTC(2026, 9, 25, 23, 45))).toEqual({
        opensAt: Date.UTC(2026, 9, 24, 23, 30),
        closesAt: Date.UTC(2026, 9, 26, 0, 15),
      });
    });

    it("opens at the first of a time the clocks show twice, and at the jump for one they skip", () => {
      const FROM_HALF_PAST_ONE = { securityInWindow: true, windowStart: "01:30", windowEnd: "03:00" };
      expect(cleanupWindowAt("weekly", null, LONDON, FROM_HALF_PAST_ONE, Date.UTC(2026, 9, 24, 12, 0))).toEqual({
        opensAt: Date.UTC(2026, 9, 25, 0, 30),
        closesAt: Date.UTC(2026, 9, 25, 3, 0),
      });
      expect(cleanupWindowAt("weekly", null, LONDON, FROM_HALF_PAST_ONE, Date.UTC(2027, 2, 27, 12, 0))).toEqual({
        opensAt: Date.UTC(2027, 2, 28, 1, 0),
        closesAt: Date.UTC(2027, 2, 28, 2, 0),
      });
    });
  });

  it("does not let a clean-up that never finished use up the week: only one done does", () => {
    const duringWindow = SUNDAY_OPENS + 30 * 60 * 1000;
    // An attempt that failed leaves the last one done where it was, a week back: the window is still this one.
    expect(cleanupWindowAt("weekly", SUNDAY_OPENS - 7 * DAY, LONDON, WINDOW, duringWindow)?.opensAt).toBe(SUNDAY_OPENS);
    expect(cleanupWindowAt("weekly", SUNDAY_OPENS + 60_000, LONDON, WINDOW, duringWindow)?.opensAt).toBe(
      FIRST_OF_NOVEMBER_OPENS,
    );
  });

  it("is now while its window is open and nothing ran yet, and next week once it has", () => {
    const duringWindow = SUNDAY_OPENS + 30 * 60 * 1000;
    expect(nextCleanupAt("weekly", null, LONDON, WINDOW, duringWindow)).toBe(duringWindow);
    expect(nextCleanupAt("weekly", SUNDAY_OPENS, LONDON, WINDOW, duringWindow)).toBe(FIRST_OF_NOVEMBER_OPENS);
  });
});

// FIX-115: the page's next clean-up is a moment the scheduler would act at, across both clock changes.
describe("the next clean-up where a clock change falls on the window", () => {
  const NARROW = { securityInWindow: true, windowStart: "01:30", windowEnd: "01:45" };
  const next = (now: number) => nextCleanupAt("weekly", null, LONDON, NARROW, now);

  // Sunday 25 October 2026: 01:30 to 01:45 comes at 00:30 and again at 01:30 UTC.
  it("is now inside either reading of a window the clocks repeat, and the second opening between them", () => {
    const utc = (hour: number, minute: number) => Date.UTC(2026, 9, 25, hour, minute);
    expect(next(utc(0, 35))).toBe(utc(0, 35));
    // 01:50 and then 01:10 on the host's clock: the scheduler starts nothing, and the page does not say now.
    expect(next(utc(0, 50))).toBe(utc(1, 30));
    expect(next(utc(1, 10))).toBe(utc(1, 30));
    expect(next(utc(1, 35))).toBe(utc(1, 35));
    // Past its last close: next Sunday, by then on winter time.
    expect(next(utc(1, 46))).toBe(Date.UTC(2026, 10, 1, 1, 30));
  });

  // Sunday 29 March 2026: the clocks jump from 01:00 to 02:00 at 01:00 UTC, over all of 01:30 to 01:45.
  it("is the next real Sunday where the clocks jump right over this Sunday's window", () => {
    const beforeTheJump = Date.UTC(2026, 2, 29, 0, 59);
    const nextSunday = Date.UTC(2026, 3, 5, 0, 30);
    expect(next(beforeTheJump)).toBe(nextSunday);
    expect(cleanupWindowAt("weekly", null, LONDON, NARROW, beforeTheJump)).toEqual({
      opensAt: nextSunday,
      closesAt: nextSunday + 15 * 60_000,
    });
    expect(next(Date.UTC(2026, 2, 26, 12, 0))).toBe(nextSunday);
    // Nothing was missed in a window that never opened: the last one that closed is the Sunday before's.
    expect(lastClosedCleanupWindow("weekly", LONDON, NARROW, Date.UTC(2026, 2, 30, 12, 0))?.opensAt).toBe(
      Date.UTC(2026, 2, 22, 1, 30),
    );
  });

  it("keeps the part of a window the clocks jump into the middle of", () => {
    // 00:30 to 01:30 on that Sunday ends at the jump, half an hour in.
    const half = { securityInWindow: true, windowStart: "00:30", windowEnd: "01:30" };
    const opens = Date.UTC(2026, 2, 29, 0, 30);
    expect(cleanupWindowAt("weekly", null, LONDON, half, opens - 60_000)).toEqual({
      opensAt: opens,
      closesAt: Date.UTC(2026, 2, 29, 1, 0),
    });
    expect(nextCleanupAt("weekly", null, LONDON, half, opens + 60_000)).toBe(opens + 60_000);
  });
});
