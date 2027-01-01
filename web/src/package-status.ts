import { countPackages, type HostPackagesView, type JobView, type PackageCounts } from "../../src/shared/api.js";
import { HOST_PACKAGES, isChangingPackageAction, JOB_ACTION, JOB_STATUS } from "../../src/shared/constants.js";

/** What a host's package card says first, before any count: the one thing that most changes how to read them. */
export const PACKAGE_STATUS = {
  notChecked: "not_checked",
  firstCheck: "first_check",
  repair: "repair",
  unverified: "unverified",
  sourceFailed: "source_failed",
  checkFailed: "check_failed",
  offline: "offline",
  verifying: "verifying",
  // Kept before completeness was recorded: what it holds is so, whether it was the whole list is not known.
  unconfirmed: "unconfirmed",
  // Its routine check is past due, beyond a short grace: what it says is older than it was meant to be.
  outdated: "outdated",
  checking: "checking",
  updates: "updates",
  none: "none",
} as const;
export type PackageStatusKind = (typeof PACKAGE_STATUS)[keyof typeof PACKAGE_STATUS];

export interface PackageStatus {
  kind: PackageStatusKind;
  counts: PackageCounts;
  // When the counts were confirmed: every word about them is of that moment, never of now.
  checkedAt: number | null;
  // The last check, where it failed after the one the counts are from.
  failedCheck: JobView | null;
}

const ENDED_BADLY: ReadonlySet<string> = new Set([JOB_STATUS.failed, JOB_STATUS.expired]);
const waiting = (job: JobView | null) =>
  job !== null && (job.status === JOB_STATUS.pending || job.status === JOB_STATUS.delivered);

export const packageCounts = (view: HostPackagesView): PackageCounts => countPackages(view.packages, view.keptBack);

// The newest check, where it ended without a result after the counts shown: they are older than its attempt.
function failedCheckOf(view: HostPackagesView): JobView | null {
  const last = view.recent.find(({ action }) => action === JOB_ACTION.checkPackages) ?? null;
  if (last === null || !ENDED_BADLY.has(last.status)) return null;
  const endedAt = last.completedAt ?? last.createdAt;
  return view.checkedAt === null || endedAt > view.checkedAt ? last : null;
}

// How long past its due time a routine check may be before what was last found reads as outdated.
export const OUTDATED_GRACE_MILLISECONDS = 5 * 60 * 1000;

function kindOf(
  view: HostPackagesView,
  online: boolean | null,
  failedCheck: JobView | null,
  now: number,
): PackageStatusKind {
  const checking = waiting(view.running) && view.running?.action === JOB_ACTION.checkPackages;
  if (view.checkedAt === null) return checking ? PACKAGE_STATUS.firstCheck : PACKAGE_STATUS.notChecked;
  if (view.needsRepair) return PACKAGE_STATUS.repair;
  if (view.auditUnknown === true) return PACKAGE_STATUS.unverified;
  if (view.refreshed === false || view.refreshProblem !== null) return PACKAGE_STATUS.sourceFailed;
  if (failedCheck !== null) return PACKAGE_STATUS.checkFailed;
  if (online === false) return PACKAGE_STATUS.offline;
  const changing = waiting(view.running) && isChangingPackageAction(view.running!.action);
  if (changing || (view.verifying?.length ?? 0) > 0) return PACKAGE_STATUS.verifying;
  // Only a server that says so: one that sends no word on it is not taken to mean either.
  if (view.coverage === null) return PACKAGE_STATUS.unconfirmed;
  if (checking) return PACKAGE_STATUS.checking;
  if (view.nextCheckAt != null && now > view.nextCheckAt + OUTDATED_GRACE_MILLISECONDS) return PACKAGE_STATUS.outdated;
  return packageCounts(view).available > 0 ? PACKAGE_STATUS.updates : PACKAGE_STATUS.none;
}

/**
 * How a host's packages stand, as far as its view can tell: null where its packages are not listed at all. Nothing is
 * called current: a zero is a zero at the check it came from, and a failure, a repair, an unverified audit or a silent
 * host is said before any count. A field the server does not send is never taken as a good answer.
 */
export function packageStatus(
  view: HostPackagesView,
  online: boolean | null,
  now: number = Date.now(),
): PackageStatus | null {
  const facts = view.facts;
  if (facts === null || facts.unsupported !== null || facts.setting === HOST_PACKAGES.off) return null;
  const failedCheck = failedCheckOf(view);
  return {
    kind: kindOf(view, online, failedCheck, now),
    counts: packageCounts(view),
    checkedAt: view.checkedAt,
    failedCheck,
  };
}
