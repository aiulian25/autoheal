import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { APT_REFRESH, HOST_PACKAGE_OUTCOMES } from "../shared/constants.js";
import { incompleteCheck, parseCheck, problemIn } from "./package-check.js";

// A check on the test host (test/fixtures/host-packages), as its log came out.
const CHECK_LOG = `== dpkg-audit
== exit 0
== refresh
Get:4 file:/srv/repositories/debian ./ Release [876 B]
Get:8 file:/srv/repositories/debian ./ Packages [2025 B]
Reading package lists...
== exit 0
== upgrade
Reading package lists...
Building dependency tree...
Reading state information...
Calculating upgrade...
The following packages have been kept back:
  autoheal-kept-back
The following packages will be upgraded:
  autoheal-config autoheal-routine autoheal-security autoheal-vendor
  containerd.io
5 upgraded, 0 newly installed, 0 to remove and 1 not upgraded.
Inst autoheal-config [1.0] (1.1 Debian:stable [all])
Inst autoheal-routine [1.0] (1.1 Debian:stable [all])
Inst autoheal-security [1.0] (1.1 Debian-Security:stable-security [all])
Inst autoheal-vendor [1.0] (1.1 Vendor:stable [all])
Inst containerd.io [1.0] (1.1 Vendor:stable [all])
Conf autoheal-config (1.1 Debian:stable [all])
Conf autoheal-routine (1.1 Debian:stable [all])
== exit 0
== dist-upgrade
Calculating upgrade...
6 upgraded, 1 newly installed, 0 to remove and 0 not upgraded.
Inst autoheal-config [1.0] (1.1 Debian:stable [all])
Inst autoheal-new-dependency (1.0 Debian:stable [all])
Inst autoheal-kept-back [1.0] (2.0 Debian:stable [all])
Inst autoheal-routine [1.0] (1.1 Debian:stable [all])
Inst autoheal-security [1.0] (1.1 Debian-Security:stable-security [all])
Inst autoheal-vendor [1.0] (1.1 Vendor:stable [all])
Inst containerd.io [1.0] (1.1 Vendor:stable [all])
== exit 0
== autoremove
Reading package lists...
The following packages will be REMOVED:
  autoheal-orphan
0 upgraded, 0 newly installed, 1 to remove and 6 not upgraded.
Remv autoheal-orphan [1.0]
== exit 0
`;

