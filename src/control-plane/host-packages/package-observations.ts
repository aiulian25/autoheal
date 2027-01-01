import { PACKAGE_CHECK_GAP, PACKAGE_COVERAGE, type PackageCoverage } from "../../shared/constants.js";
import type { PackageCheck } from "../../shared/protocol.js";

/** What a change finished on the host and a check has yet to confirm: the packages it installed, or a removal. */
export interface Verifying {
  packages: string[];
  removed: boolean;
}

/** The evidence kept of a host's packages, and what is known of the check it came from. */
export interface Observation {
  // When the lists kept were confirmed: never moved by a check that did not bring complete ones.
  checkedAt: number;
  check: PackageCheck;
  // The number of the check the evidence is from; null for evidence kept before checks were numbered.
  sequence: number | null;
  attemptedAt: number | null;
  attemptJobId: string | null;
  attemptProblem: string | null;
  // Null where it was kept before completeness was recorded: of unknown completeness until checked again.
  coverage: PackageCoverage | null;
  revision: number;
  verifying: Verifying | null;
  // When a check last refreshed the package sources: a check of the lists as they were never moves it.
  sourcesRefreshedAt: number | null;
}

/** A check's answer as it arrives: its job, the number it was given when asked for, and when it came. */
export interface Attempt {
  jobId: string;
  sequence: number | null;
  at: number;
}

export const INCOMPLETE_CHECK = "the package lists were not refreshed";

/**
 * What a check's answer makes of the evidence kept, or null where it may not touch it: an answer to an older check
 * than the one the evidence is from, or one with no number where the evidence has one, comes too late. It stays with
 * its own job, as history, and the newer evidence stands.
 *
 * An answer whose lists were refreshed is the new evidence, complete, as of its arrival. One whose lists were not
 * (a lock, a mirror that failed, a network that was down) keeps the lists kept before and the time they were
 * confirmed: its own time and its problem are its attempt's, and what it says of dpkg (a repair, an audit it could not
 * read) still counts. Any answer after a change settles what that change awaited.
 *
 * A check of the lists the host already had (a rescan) reads as one that refreshed them, but never moves when the
 * sources were last refreshed: that is the refresh time, from the last check that refreshed them.
 */
export function observe(kept: Observation | null, attempt: Attempt, check: PackageCheck): Observation | null {
  const overtaken = kept?.sequence != null && (attempt.sequence === null || attempt.sequence <= kept.sequence);
  if (overtaken) return null;
  const answer = {
    sequence: attempt.sequence,
    attemptedAt: attempt.at,
    attemptJobId: attempt.jobId,
    revision: (kept?.revision ?? 0) + 1,
    verifying: null,
  };
  const gaps = check.gaps ?? [];
  const rescanned = check.rescanned === true;
  const read = check.refreshed || rescanned;
  const sources = {
    // Evidence kept before this was recorded came from checks that refreshed: its own time is theirs.
    sourcesRefreshedAt:
      rescanned || !check.refreshed ? (kept?.sourcesRefreshedAt ?? kept?.checkedAt ?? null) : attempt.at,
  };
  if (read && gaps.length === 0) {
    return {
      ...answer,
      ...sources,
      checkedAt: attempt.at,
      check,
      attemptProblem: null,
      coverage: PACKAGE_COVERAGE.complete,
    };
  }
  if (read) {
    // Refreshed lists, read in part: what was read is new, what was not stays as last seen, and none of it is a
    // complete answer. A failed full simulation or listing never empties what was not offered before.
    const unseen = gaps.includes(PACKAGE_CHECK_GAP.distUpgrade) || gaps.includes(PACKAGE_CHECK_GAP.candidates);
    const notOffered =
      unseen && kept !== null ? { keptBack: kept.check.keptBack, listedOnly: kept.check.listedOnly } : {};
    return {
      ...answer,
      ...sources,
      checkedAt: attempt.at,
      check: { ...check, ...notOffered },
      attemptProblem: gaps.join(", "),
      coverage: PACKAGE_COVERAGE.partial,
    };
  }
  const problem = check.refreshProblem ?? INCOMPLETE_CHECK;
  if (kept === null) {
    return {
      ...answer,
      ...sources,
      checkedAt: attempt.at,
      check,
      attemptProblem: problem,
      coverage: PACKAGE_COVERAGE.partial,
    };
  }
  const lists = {
    upgradable: kept.check.upgradable,
    keptBack: kept.check.keptBack,
    removable: kept.check.removable,
    listedOnly: kept.check.listedOnly,
  };
  return {
    ...answer,
    ...sources,
    checkedAt: kept.checkedAt,
    check: { ...check, ...lists },
    attemptProblem: problem,
    coverage: kept.coverage,
  };
}

/** The evidence as a person may act on it: what a change awaits a check of is out of the lists until then. */
export function withoutVerifying(check: PackageCheck, verifying: Verifying | null): PackageCheck {
  if (verifying === null) return check;
  const done = new Set(verifying.packages);
  const awaited = ({ name }: { name: string }) => !done.has(name);
  return {
    ...check,
    upgradable: check.upgradable.filter(awaited),
    keptBack: check.keptBack.filter(awaited),
    ...(check.listedOnly === undefined ? {} : { listedOnly: check.listedOnly.filter(awaited) }),
    removable: verifying.removed ? [] : check.removable,
  };
}
