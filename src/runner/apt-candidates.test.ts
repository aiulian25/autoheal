import { describe, expect, it } from "vitest";
import { listedCandidateOf, listedOnly } from "./apt-candidates.js";

describe("apt's own list of what has a newer version", () => {
  it("reads each row whole, every origin kept, and leaves out a row it cannot read", () => {
    expect(
      listedCandidateOf(
        "libtirpc-common/noble-updates,noble-security 1.3.4+ds-1.1ubuntu0.1 all [upgradable from: 1.3.4+ds-1.1build1]",
      ),
    ).toEqual({
      name: "libtirpc-common",
      installed: "1.3.4+ds-1.1build1",
      candidate: "1.3.4+ds-1.1ubuntu0.1",
      architecture: "all",
      origins: ["noble-updates", "noble-security"],
    });
    expect(listedCandidateOf("Listing...")).toBeNull();
    expect(listedCandidateOf("WARNING: apt does not have a stable CLI interface.")).toBeNull();
    expect(listedCandidateOf("bad;name/noble 1.0 amd64 [upgradable from: 0.9]")).toBeNull();
  });

  it("keeps out what either simulation installs, matched on name, architecture and the exact version", () => {
    const listed = [
      listedCandidateOf("curl/noble-security 8.5.0-2ubuntu10.6 amd64 [upgradable from: 8.5.0-2ubuntu10.4]")!,
      listedCandidateOf("libc6/noble-updates 2.39-0ubuntu8.4 i386 [upgradable from: 2.39-0ubuntu8.3]")!,
      listedCandidateOf("libc6/noble-updates 2.39-0ubuntu8.4 amd64 [upgradable from: 2.39-0ubuntu8.3]")!,
      listedCandidateOf("openssl/noble-security 3.0.13-0ubuntu3.6 amd64 [upgradable from: 3.0.13-0ubuntu3.4]")!,
    ];
    const simulated = [
      {
        name: "curl",
        installed: "8.5.0-2ubuntu10.4",
        candidate: "8.5.0-2ubuntu10.6",
        architecture: "amd64",
        origins: [],
      },
      {
        name: "libc6:i386",
        installed: "2.39-0ubuntu8.3",
        candidate: "2.39-0ubuntu8.4",
        architecture: "i386",
        origins: [],
      },
      // Another version than apt lists: it does not account for the one listed.
      {
        name: "openssl",
        installed: "3.0.13-0ubuntu3.4",
        candidate: "3.0.13-0ubuntu3.5",
        architecture: "amd64",
        origins: [],
      },
    ];
    expect(listedOnly(listed, simulated).map(({ name, architecture }) => `${name} ${architecture}`)).toEqual([
      "libc6 amd64",
      "openssl amd64",
    ]);
  });

  it("matches on name and version alone a simulation row from a runner that did not read its architecture", () => {
    const listed = [listedCandidateOf("curl/noble 2 amd64 [upgradable from: 1]")!];
    expect(listedOnly(listed, [{ name: "curl", installed: "1", candidate: "2", origins: [] }])).toEqual([]);
  });
});