describe("a package check's log", () => {
  it("gives what an upgrade would change, with where each candidate comes from, and what it keeps back", () => {
    const check = parseCheck("apt", CHECK_LOG);

    expect(check).toMatchObject({ refreshed: true, refreshProblem: null, needsRepair: false });
    expect(check.upgradable.map(({ name }) => name)).toEqual([
      "autoheal-config",
      "autoheal-routine",
      "autoheal-security",
      "autoheal-vendor",
      "containerd.io",
    ]);
    expect(check.upgradable[2]).toEqual({
      name: "autoheal-security",
      installed: "1.0",
      candidate: "1.1",
      // HPU-003: the candidate's architecture, as apt names it.
      architecture: "all",
      origins: ["Debian-Security:stable-security"],
    });
    // The new dependency is not an upgrade of anything installed.
    expect(check.keptBack).toEqual([
      {
        name: "autoheal-kept-back",
        installed: "1.0",
        candidate: "2.0",
        architecture: "all",
        origins: ["Debian:stable"],
      },
    ]);
    expect(check.removable).toEqual([{ name: "autoheal-orphan", installed: "1.0" }]);
    expect(check.rebootRequired).toBeNull();
  });

  it("keeps every origin apt names, so a fix in both -updates and -security shows as security", () => {
    const log = `== upgrade
Inst curl [8.5.0-2ubuntu10.4] (8.5.0-2ubuntu10.6 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])
== exit 0
`;
    expect(parseCheck("apt", log).upgradable[0]?.origins).toEqual([
      "Ubuntu:24.04/noble-updates",
      "Ubuntu:24.04/noble-security",
    ]);
  });

  it("says what each package is, by the installed one's own summary", () => {
    const log = `== upgrade
Inst curl [8.5.0-2ubuntu10.4] (8.5.0-2ubuntu10.6 Ubuntu:24.04/noble-updates [amd64])
Inst libc6:i386 [2.39-0ubuntu8.3] (2.39-0ubuntu8.4 Ubuntu:24.04/noble-updates [i386])
Inst unknown [1.0] (1.1 Ubuntu:24.04/noble-updates [amd64])
== exit 0
== dist-upgrade
Inst curl [8.5.0-2ubuntu10.4] (8.5.0-2ubuntu10.6 Ubuntu:24.04/noble-updates [amd64])
Inst libc6:i386 [2.39-0ubuntu8.3] (2.39-0ubuntu8.4 Ubuntu:24.04/noble-updates [i386])
Inst linux-generic [6.8.0-85.85] (6.8.0-90.90 Ubuntu:24.04/noble-updates [amd64])
== exit 0
== summaries
curl command line tool for transferring data with URL syntax
libc6 GNU C Library: Shared libraries
linux-generic Complete Generic Linux kernel and headers
dpkg-query: no packages found matching linux-image-6.8.0-90-generic
== exit 123
`;
    const check = parseCheck("apt", log);

    expect(check.upgradable.map(({ summary }) => summary)).toEqual([
      "command line tool for transferring data with URL syntax",
      "GNU C Library: Shared libraries",
      undefined,
    ]);
    expect(check.keptBack[0]?.summary).toBe("Complete Generic Linux kernel and headers");
  });

  it("says when dpkg was left half-done", () => {
    const log = `== dpkg-audit
The following packages have been unpacked but not yet configured.
 autoheal-half-done   Autoheal test package
== exit 0
`;
    expect(parseCheck("apt", log).needsRepair).toBe(true);
  });

  it("says why the lists could not be refreshed, in apt's own words", () => {
    const log = `== refresh
Err:1 http://deb.debian.org/debian trixie InRelease
  Temporary failure resolving 'deb.debian.org'
Reading package lists...
E: Could not get lock /var/lib/apt/lists/lock. It is held by process 4242 (apt-get)
== exit 100
== upgrade
Inst curl [8.14.1-2] (8.14.1-2+deb13u1 Debian-Security:13/stable-security [amd64])
== exit 0
`;
    const check = parseCheck("apt", log);

    expect(check.refreshed).toBe(false);
    expect(check.refreshProblem).toBe(
      "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 4242 (apt-get)",
    );
    expect(check.upgradable).toHaveLength(1);
  });

  it("drops what isn't a package line, and names that could be anything else", () => {
    const log = `== upgrade
Inst $(reboot) [1.0] (1.1 Debian:stable [all])
Inst ok [1.0] (1.1 Debian:stable [all])
Inst also-ok [1.0;rm] (1.1 Debian:stable [all])
nonsense
== exit 0
`;
    expect(parseCheck("apt", log).upgradable.map(({ name }) => name)).toEqual(["ok"]);
  });

  it("knows nothing from an empty or cut-off log", () => {
    const nothing = {
      refreshed: false,
      refreshProblem: null,
      needsRepair: false,
      upgradable: [],
      keptBack: [],
      removable: [],
      rebootRequired: null,
    };
    // HPU-003: what it could not see is said, so nothing reads as a complete answer.
    expect(parseCheck("apt", "")).toEqual({
      ...nothing,
      auditUnknown: true,
      listedOnly: [],
      gaps: ["dist-upgrade", "candidates"],
    });
    expect(parseCheck("dnf", "")).toEqual({ ...nothing, gaps: ["security"] });
  });
});

// A check on a Fedora host as dnf5 prints it; dnf4 adds a blank line after each repoquery line.
const DNF_CHECK_LOG = `== refresh
== exit 0
== installed
kernel-core 6.17.4-200.fc42 x86_64
kernel-core 6.17.5-200.fc42 x86_64
glibc 2.41-5.fc42 x86_64
glibc 2.41-5.fc42 i686
openssl-libs 1:3.2.4-3.fc42 x86_64
docker-ce 3:28.5.0-1.fc42 x86_64
autoheal-orphan 1.0-1 noarch
gpg-pubkey 5323552a-6112bcdc (none)
== exit 0
== upgrades
kernel-core 6.17.6-200.fc42 x86_64 updates

glibc 2.41-7.fc42 x86_64 updates
glibc 2.41-7.fc42 i686 updates
openssl-libs 1:3.2.4-4.fc42 x86_64 updates
openssl-libs 1:3.2.4-3.fc42 x86_64 fedora
docker-ce 3:28.5.1-1.fc42 x86_64 docker-ce-stable
not-installed 1.0-1 noarch updates
Updating and loading repositories:
== exit 0
== security
openssl-libs
== exit 0
== unneeded
autoheal-orphan 1.0-1
== exit 0
== summaries
kernel-core The Linux kernel

glibc The GNU libc libraries
glibc The GNU libc libraries
openssl-libs A general purpose cryptography library with TLS implementation
docker-ce The open-source application container engine
== exit 0
== reboot
Core libraries or services have been updated since boot-up:
  * kernel

Reboot is required to fully utilize these updates.
More information: https://access.redhat.com/solutions/27943
== exit 1
`;

