import { listedCandidateOf, listedOnly } from "./apt-candidates.js";
import {
  APT_ORIGIN_SEPARATOR,
  APT_SIMULATED_INSTALL,
  APT_SIMULATED_REMOVE,
  DNF_FORMAT,
  DNF_REBOOT_NEEDED_EXIT,
  DNF_REBOOT_NEEDED_TEXT,
  ERROR_TEXT_LIMIT,
  HOST_PACKAGE_CHECK_SECTION,
  HOST_PACKAGE_EXIT_MARK,
  HOST_PACKAGE_LIMIT,
  HOST_PACKAGE_MANAGER,
  HOST_PACKAGE_OUTCOMES,
  HOST_PACKAGE_SECTION_MARK,
  PACKAGE_ARCHITECTURE_SEPARATOR,
  KERNEL_BUILD_FILES_PATTERN,
  KERNEL_HEADERS_RELEASE_PATTERN,
  PACKAGE_CAUSE_PATTERNS,
  PACKAGE_ERROR_PREFIXES,
  PACKAGE_NAME_CHARACTERS,
  PACKAGE_NAME_PATTERN,
  PACKAGE_ORIGIN_CHARACTERS,
  PACKAGE_ORIGINS_PER_PACKAGE,
  PACKAGE_SUMMARY_CHARACTERS,
  PACKAGE_SUMMARY_SEPARATOR,
  PACKAGE_VERSION_CHARACTERS,
  PACKAGE_VERSION_PATTERN,
  type HostPackageManager,
  APT_PARTIAL_REFRESH,
  HOST_PACKAGE_RESCAN_SECTION,
  MILLISECONDS_PER_SECOND,
  LISTED_ONLY_LIMIT,
  PACKAGE_ARCHITECTURE_PATTERN,
  PACKAGE_CHECK_GAP,
  type PackageCheckGap,
} from "../shared/constants.js";
import type { PackageCheck, PackageUpdate } from "../shared/protocol.js";

interface Section {
  lines: string[];
  // Null when the log ends before the section does.
  exitCode: number | null;
}

type Sections = Map<string, Section>;
type Removable = PackageCheck["removable"][number];

/** The check's log, cut into its sections: "== name", what the command printed, "== exit <code>". */
function sectionsOf(log: string): Sections {
  const sections: Sections = new Map();
  let current: Section | null = null;
  for (const line of log.split("\n")) {
    if (line.startsWith(HOST_PACKAGE_EXIT_MARK) && current !== null) {
      current.exitCode = Number(line.slice(HOST_PACKAGE_EXIT_MARK.length));
      current = null;
      continue;
    }
    if (line.startsWith(HOST_PACKAGE_SECTION_MARK)) {
      current = { lines: [], exitCode: null };
      sections.set(line.slice(HOST_PACKAGE_SECTION_MARK.length).trim(), current);
      continue;
    }
    current?.lines.push(line);
  }
  return sections;
}

const fits = (text: string, limit: number, pattern: RegExp) => text.length <= limit && pattern.test(text);
const isName = (text: string) => fits(text, PACKAGE_NAME_CHARACTERS, PACKAGE_NAME_PATTERN);
const isVersion = (text: string) => fits(text, PACKAGE_VERSION_CHARACTERS, PACKAGE_VERSION_PATTERN);
const isNewer = (version: string, than: string) => version.localeCompare(than, undefined, { numeric: true }) > 0;
const isPresent = <Value>(value: Value | null): value is Value => value !== null;
const printedIn = (lines: readonly string[]) => lines.map((line) => line.trim()).filter((line) => line !== "");

/**
 * What went wrong, in the package manager's own words: the first line that names a cause, else its first error line,
 * else its last line at all. Its closing summary only repeats that something failed. Kernel build files missing are
 * said as such, with what installs them.
 */
export function problemIn(log: string): string {
  const printed = printedIn(log.split("\n"));
  const isError = (line: string) => PACKAGE_ERROR_PREFIXES.some((prefix) => line.startsWith(prefix));
  const isCause = (line: string) => PACKAGE_CAUSE_PATTERNS.some((pattern) => pattern.test(line));
  const cause = printed.find(isCause) ?? printed.find(isError) ?? printed.at(-1) ?? "";
  const missingKernelFiles = printed.some((line) => KERNEL_BUILD_FILES_PATTERN.test(line));
  if (!missingKernelFiles) return cause.slice(0, ERROR_TEXT_LIMIT);
  const release = printed.join("\n").match(KERNEL_HEADERS_RELEASE_PATTERN)?.[1] ?? null;
  return HOST_PACKAGE_OUTCOMES.missingKernelFiles(release, cause).slice(0, ERROR_TEXT_LIMIT);
}

