import { sha256Hex } from "../../shared/hash.js";
import { PACKAGE_NOTICE_LIMITS, PACKAGE_NOTICES, type PackageNoticeMode } from "../../shared/constants.js";

/** A package as a notice compares it: what it is, the version offered, and how it stands. */
export interface NoticeEntry {
  name: string;
  architecture: string | null;
  candidate: string;
  security: boolean;
  // Offered by the package manager now, not only listed apart.
  offered: boolean;
}

// The last confirmed packages of a host, by what each is: its security mark and whether it was offered.
export type NoticeBaseline = Record<string, { security: boolean; offered: boolean }>;

// Which package and which version of it: the same candidate is the same news, whatever order or time it came in.
const identityOf = (manager: string, entry: NoticeEntry) =>
  [manager, entry.name, entry.architecture ?? "", entry.candidate].join(" ");

/** What the next comparison starts from: the confirmed packages, at most a bounded number of them. */
export function baselineOf(manager: string, entries: readonly NoticeEntry[]): NoticeBaseline {
  const sorted = entries
    .map((entry) => [identityOf(manager, entry), { security: entry.security, offered: entry.offered }] as const)
    .sort(([first], [second]) => first.localeCompare(second))
    .slice(0, PACKAGE_NOTICE_LIMITS.kept);
  return Object.fromEntries(sorted);
}

/**
 * What is news since the baseline: a version not there before, one newly marked security, and in the mode for every
 * update, one newly offered. In the security mode only security fixes are. Nothing where there is no baseline yet:
 * the first confirmed packages are the starting point, never a flood.
 */
export function newSince(
  baseline: NoticeBaseline | null,
  manager: string,
  entries: readonly NoticeEntry[],
  mode: PackageNoticeMode,
): NoticeEntry[] {
  if (baseline === null || mode === PACKAGE_NOTICES.tasks) return [];
  const fresh = entries.filter((entry) => {
    const before = baseline[identityOf(manager, entry)];
    if (before === undefined) return true;
    const turnedSecurity = entry.security && !before.security;
    const turnedOffered = mode === PACKAGE_NOTICES.all && entry.offered && !before.offered;
    return turnedSecurity || turnedOffered;
  });
  return mode === PACKAGE_NOTICES.security ? fresh.filter(({ security }) => security) : fresh;
}

/** One key for one batch of news on one host: the same batch told again, after a retry or a restart, is one event. */
export function noticeKey(hostId: string, manager: string, entries: readonly NoticeEntry[]): string {
  const identities = entries.map((entry) => identityOf(manager, entry)).sort();
  return sha256Hex(JSON.stringify([hostId, identities]));
}