describe("a dnf check's log", () => {
  it("gives each upgrade once, from its newest installed version, with its repository and advisories", () => {
    const check = parseCheck("dnf", DNF_CHECK_LOG);

    expect(check).toMatchObject({ refreshed: true, refreshProblem: null, needsRepair: false, keptBack: [] });
    expect(check.upgradable).toEqual([
      {
        name: "kernel-core",
        installed: "6.17.5-200.fc42",
        candidate: "6.17.6-200.fc42",
        origins: ["updates"],
        security: false,
        summary: "The Linux kernel",
      },
      {
        name: "glibc",
        installed: "2.41-5.fc42",
        candidate: "2.41-7.fc42",
        origins: ["updates"],
        security: false,
        summary: "The GNU libc libraries",
      },
      {
        name: "openssl-libs",
        installed: "1:3.2.4-3.fc42",
        candidate: "1:3.2.4-4.fc42",
        origins: ["updates"],
        security: true,
        summary: "A general purpose cryptography library with TLS implementation",
      },
      {
        name: "docker-ce",
        installed: "3:28.5.0-1.fc42",
        candidate: "3:28.5.1-1.fc42",
        origins: ["docker-ce-stable"],
        security: false,
        summary: "The open-source application container engine",
      },
    ]);
    expect(check.removable).toEqual([{ name: "autoheal-orphan", installed: "1.0-1" }]);
    expect(check.rebootRequired).toBe(true);
  });

  it("takes a reboot as needed only when dnf says so in words, not from its exit alone", () => {
    const check = (lines: string, exit: number) =>
      parseCheck("dnf", `== reboot\n${lines}\n== exit ${exit}\n`).rebootRequired;

    expect(check("No core libraries or services have been updated since boot-up.", 0)).toBe(false);
    expect(check("No such command: needs-restarting. Please use /usr/bin/dnf --help", 1)).toBeNull();
    expect(check('Unknown argument "needs-restarting" for command "dnf5".', 2)).toBeNull();
  });

  it("says why the metadata could not be refreshed, in dnf's own words", () => {
    const log = `== refresh
Errors during downloading metadata for repository 'updates':
  - Curl error (6): Could not resolve hostname
Error: Failed to download metadata for repo 'updates': Cannot download repomd.xml
== exit 1
`;
    expect(parseCheck("dnf", log).refreshProblem).toBe(
      "Error: Failed to download metadata for repo 'updates': Cannot download repomd.xml",
    );
  });
});

describe("whether a check can stand for the host's packages", () => {
  const cut = (list: string) => HOST_PACKAGE_OUTCOMES.checkIncomplete(list, HOST_PACKAGE_OUTCOMES.checkCutShort);

  it("can when every list it needs answered, though its refresh, summaries or reboot question did not", () => {
    expect(incompleteCheck("apt", CHECK_LOG)).toBeNull();
    expect(incompleteCheck("dnf", DNF_CHECK_LOG)).toBeNull();
    const nothingToDo = `== dpkg-audit
== exit 0
== refresh
E: Could not resolve 'deb.debian.org'
== exit 100
== upgrade
0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.
== exit 0
== summaries
== exit 123
`;
    expect(incompleteCheck("apt", nothingToDo)).toBeNull();
    expect(parseCheck("apt", nothingToDo).upgradable).toEqual([]);
  });

  it("cannot when apt's upgrade simulation failed, though its unit ended well", () => {
    const failed = "== dpkg-audit\n== exit 0\n== upgrade\nE: The package lists are damaged\n== exit 100\n";
    expect(incompleteCheck("apt", failed)).toBe(
      HOST_PACKAGE_OUTCOMES.checkIncomplete("upgrade", "E: The package lists are damaged"),
    );
  });

  it("cannot from a missing log, one that lost its start, or one that stops part way", () => {
    expect(incompleteCheck("apt", "")).toBe(cut("upgrade"));
    const lostItsStart = CHECK_LOG.slice(CHECK_LOG.indexOf("Inst autoheal-config"));
    expect(incompleteCheck("apt", lostItsStart)).toBe(cut("upgrade"));
    const stopped = CHECK_LOG.slice(0, CHECK_LOG.indexOf("Conf autoheal-config"));
    expect(incompleteCheck("apt", stopped)).toBe(cut("upgrade"));
  });

  it("cannot when dnf could not say what is installed, or what upgrades it", () => {
    const noDatabase = DNF_CHECK_LOG.replace(
      /== installed\n[\s\S]*?== exit 0/,
      "== installed\nerror: rpmdb open failed\n== exit 1",
    );
    expect(incompleteCheck("dnf", noDatabase)).toBe(
      HOST_PACKAGE_OUTCOMES.checkIncomplete("installed", "error: rpmdb open failed"),
    );
    const stopped = DNF_CHECK_LOG.slice(0, DNF_CHECK_LOG.indexOf("not-installed"));
    expect(incompleteCheck("dnf", stopped)).toBe(cut("upgrades"));
  });
});

