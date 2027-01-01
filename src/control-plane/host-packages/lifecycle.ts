import type { LifecycleView } from "../../shared/api.js";
import {
  DEBIAN_RELEASE_ID,
  LIFECYCLE_ENDING_DAYS,
  LIFECYCLE_PRODUCTS,
  LIFECYCLE_STATUS,
  MILLISECONDS_PER_DAY,
  PROXMOX_DEBIAN_OFFSET,
  PROXMOX_PRODUCT,
  RELEASE_NAMES,
  VERSION_SEPARATOR,
  type LifecycleStatus,
} from "../../shared/constants.js";
import type { PackageFacts } from "../../shared/protocol.js";
import { DISTRIBUTION_LIFECYCLE, LIFECYCLE_DATES_AS_OF, type ReleaseLifecycle } from "./distribution-lifecycle.js";

// endoflife.date's product and release; a Proxmox VE node counts by Proxmox's release, not Debian's.
function productOf(release: NonNullable<PackageFacts["release"]>, proxmox: boolean) {
  const major = release.versionId.split(VERSION_SEPARATOR)[0] ?? "";
  if (proxmox && release.id === DEBIAN_RELEASE_ID) {
    return { product: PROXMOX_PRODUCT, version: String(Number(major) - PROXMOX_DEBIAN_OFFSET) };
  }
  return { product: LIFECYCLE_PRODUCTS[release.id] ?? null, version: release.versionId };
}

// RHEL 9.6 is release 9 to endoflife.date, Ubuntu 24.04 is 24.04.
function cycleOf(catalog: LifecycleCatalog, product: string, version: string): ReleaseLifecycle | null {
  const cycles = catalog[product] ?? [];
  const major = version.split(VERSION_SEPARATOR)[0];
  return cycles.find(({ cycle }) => cycle === version) ?? cycles.find(({ cycle }) => cycle === major) ?? null;
}

// An end the catalog gives as words that are no day ("TBD") says nothing: not that support goes on, nor that it ended.
const readable = (until: string | boolean) => typeof until === "boolean" || !Number.isNaN(Date.parse(until));

const ended = (until: string | boolean, now: number) =>
  until === true || (typeof until === "string" && Date.parse(until) <= now);
const dayOf = (until: string | boolean) => (typeof until === "string" && readable(until) ? until : null);

function statusOf({ eol, extendedSupport }: ReleaseLifecycle, now: number): LifecycleStatus {
  if (ended(eol, now)) {
    const extendedLeft = extendedSupport !== false && !ended(extendedSupport, now);
    return extendedLeft ? LIFECYCLE_STATUS.extended : LIFECYCLE_STATUS.unsupported;
  }
  const endsSoon = typeof eol === "string" && Date.parse(eol) - now <= LIFECYCLE_ENDING_DAYS * MILLISECONDS_PER_DAY;
  return endsSoon ? LIFECYCLE_STATUS.ending : LIFECYCLE_STATUS.supported;
}

export type LifecycleCatalog = Record<string, readonly ReleaseLifecycle[]>;

/**
 * How long the host's release gets security fixes; null when endoflife.date doesn't know it, or what the catalog holds
 * for it cannot be read. Null is no opinion: a warning already open for the release stays, and none is made.
 */
export function lifecycleOf(
  facts: PackageFacts | null,
  now: number,
  catalog: LifecycleCatalog = DISTRIBUTION_LIFECYCLE,
): LifecycleView | null {
  const release = facts?.release ?? null;
  if (release === null) {
    return null;
  }
  const { product, version } = productOf(release, facts?.proxmox === true);
  const cycle = product === null ? null : cycleOf(catalog, product, version);
  if (product === null || cycle === null) {
    return null;
  }
  // Paid support only decides anything once the free fixes have ended.
  const decided = readable(cycle.eol) && (!ended(cycle.eol, now) || readable(cycle.extendedSupport));
  if (!decided) {
    return null;
  }
  return {
    release: `${RELEASE_NAMES[product] ?? product} ${cycle.cycle}`,
    status: statusOf(cycle, now),
    securityUntil: dayOf(cycle.eol),
    extendedUntil: dayOf(cycle.extendedSupport),
    datesAsOf: LIFECYCLE_DATES_AS_OF,
  };
}
