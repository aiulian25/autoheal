import { describe, expect, it } from "vitest";
import type { PackageFacts } from "../../shared/protocol.js";
import { DISTRIBUTION_LIFECYCLE, LIFECYCLE_DATES_AS_OF } from "./distribution-lifecycle.js";
import { lifecycleOf, type LifecycleCatalog } from "./lifecycle.js";

const DAY = 24 * 60 * 60 * 1000;
const facts = (id: string, versionId: string, proxmox = false) =>
  ({ release: { id, versionId }, proxmox }) as PackageFacts;
// Dates from the catalog itself, so a newer one from endoflife.date changes nothing here.
const eolOf = (product: string, cycle: string) =>
  Date.parse(String(DISTRIBUTION_LIFECYCLE[product]?.find((entry) => entry.cycle === cycle)?.eol));

describe("how long a host's release gets security fixes", () => {
  it("finds a release by its whole version, else by its major one", () => {
    expect(lifecycleOf(facts("ubuntu", "24.04"), eolOf("ubuntu", "24.04") - 365 * DAY)).toMatchObject({
      release: "Ubuntu 24.04",
      status: "supported",
      datesAsOf: LIFECYCLE_DATES_AS_OF,
    });
    expect(lifecycleOf(facts("almalinux", "9.6"), eolOf("almalinux", "9") - 365 * DAY)?.release).toBe("AlmaLinux 9");
    expect(lifecycleOf(facts("raspbian", "12"), eolOf("debian", "12") - 365 * DAY)?.release).toBe("Debian 12");
  });

  it("warns half a year ahead, then tells extended support from none", () => {
    const debianEnd = eolOf("debian", "12");
    expect(lifecycleOf(facts("debian", "12"), debianEnd - 200 * DAY)?.status).toBe("supported");
    expect(lifecycleOf(facts("debian", "12"), debianEnd - 30 * DAY)?.status).toBe("ending");
    expect(lifecycleOf(facts("debian", "12"), debianEnd + DAY)).toMatchObject({
      status: "extended",
      securityUntil: new Date(debianEnd).toISOString().slice(0, "2028-06-30".length),
    });
    expect(lifecycleOf(facts("fedora", "42"), eolOf("fedora", "42") + DAY)?.status).toBe("unsupported");
  });

  it("counts a Proxmox VE node by Proxmox's own dates, not Debian's", () => {
    const proxmoxEnd = eolOf("proxmox-ve", "8");
    expect(lifecycleOf(facts("debian", "12", true), proxmoxEnd + DAY)).toMatchObject({
      release: "Proxmox VE 8",
      status: "unsupported",
    });
    expect(lifecycleOf(facts("debian", "12"), proxmoxEnd + DAY)?.status).toBe("supported");
  });

  it("knows nothing of a release endoflife.date doesn't list, or a host that did not say", () => {
    expect(lifecycleOf(facts("arch", "rolling"), Date.now())).toBeNull();
    expect(lifecycleOf(facts("debian", "99"), Date.now())).toBeNull();
    expect(lifecycleOf({ release: null } as unknown as PackageFacts, Date.now())).toBeNull();
    expect(lifecycleOf(null, Date.now())).toBeNull();
  });
});

// FIX-231: on a catalog made here, so nothing below depends on what endoflife.date said last.
describe("a catalog entry whose dates cannot all be read", () => {
  const NOW = Date.UTC(2026, 11, 31);
  const fedora = (eol: string | boolean, extendedSupport: string | boolean = false): LifecycleCatalog => ({
    fedora: [{ cycle: "43", eol, extendedSupport }],
  });
  const status = (catalog: LifecycleCatalog, now = NOW) => lifecycleOf(facts("fedora", "43"), now, catalog)?.status;

  it("reads real days and yes or no as before, the last supported day and the first unsupported one too", () => {
    expect(status(fedora("2026-12-09"))).toBe("unsupported");
    expect(status(fedora("2026-12-31"))).toBe("unsupported");
    expect(status(fedora("2027-01-01"))).toBe("ending");
    expect(status(fedora("2028-12-09"))).toBe("supported");
    expect(status(fedora(false))).toBe("supported");
    expect(status(fedora(true))).toBe("unsupported");
    expect(status(fedora(true, true))).toBe("unsupported");
    expect(status(fedora(true, "2030-01-01"))).toBe("extended");
  });

  it.each(["TBD", "", "soon", "2026-13-40"])(
    "has no opinion when the end of free fixes is %j: never supported",
    (eol) => {
      expect(lifecycleOf(facts("fedora", "43"), NOW, fedora(eol))).toBeNull();
    },
  );

  it("has no opinion when free fixes ended and the end of paid support cannot be read", () => {
    expect(lifecycleOf(facts("fedora", "43"), NOW, fedora("2026-12-09", "TBD"))).toBeNull();
  });

  it("still knows a release whose free fixes go on, and gives no date for paid support it cannot read", () => {
    expect(lifecycleOf(facts("fedora", "43"), NOW, fedora("2028-12-09", "TBD"))).toMatchObject({
      status: "supported",
      securityUntil: "2028-12-09",
      extendedUntil: null,
    });
  });
});