describe("what went wrong", () => {
  // FIX-258: the first line that names a cause, not the package manager's closing summary of the failure.
  it("is the first line naming a cause, else the first error line, else the last line", () => {
    expect(problemIn("E: first\nE: second\nN: a note\n")).toBe("E: first");
    expect(
      problemIn(
        [
          "Setting up webmin (2.691) ...",
          "dpkg: error processing package alder-tools (--configure):",
          " dependency problems - leaving unconfigured",
          "Errors were encountered while processing:",
          " alder-tools",
          "E: Sub-process /usr/bin/dpkg returned an error code (1)",
        ].join("\n"),
      ),
    ).toBe("dpkg: error processing package alder-tools (--configure):");
    expect(problemIn("working\nNot rebooting: a Proxmox backup is running on this node.\n")).toBe(
      "Not rebooting: a Proxmox backup is running on this node.",
    );
    expect(problemIn("")).toBe("");
  });
});

// FIX-258: the incident's upgrade, as apt printed it: the cause comes long before the closing line.
it("names the missing kernel build files, what installs them, and the first cause, ahead of apt's closing line", () => {
  const log = [
    "Setting up linux-modules-nvidia-580-7.0.0-56-generic (7.0.0-56.56) ...",
    "/bin/sh: 1: ./tools/objtool/objtool: not found",
    "ld: cannot open linker script file /usr/src/linux-headers-7.0.0-56-generic/scripts/module.lds: No such file or directory",
    "dpkg: error processing package linux-modules-nvidia-580-7.0.0-56-generic (--configure):",
    " installed linux-modules-nvidia-580-7.0.0-56-generic package post-installation script subprocess returned error exit status 1",
    "Errors were encountered while processing:",
    " linux-modules-nvidia-580-7.0.0-56-generic",
    "E: Sub-process /usr/bin/dpkg returned an error code (1)",
  ].join("\n");
  const said = problemIn(log);
  expect(said).toContain("linux-headers-7.0.0-56-generic from a terminal on the host");
  expect(said).toContain("/bin/sh: 1: ./tools/objtool/objtool: not found");
  expect(said).not.toContain("Sub-process");
});

it("preserves a missing kernel prerequisite ahead of a generic exit", () => {
  expect(
    problemIn(
      "objtool: not found\nld.bfd: cannot open /usr/src/linux-headers-7.0.0-56-generic/scripts/module.lds\nE: exit 1",
    ),
  ).toContain("7.0.0-56-generic");
  expect(parseCheck("apt", "== dpkg-audit\n== exit 1\n")).toMatchObject({ auditUnknown: true });
});

