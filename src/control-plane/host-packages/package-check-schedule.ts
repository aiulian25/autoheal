import { createHash } from "node:crypto";
import {
  MILLISECONDS_PER_MINUTE,
  PACKAGE_CHECK_INTERVAL_MILLISECONDS,
  PACKAGE_CHECK_SCHEDULE,
  type PackageCheckEvery,
} from "../../shared/constants.js";

// A host's own point within its share of the interval, from its id: the same at every pass, different from its
// neighbours', so hosts checked at one interval do not all refresh their sources at once.
const STAGGER_BUCKETS = 1000;
function staggerOf(hostId: string, interval: number): number {
  const bucket = createHash("sha256").update(hostId).digest().readUInt32BE(0) % STAGGER_BUCKETS;
  return Math.floor((bucket / STAGGER_BUCKETS) * interval * PACKAGE_CHECK_SCHEDULE.staggerShare);
}

/** What a host's routine check is reckoned from. */
export interface ScheduleInput {
  hostId: string;
  every: PackageCheckEvery;
  // When its last package check was asked for, by anyone, for any reason; null before the first.
  lastAskedAt: number | null;
  // How many checks in a row, the newest first, brought no complete answer.
  failures: number;
}

/**
 * When a host's next routine check is due, or null where none is (the night alone, or no check yet: the first check
 * is asked apart). An interval after the last one asked, at the host's own point within it; after checks that
 * brought no complete answer, sooner, then longer each time, never longer than the interval. Reckoned from what was
 * asked, not from a clock of its own, so a restart, a busy host or an offline one leaves one check due, not a burst.
 */
export function nextCheckAt({ hostId, every, lastAskedAt, failures }: ScheduleInput): number | null {
  const interval = PACKAGE_CHECK_INTERVAL_MILLISECONDS[every];
  if (interval === null || lastAskedAt === null) return null;
  const { retryMinutes } = PACKAGE_CHECK_SCHEDULE;
  const retry = retryMinutes[Math.min(failures, retryMinutes.length) - 1];
  const wait = retry === undefined ? interval : Math.min(retry * MILLISECONDS_PER_MINUTE, interval);
  return lastAskedAt + wait + staggerOf(hostId, wait);
}