// A refresh that failed still leaves a result, from the lists the host had. One that exited well but says a list
// failed to download is no refresh either, where apt could not be asked to fail on it.
function refreshOf(refresh: Section | undefined): Pick<PackageCheck, "refreshed" | "refreshProblem"> {
  const partial = printedIn(refresh?.lines ?? []).find((line) => APT_PARTIAL_REFRESH.test(line));
  const refreshed = refresh?.exitCode === 0 && partial === undefined;
  if (refreshed || refresh === undefined) {
    return { refreshed, refreshProblem: null };
  }
  return { refreshed, refreshProblem: partial ?? (problemIn(refresh.lines.join("\n")) || `exit ${refresh.exitCode}`) };
}

const answered = (section: Section | undefined): section is Section => section?.exitCode === 0;

function aptUpdateOf(line: string): PackageUpdate | null {
  const [, name = "", installed = "", candidate = "", origins = "", architecture = ""] =
    APT_SIMULATED_INSTALL.exec(line) ?? [];
  if (!isName(name) || !isVersion(installed) || !isVersion(candidate)) {
    return null;
  }
  return {
    name,
    installed,
    candidate,
    ...(PACKAGE_ARCHITECTURE_PATTERN.test(architecture) ? { architecture } : {}),
    origins: origins
      .split(APT_ORIGIN_SEPARATOR)
      .map((origin) => origin.slice(0, PACKAGE_ORIGIN_CHARACTERS))
      .slice(0, PACKAGE_ORIGINS_PER_PACKAGE),
  };
}

function aptRemovableOf(line: string): Removable | null {
  const [, name = "", installed = ""] = APT_SIMULATED_REMOVE.exec(line) ?? [];
  return isName(name) && isVersion(installed) ? { name, installed } : null;
}

const aptUpdatesIn = (section: Section | undefined) => (section?.lines ?? []).map(aptUpdateOf).filter(isPresent);

// "name summary", a package to a line; a name's first summary is kept.
function summariesIn(section: Section | undefined): Map<string, string> {
  const summaries = new Map<string, string>();
  for (const line of printedIn(section?.lines ?? [])) {
    const separator = line.indexOf(PACKAGE_SUMMARY_SEPARATOR);
    const name = line.slice(0, separator);
    if (separator > 0 && isName(name) && !summaries.has(name)) {
      summaries.set(
        name,
        line
          .slice(separator + 1)
          .trim()
          .slice(0, PACKAGE_SUMMARY_CHARACTERS),
      );
    }
  }
  return summaries;
}

// dpkg names libc6:i386 plain libc6.
const describedBy = (summaries: ReadonlyMap<string, string>) => (update: PackageUpdate) => {
  const summary =
    summaries.get(update.name) ?? summaries.get(update.name.split(PACKAGE_ARCHITECTURE_SEPARATOR)[0] ?? "");
  return summary === undefined ? update : { ...update, summary };
};