it("counts an Ubuntu host's HWE upgrades with APT annotations and no summaries", () => {
  const ordinary = ["libtirpc-common", "libtirpc3t64:i386"];
  const held = ["linux-generic-hwe-24.04", "linux-image-generic-hwe-24.04", "linux-headers-generic-hwe-24.04"];
  const rows = ordinary.map(
    (name) => `Inst ${name} [1] (2 Ubuntu:24.04/noble-security [${name.includes(":") ? "i386" : "all"}])`,
  );
  const log = [
    "== upgrade",
    ...rows,
    "== exit 0",
    "== dist-upgrade",
    ...rows,
    ...held.map(
      (name, i) =>
        `Inst ${name} [7.0.0-44.44~24.04.1] (7.0.0-56.56~24.04.1 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])${i < 2 ? " []" : ""}`,
    ),
    "Inst linux-tools-new (1 Ubuntu:24.04/noble-updates [amd64]) []",
    "== exit 0",
  ].join("\n");
  expect(incompleteCheck("apt", log)).toBeNull();
  const check = parseCheck("apt", log);
  expect(check.upgradable.map((p) => p.name)).toEqual(ordinary);
  expect(check.keptBack.map((p) => p.name)).toEqual(held);
  expect(check.keptBack[0]?.origins).toHaveLength(2);
  for (const malformed of [log.replace(" []", " unexpected"), log.replace("[1]", "[1;bad]")]) {
    expect(incompleteCheck("apt", malformed)).toBeTruthy();
  }
});

// HPU-003: what is offered, what is not offered yet, what apt lists that neither would install, and what was not seen.
describe("a check that sees everything apt lists, and says what it could not see", () => {
  const section = (name: string, lines: string[], exit = 0) => [`== ${name}`, ...lines, `== exit ${exit}`].join("\n");
  const ORDINARY = [
    "Inst libtirpc-common [1.3.4+ds-1.1build1] (1.3.4+ds-1.1ubuntu0.1 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [all])",
    "Inst libtirpc3t64 [1.3.4+ds-1.1build1] (1.3.4+ds-1.1ubuntu0.1 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])",
  ];
  const HWE = ["linux-generic-hwe-24.04", "linux-headers-generic-hwe-24.04", "linux-image-generic-hwe-24.04"];
  const hweRow = (name: string, annotation = "") =>
    `Inst ${name} [7.0.0-44.44~24.04.1] (7.0.0-56.56~24.04.1 Ubuntu:24.04/noble-updates, Ubuntu:24.04/noble-security [amd64])${annotation}`;
  const listRow = (name: string, version: string, architecture: string, from: string) =>
    `${name}/noble-updates,noble-security ${version} ${architecture} [upgradable from: ${from}]`;
  const LISTED = [
    listRow("libtirpc-common", "1.3.4+ds-1.1ubuntu0.1", "all", "1.3.4+ds-1.1build1"),
    listRow("libtirpc3t64", "1.3.4+ds-1.1ubuntu0.1", "amd64", "1.3.4+ds-1.1build1"),
    ...HWE.map((name) => listRow(name, "7.0.0-56.56~24.04.1", "amd64", "7.0.0-44.44~24.04.1")),
  ];
  type Given = Record<string, [string[], number?]>;
  const given = (sections: Given): Given => ({
    upgrade: [ORDINARY],
    "dist-upgrade": [[...ORDINARY, hweRow(HWE[0]!, " []"), hweRow(HWE[1]!, " []"), hweRow(HWE[2]!)]],
    candidates: [["Listing...", ...LISTED]],
    holds: [[]],
    ...sections,
  });
  const log = (sections: Given) =>
    [
      section("dpkg-audit", []),
      section("refresh", ["Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease"]),
      section("generation-before", ["1767225600", "1767225700"]),
      ...Object.entries(given(sections)).map(([name, [lines, exit = 0]]) => section(name, lines, exit)),
      section("generation-after", ["1767225600", "1767225700"]),
    ].join("\n");

  it("gives two offered and three kept back of the five listed, every one seen, and nothing unseen (E04-05)", () => {
    const check = parseCheck("apt", log({}));
    expect(check.upgradable.map(({ name }) => name)).toEqual(["libtirpc-common", "libtirpc3t64"]);
    expect(check.keptBack.map(({ name }) => name)).toEqual(HWE);
    expect([check.listedOnly, check.gaps, check.holds]).toEqual([[], [], []]);
  });

  it("keeps a listed candidate neither simulation would install in sight, as listed only", () => {
    const check = parseCheck("apt", log({ "dist-upgrade": [[...ORDINARY, hweRow(HWE[0]!), hweRow(HWE[1]!)]] }));
    expect(check.listedOnly?.map(({ name }) => name)).toEqual(["linux-image-generic-hwe-24.04"]);
    expect(check.upgradable.map(({ name }) => name)).not.toContain("linux-image-generic-hwe-24.04");
  });

  it.each([
    ["the full simulation failed", { "dist-upgrade": [["E: Unable to correct problems"], 100] }, "dist-upgrade"],
    ["apt's listing failed", { candidates: [["E: Could not open file"], 100] }, "candidates"],
  ] as const)("says what it could not see where %s", (_case, sections, gap) => {
    expect(parseCheck("apt", log(sections as never)).gaps).toEqual([gap]);
  });

  it("says the state changed while it read, and that a list was cut short", () => {
    const changed = log({}).replace(/== generation-after\n1767225600/, "== generation-after\n1767229999");
    expect(parseCheck("apt", changed).gaps).toEqual(["changed-during-check"]);
    const many = Array.from(
      { length: 1001 },
      (_, index) => `Inst pkg${index} [1.0] (1.1 Ubuntu:24.04/noble-updates [amd64])`,
    );
    const oversized = parseCheck("apt", log({ upgrade: [many], "dist-upgrade": [many], candidates: [[]] }));
    expect(oversized.upgradable).toHaveLength(1000);
    expect(oversized.gaps).toEqual(["truncated"]);
  });

  it("takes a refresh that exited well but could not download a list as no refresh", () => {
    const partial = log({}).replace(
      "Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease",
      "W: Failed to fetch http://archive.example.test/dists/noble/InRelease  Temporary failure resolving",
    );
    expect(parseCheck("apt", partial)).toMatchObject({
      refreshed: false,
      refreshProblem:
        "W: Failed to fetch http://archive.example.test/dists/noble/InRelease  Temporary failure resolving",
    });
  });

  // HPU-004: a check of the lists as they were says so, and what lists it read.
  it("marks a check of the lists as they were, and keeps the lists' time it ended on", () => {
    const rescan = `== rescan\n== exit 0\n${log({})}`;
    expect(parseCheck("apt", rescan)).toMatchObject({ rescanned: true, listsGeneration: 1767225700_000 });
    expect(parseCheck("apt", log({}))).not.toHaveProperty("rescanned");
  });

  it("reads the packages held on the host apart", () => {
    expect(parseCheck("apt", log({ holds: [["linux-image-generic-hwe-24.04"]] })).holds).toEqual([
      "linux-image-generic-hwe-24.04",
    ]);
  });
});

