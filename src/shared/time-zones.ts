import {
  FALLBACK_TIME_ZONE,
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_MINUTE,
  MILLISECONDS_PER_SECOND,
  UTC_MINUTE_FORMAT,
} from "./constants.js";

/** A time as a clock on the wall shows it, in one time zone. Months count from 1. */
export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const WALL_CLOCK_FIELDS = ["year", "month", "day", "hour", "minute", "second"] as const;

/** A moment to the minute in UTC, as "2026-10-24 14:02 UTC". */
export const utcMinute = (at: number) => {
  const { isoMinuteLength, dateTimeSeparator, joiner, zone } = UTC_MINUTE_FORMAT;
  return `${new Date(at).toISOString().slice(0, isoMinuteLength).replace(dateTimeSeparator, joiner)}${joiner}${zone}`;
};

export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/**
 * The zone to read a host's clock in: the one it names, or UTC where it names none or one this machine's time-zone
 * data does not know, as a runner on newer data than the control plane's may. A clock asked for such a zone throws.
 */
export const knownTimeZone = (name: string | null | undefined): string =>
  name !== null && name !== undefined && isTimeZone(name) ? name : FALLBACK_TIME_ZONE;

/** What a clock in `timeZone` shows at this instant. */
export function wallClock(instant: number, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(instant));
  const field = (name: (typeof WALL_CLOCK_FIELDS)[number]) =>
    Number(parts.find((part) => part.type === name)?.value ?? 0);
  return {
    year: field("year"),
    month: field("month"),
    day: field("day"),
    hour: field("hour"),
    minute: field("minute"),
    second: field("second"),
  };
}

const asIfUtc = (wall: WallClock) => Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);

// How far ahead of UTC the zone's clocks are at this instant.
const offsetAt = (instant: number, timeZone: string) =>
  asIfUtc(wallClock(instant, timeZone)) - Math.floor(instant / MILLISECONDS_PER_SECOND) * MILLISECONDS_PER_SECOND;

/**
 * The instant a clock in `timeZone` showed this time. The zone's offset is taken twice, the second time
 * at the first guess, which settles it on both sides of a daylight-saving change. A time the change
 * skips or repeats comes out as one of its two readings.
 */
export function instantOf(wall: WallClock, timeZone: string): number {
  const guess = asIfUtc(wall) - offsetAt(asIfUtc(wall), timeZone);
  return asIfUtc(wall) - offsetAt(guess, timeZone);
}

/**
 * Where a span of local time starts or ends at this reading, so that the span holds every moment its clock reads
 * inside it: of a reading a clock change repeats, `pick` chooses; one it skips is the moment the clocks jump past it.
 * Clock changes fall on whole minutes.
 */
function edgeAt(wall: WallClock, timeZone: string, pick: (readings: number[]) => number): number {
  const local = asIfUtc(wall);
  // The offsets a day either side, which differ where a clock change falls between them.
  const before = offsetAt(local - MILLISECONDS_PER_DAY, timeZone);
  const after = offsetAt(local + MILLISECONDS_PER_DAY, timeZone);
  const readings = [local - before, local - after]
    .filter((instant) => asIfUtc(wallClock(instant, timeZone)) === local)
    .toSorted((left, right) => left - right);
  if (readings.length > 0) return pick(readings);
  // Skipped: the clocks read short of it on the old offset's side of the jump, and past it on the new one's.
  let early = local - after;
  let late = local - before;
  while (late - early > MILLISECONDS_PER_MINUTE) {
    const middle = early + Math.floor((late - early) / 2 / MILLISECONDS_PER_MINUTE) * MILLISECONDS_PER_MINUTE;
    if (asIfUtc(wallClock(middle, timeZone)) < local) early = middle;
    else late = middle;
  }
  return late;
}

/** When a span of local time from this reading starts: the first time the clock shows it, where a change repeats it. */
export const spanStartsAt = (wall: WallClock, timeZone: string) => edgeAt(wall, timeZone, (readings) => readings[0]!);

/** When a span of local time up to this reading ends: the last time the clock shows it, where a change repeats it. */
export const spanEndsAt = (wall: WallClock, timeZone: string) => edgeAt(wall, timeZone, (readings) => readings.at(-1)!);