// The rows a list holds, and whether there were more than are kept.
function bounded<Row>(rows: readonly Row[], limit: number) {
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

/**
 * What a check of apt could not see: the full simulation, apt's own listing, a state that changed while it read, or
 * more rows than are kept. Its lists are then partial, never a complete answer, whatever they hold.
 */
function aptGapsOf(sections: Sections, truncated: boolean): PackageCheckGap[] {
  const section = (name: string) => sections.get(name);
  const before = section(HOST_PACKAGE_CHECK_SECTION.generationBefore);
  const after = section(HOST_PACKAGE_CHECK_SECTION.generationAfter);
  const changed =
    answered(before) && answered(after) && printedIn(before.lines).join(" ") !== printedIn(after.lines).join(" ");
  return [
    ...(answered(section(HOST_PACKAGE_CHECK_SECTION.distUpgrade)) ? [] : [PACKAGE_CHECK_GAP.distUpgrade]),
    ...(answered(section(HOST_PACKAGE_CHECK_SECTION.candidates)) ? [] : [PACKAGE_CHECK_GAP.candidates]),
    ...(changed ? [PACKAGE_CHECK_GAP.changedDuringCheck] : []),
    ...(truncated ? [PACKAGE_CHECK_GAP.truncated] : []),
  ];
}

/**
 * apt's simulations, and its own listing beside them. What a plain upgrade would install is offered; what only a full
 * one would is kept back; what apt lists as newer and neither would install is listed only. Each is seen, and only the
 * first is ever offered. Rows are matched on name, architecture and exact version.
 */
function parseAptCheck(sections: Sections): PackageCheck {
  const described = describedBy(summariesIn(sections.get(HOST_PACKAGE_CHECK_SECTION.summaries)));
  const ordinary = aptUpdatesIn(sections.get(HOST_PACKAGE_CHECK_SECTION.upgrade)).map(described);
  const full = aptUpdatesIn(sections.get(HOST_PACKAGE_CHECK_SECTION.distUpgrade));
  const listing = sections.get(HOST_PACKAGE_CHECK_SECTION.candidates);
  const listed = answered(listing) ? printedIn(listing.lines).map(listedCandidateOf).filter(isPresent) : [];
  const holding = sections.get(HOST_PACKAGE_CHECK_SECTION.holds);
  const holds = answered(holding) ? printedIn(holding.lines).filter(isName) : null;
  const upgradable = bounded(ordinary, HOST_PACKAGE_LIMIT);
  const offered = new Set(ordinary.map(({ name }) => name));
  const keptBack = bounded(full.filter(({ name }) => !offered.has(name)).map(described), HOST_PACKAGE_LIMIT);
  const onlyListed = bounded(listedOnly(listed, [...ordinary, ...full]), LISTED_ONLY_LIMIT);
  const audit = sections.get(HOST_PACKAGE_CHECK_SECTION.audit);
  const removals = sections.get(HOST_PACKAGE_CHECK_SECTION.autoremove)?.lines ?? [];
  return {
    ...refreshOf(sections.get(HOST_PACKAGE_CHECK_SECTION.refresh)),
    needsRepair: audit?.exitCode === 0 && printedIn(audit.lines).length > 0,
    ...(audit?.exitCode !== 0 ? { auditUnknown: true } : {}),
    ...(audit?.lines.length
      ? {
          affectedPackages: audit.lines
            .flatMap((line) => {
              const name = /^\s+(\S+)\s+/.exec(line)?.[1];
              return name && isName(name) ? [name] : [];
            })
            .slice(0, 20),
        }
      : {}),
    upgradable: upgradable.rows,
    keptBack: keptBack.rows,
    removable: removals.map(aptRemovableOf).filter(isPresent).slice(0, HOST_PACKAGE_LIMIT),
    // The host's own files say it.
    rebootRequired: null,
    listedOnly: onlyListed.rows,
    ...(holds === null ? {} : { holds: holds.slice(0, HOST_PACKAGE_LIMIT) }),
    gaps: aptGapsOf(sections, upgradable.truncated || keptBack.truncated || onlyListed.truncated),
    ...(sections.has(HOST_PACKAGE_RESCAN_SECTION) ? { rescanned: true } : {}),
    ...listsGenerationOf(sections.get(HOST_PACKAGE_CHECK_SECTION.generationAfter)),
  };
}

// The lists' time as the check ended, in the host's milliseconds: the second line of what stat printed.
function listsGenerationOf(after: Section | undefined): Pick<PackageCheck, "listsGeneration"> {
  const seconds = Number(answered(after) ? printedIn(after.lines)[1] : NaN);
  return Number.isSafeInteger(seconds) && seconds >= 0 ? { listsGeneration: seconds * MILLISECONDS_PER_SECOND } : {};
}

/**
 * The lines dnf printed in the given format, one per name with its newest version: a kernel is installed
 * once per version, and a package for two architectures (glibc) is upgraded by its name.
 */
function newestByName(section: Section | undefined, format: string): Map<string, readonly string[]> {
  const fieldCount = format.split(" ").length;
  const newest = new Map<string, readonly string[]>();
  for (const fields of printedIn(section?.lines ?? []).map((line) => line.split(" "))) {
    const [name = "", version = ""] = fields;
    const known = newest.get(name)?.[1];
    const wanted = fields.length === fieldCount && isName(name) && isVersion(version);
    if (wanted && (known === undefined || isNewer(version, known))) {
      newest.set(name, fields);
    }
  }
  return newest;
}

function rebootRequiredOf(section: Section | undefined): boolean | null {
  if (section?.exitCode === 0) {
    return false;
  }
  const said = printedIn(section?.lines ?? []).some((line) => line.startsWith(DNF_REBOOT_NEEDED_TEXT));
  return section?.exitCode === DNF_REBOOT_NEEDED_EXIT && said ? true : null;
}

/** dnf's answers: what is installed, what upgrades it and from where, which of it is a security fix. */
function parseDnfCheck(sections: Sections): PackageCheck {
  const section = (name: string) => sections.get(name);
  const installed = newestByName(section(HOST_PACKAGE_CHECK_SECTION.installed), DNF_FORMAT.installed);
  const security = new Set(printedIn(section(HOST_PACKAGE_CHECK_SECTION.security)?.lines ?? []));
  const upgrades = newestByName(section(HOST_PACKAGE_CHECK_SECTION.upgrades), DNF_FORMAT.upgrade);
  const described = describedBy(summariesIn(section(HOST_PACKAGE_CHECK_SECTION.summaries)));
  const upgradable = [...upgrades.values()].flatMap(([name = "", candidate = "", , repository = ""]) => {
    const current = installed.get(name)?.[1];
    if (current === undefined) {
      return [];
    }
    const origins = [repository.slice(0, PACKAGE_ORIGIN_CHARACTERS)];
    return [described({ name, installed: current, candidate, origins, security: security.has(name) })];
  });
  const unneeded = newestByName(section(HOST_PACKAGE_CHECK_SECTION.unneeded), DNF_FORMAT.removable);
  return {
    ...refreshOf(section(HOST_PACKAGE_CHECK_SECTION.refresh)),
    // dpkg's half-done state has no dnf counterpart: rpm finishes or rolls back.
    needsRepair: false,
    upgradable: upgradable.slice(0, HOST_PACKAGE_LIMIT),
    keptBack: [],
    removable: [...unneeded.values()]
      .map(([name = "", version = ""]) => ({ name, installed: version }))
      .slice(0, HOST_PACKAGE_LIMIT),
    rebootRequired: rebootRequiredOf(section(HOST_PACKAGE_CHECK_SECTION.reboot)),
    // Without dnf's advisories, which updates fix security is not known: the check is partial.
    gaps: answered(section(HOST_PACKAGE_CHECK_SECTION.security)) ? [] : [PACKAGE_CHECK_GAP.security],
  };
}

// The lists a check cannot do without: what an upgrade would change, and on dnf what is installed. Without one, an
// empty list would read as a host with nothing to do. The rest may fail as hosts differ, and the check still stands.
const REQUIRED_SECTIONS: Record<HostPackageManager, readonly string[]> = {
  [HOST_PACKAGE_MANAGER.apt]: [HOST_PACKAGE_CHECK_SECTION.upgrade],
  [HOST_PACKAGE_MANAGER.dnf]: [HOST_PACKAGE_CHECK_SECTION.installed, HOST_PACKAGE_CHECK_SECTION.upgrades],
};

/**
 * Why the check's log cannot stand for the host's packages: a list it needs that is not there, stopped part way, or
 * failed, in the package manager's own words. Null when every one answered in full.
 */
export function incompleteCheck(manager: HostPackageManager, log: string): string | null {
  const sections = sectionsOf(log);
  for (const name of REQUIRED_SECTIONS[manager]) {
    const section = sections.get(name);
    if (section === undefined || section.exitCode === null) {
      return HOST_PACKAGE_OUTCOMES.checkIncomplete(name, HOST_PACKAGE_OUTCOMES.checkCutShort);
    }
    if (section.exitCode !== 0) {
      const problem = problemIn(section.lines.join("\n")) || `exit ${section.exitCode}`;
      return HOST_PACKAGE_OUTCOMES.checkIncomplete(name, problem);
    }
  }
  if (manager === HOST_PACKAGE_MANAGER.apt) {
    for (const name of [HOST_PACKAGE_CHECK_SECTION.upgrade, HOST_PACKAGE_CHECK_SECTION.distUpgrade]) {
      // New dependencies lack the bracketed installed version and are never offered for upgrade.
      if (sections.get(name)?.lines.some((line) => /^Inst\s+\S+\s+\[/.test(line) && !aptUpdateOf(line))) {
        return HOST_PACKAGE_OUTCOMES.checkIncomplete(name, "Unrecognized installed-package row.");
      }
    }
  }
  return null;
}

/** What the check's log says, read the way its package manager wrote it. */
export function parseCheck(manager: HostPackageManager, log: string): PackageCheck {
  const sections = sectionsOf(log);
  return manager === HOST_PACKAGE_MANAGER.dnf ? parseDnfCheck(sections) : parseAptCheck(sections);
}