describe("APT metadata contention", () => {
  it.each([
    ["released", 0, 2],
    ["persistent", 100, 4],
    ["network", 100, 1],
  ] as const)("bounds refresh attempts when %s", (mode, status, count) => {
    // Exercise the exact shell control flow without starting APT or waiting.
    const script = `
      sleep() { echo "wait $1"; released=yes; }
      fake_apt() {
        # The probe for --error-on (HPU-003): this apt knows it.
        case "$*" in *" check") return 0;; esac
        echo "called $*"
        if [ "${mode}" = network ]; then echo "E: offline" >&2; return 100; fi
        if [ "${mode}" = released ] && [ "$released" = yes ]; then echo fresh; return 0; fi
        echo "E: Could not get lock /var/lib/apt/lists/lock. It is held by process 42" >&2
        return 100
      }
      ${APT_REFRESH.replaceAll("apt-get", "fake_apt")}
    `;
    const result = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8", env: { PATH: "/nonexistent" } });
    expect(result.status).toBe(status);
    expect(result.stdout.match(/^called .* update$/gm)).toHaveLength(count);
    expect(result.stdout.match(/^fresh$/gm) ?? []).toHaveLength(status === 0 ? 1 : 0);
    expect(result.stdout).not.toMatch(/install|configure|autoremove/);
    if (mode === "persistent") expect(result.stdout.match(/^wait .*$/gm)).toEqual(["wait 2", "wait 5", "wait 10"]);
    // HPU-003: a list that fails to download fails the refresh, where apt knows how to say so.
    expect(result.stdout).toMatch(/^called .*--error-on=any update$/m);
  });

  it("refreshes without --error-on where an older apt does not know it", () => {
    const script = `
      fake_apt() {
        case "$*" in *"--error-on=any check") echo "E: Command line option --error-on is not understood" >&2; return 100;; esac
        echo "called $*"
        return 0
      }
      ${APT_REFRESH.replaceAll("apt-get", "fake_apt")}
    `;
    const result = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8", env: { PATH: "/nonexistent" } });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/^called -q -o DPkg::Lock::Timeout=\d+ +update$/m);
  });
});
