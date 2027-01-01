import { staleHealthAt, type HostView } from "../../shared/api.js";
import { HOST_STATE, MILLISECONDS_PER_SECOND, POWER_PHASE } from "../../shared/constants.js";
import type { PackagePlan } from "./package-rules.js";

/** When the boot a host last described began, by this machine's clock: its uptime is as old as the reading it came in. */
export const bootedAt = (host: HostView) =>
  (host.healthAt ?? host.lastHeartbeatAt ?? 0) - (host.health?.uptimeSeconds ?? 0) * MILLISECONDS_PER_SECOND;

/** The boot a host last said it is on, as kept with a reboot asked for on it; empty where it names none. */
export const bootKeyOf = (host: HostView) => host.health?.bootId ?? "";

// A reboot or a shutdown was asked of it on this very boot, and it has not refused: what it waited for is under way.
const goingDown = (host: HostView) =>
  host.power !== undefined && host.power.phase !== POWER_PHASE.failed && bootedAt(host) <= host.power.requestedAt;

export interface RebootNeed {
  // Its last word is that it needs one.
  asked: boolean;
  // That word holds now. Otherwise the host's next usable reading says: it is quiet, could not be read lately,
  // contradicts itself, or goes down for the reboot asked of it.
  confirmed: boolean;
}

/**
 * Whether a host needs a reboot, by its own word on the boot it is on: its marker, a newer kernel installed, or dnf's.
 * Its task, its warning, a reminder's button and the assistant's question all go by this one answer. A job that went
 * well, or a new boot, answers nothing by itself.
 */
export function markerReview(host: HostView): string | null {
  const health = host.health;
  const facts = health?.packages;
  if (
    !health?.rebootRequired ||
    !facts ||
    facts.kernelWaiting ||
    !facts.rebootPackages.includes("linux-image-" + health.kernel)
  )
    return null;
  const boot = bootedAt(host);
  const marker = (facts.rebootMarkerAt ?? 0) - (host.clockOffsetSeconds ?? 0) * 1000;
  const when = (at: number) =>
    Number.isFinite(new Date(at).getTime())
      ? new Date(at).toISOString().slice(0, 16).replace("T", " ") + " UTC"
      : "unknown time";
  const timing =
    marker >= boot && marker <= (host.healthAt ?? 0)
      ? "A new request appeared at " + when(marker)
      : "Request time unverified";
  return (
    "Booted at " +
    when(boot) +
    ". " +
    timing +
    " for the running kernel " +
    health.kernel +
    ". Review package changes before restarting again."
  );
}

export function rebootNeedOf(host: HostView, plan: PackagePlan | null): RebootNeed {
  const marker = host.health?.rebootRequired ?? null;
  const packages = host.health?.packages ?? null;
  const kernelWaiting = (packages?.kernelWaiting ?? null) !== null;
  const saysSo = marker === true || kernelWaiting || plan?.rebootRequired === true;
  // The host writes the names with its marker: one without the other is a reading made halfway.
  const namesAlone = !saysSo && (packages?.rebootPackages ?? []).length > 0;
  const readLately = marker !== null && host.state === HOST_STATE.online && staleHealthAt(host) === null;
  const underWay = saysSo && goingDown(host);
  return { asked: saysSo || namesAlone, confirmed: readLately && !namesAlone && !underWay && !markerReview(host) };
}
