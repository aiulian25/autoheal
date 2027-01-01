import {
  APT_LISTED_CANDIDATE,
  APT_LISTED_SUITE_SEPARATOR,
  PACKAGE_ARCHITECTURE_PATTERN,
  PACKAGE_ARCHITECTURE_SEPARATOR,
  PACKAGE_NAME_CHARACTERS,
  PACKAGE_NAME_PATTERN,
  PACKAGE_ORIGIN_CHARACTERS,
  PACKAGE_ORIGINS_PER_PACKAGE,
  PACKAGE_VERSION_CHARACTERS,
  PACKAGE_VERSION_PATTERN,
} from "../shared/constants.js";
import type { PackageUpdate } from "../shared/protocol.js";

const fits = (text: string, limit: number, pattern: RegExp) => text.length <= limit && pattern.test(text);

/** One row of `apt list --upgradable`, every field checked: a row it cannot read is left out, never guessed at. */
export function listedCandidateOf(line: string): PackageUpdate | null {
  const [, name = "", suites = "", candidate = "", architecture = "", installed = ""] =
    APT_LISTED_CANDIDATE.exec(line.trim()) ?? [];
  const valid =
    fits(name, PACKAGE_NAME_CHARACTERS, PACKAGE_NAME_PATTERN) &&
    fits(candidate, PACKAGE_VERSION_CHARACTERS, PACKAGE_VERSION_PATTERN) &&
    fits(installed, PACKAGE_VERSION_CHARACTERS, PACKAGE_VERSION_PATTERN) &&
    PACKAGE_ARCHITECTURE_PATTERN.test(architecture);
  if (!valid) return null;
  return {
    name,
    installed,
    candidate,
    architecture,
    origins: suites
      .split(APT_LISTED_SUITE_SEPARATOR)
      .map((suite) => suite.slice(0, PACKAGE_ORIGIN_CHARACTERS))
      .slice(0, PACKAGE_ORIGINS_PER_PACKAGE),
  };
}

// One installed package's upgrade: its name without the architecture apt adds to a foreign one, its architecture and
// the exact candidate version. A row missing its architecture matches on name and version alone.
const identityOf = ({ name, architecture, candidate }: PackageUpdate) =>
  [name.split(PACKAGE_ARCHITECTURE_SEPARATOR)[0], architecture ?? "", candidate].join("/");
const looseIdentityOf = ({ name, candidate }: PackageUpdate) =>
  [name.split(PACKAGE_ARCHITECTURE_SEPARATOR)[0], candidate].join("/");

/**
 * What apt lists as having a newer version that neither simulation would install: seen, so never lost from sight,
 * but offered by nothing. Joined on name, architecture and the exact candidate: a simulation that would install
 * another version of it does not account for this one.
 */
export function listedOnly(listed: readonly PackageUpdate[], simulated: readonly PackageUpdate[]): PackageUpdate[] {
  const exact = new Set(simulated.filter(({ architecture }) => architecture !== undefined).map(identityOf));
  const loose = new Set(simulated.filter(({ architecture }) => architecture === undefined).map(looseIdentityOf));
  return listed.filter((row) => !exact.has(identityOf(row)) && !loose.has(looseIdentityOf(row)));
}
