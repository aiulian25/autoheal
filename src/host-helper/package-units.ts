import {
  DBUS_TYPE,
  HOST_PACKAGE_CHECK_SCRIPTS,
  HOST_PACKAGE_COMMANDS,
  HOST_PACKAGE_ENVIRONMENT,
  HOST_PACKAGE_LOG_FILE,
  HOST_PACKAGE_REBOOT_SCRIPT,
  HOST_PACKAGE_SHUTDOWN_SCRIPT,
  HOST_PACKAGE_STATUS_FILE,
  HOST_PACKAGE_STATUS_SCRIPT,
  HOST_PACKAGE_TIMEOUT_MICROSECONDS,
  HOST_PACKAGE_UNIT_DESCRIPTION,
  HOST_PACKAGE_WRAPPER,
  HOST_SCRIPT_NAME,
  SHELL_COMMAND_OPTION,
  SHELL_NAME,
  SHELL_PATH,
  SYSTEMD,
  type HostPackageManager,
  type HostPackageVerb,
  HOST_PACKAGE_VERB,
  REBOOT_DESPITE_HALF_INSTALLED,
} from "../shared/constants.js";
import { DbusVariant } from "./dbus-connection.js";

export interface UnitProperty {
  name: string;
  value: DbusVariant;
}

type Command = (packages: readonly string[]) => readonly string[];

const shellScript = (body: string) => () => [SHELL_PATH, SHELL_COMMAND_OPTION, body];
const { apt, dnf } = HOST_PACKAGE_COMMANDS;

// What each verb runs, by package manager; repairing is a dpkg thing, so dnf has no such verb.
const DPKG_AUDIT = [
  '  audit=$(dpkg --audit 2>&1) || { echo "Cannot verify dpkg. Check packages first."; exit 3; }',
  '  [ -z "$audit" ] || { echo "Repair dpkg before continuing."; exit 3; }',
];
const DPKG_LOCK = [
  "  if command -v lslocks >/dev/null; then",
  "    locks=$(lslocks -nr -o PATH) || exit 3",
  '    case "$locks" in */var/lib/dpkg/lock*) echo "dpkg is busy."; exit 3;; esac',
  '  elif [ -e /var/lib/dpkg/lock ]; then echo "Cannot verify dpkg locks."; exit 3',
  "  fi",
];
const preflight = (checks: readonly string[]) =>
  ["if [ -d /var/lib/dpkg ] || command -v dpkg >/dev/null; then", ...checks, "fi", 'exec "$@"'].join("\n");
export const APT_PREFLIGHT = preflight([...DPKG_AUDIT, ...DPKG_LOCK]);
// A reboot a person asked for once told the packages are half-installed: never while dpkg is at work, whatever it lists.
export const APT_LOCK_PREFLIGHT = preflight(DPKG_LOCK);

const COMMANDS: Record<HostPackageManager, Partial<Record<HostPackageVerb, Command>>> = {
  apt: {
    check: shellScript(HOST_PACKAGE_CHECK_SCRIPTS.apt),
    rescan: shellScript(HOST_PACKAGE_CHECK_SCRIPTS.aptRescan),
    upgrade: apt.upgrade,
    repair: () => apt.repair,
    autoremove: () => apt.autoremove,
    reboot: shellScript(HOST_PACKAGE_REBOOT_SCRIPT),
    shutdown: shellScript(HOST_PACKAGE_SHUTDOWN_SCRIPT),
  },
  dnf: {
    check: shellScript(HOST_PACKAGE_CHECK_SCRIPTS.dnf),
    upgrade: dnf.upgrade,
    autoremove: () => dnf.autoremove,
    reboot: shellScript(HOST_PACKAGE_REBOOT_SCRIPT),
    shutdown: shellScript(HOST_PACKAGE_SHUTDOWN_SCRIPT),
  },
};

export const verbFits = (manager: HostPackageManager, verb: HostPackageVerb) => COMMANDS[manager][verb] !== undefined;

/** The fixed command one job runs, whoever starts its unit: the helper over D-Bus, or root over SSH. */
export function packageCommand(
  manager: HostPackageManager,
  verb: HostPackageVerb,
  packages: readonly string[],
): readonly string[] {
  const command = COMMANDS[manager][verb];
  if (command === undefined) {
    throw new Error(`${manager} has no ${verb}`);
  }
  const despite = verb === HOST_PACKAGE_VERB.reboot && packages[0] === REBOOT_DESPITE_HALF_INSTALLED;
  const args = command(despite ? [] : packages);
  if (manager !== "apt" || !["reboot", "upgrade", "autoremove"].includes(verb)) return args;
  // The same final host check runs through SSH and the local helper. Arguments stay positional.
  const check = despite ? APT_LOCK_PREFLIGHT : APT_PREFLIGHT;
  return [SHELL_PATH, SHELL_COMMAND_OPTION, check, HOST_SCRIPT_NAME, ...args];
}

// One shell running one of the fixed scripts; what follows the script is "$1", "$2" and so on.
const script = (body: string, ...scriptArguments: readonly string[]) =>
  new DbusVariant(DBUS_TYPE.commands, [
    [SHELL_PATH, [SHELL_NAME, SHELL_COMMAND_OPTION, body, HOST_SCRIPT_NAME, ...scriptArguments], false],
  ]);

/**
 * The transient unit for one job: its fixed command with the output going to the job's log, and its
 * result to the job's status file once it ends. The runner reads both from the host's files.
 */
export function packageUnit(
  manager: HostPackageManager,
  verb: HostPackageVerb,
  jobId: string,
  packages: readonly string[],
): UnitProperty[] {
  const { properties } = SYSTEMD;
  return [
    {
      name: properties.description,
      value: new DbusVariant(DBUS_TYPE.string, HOST_PACKAGE_UNIT_DESCRIPTION(verb, jobId)),
    },
    { name: properties.type, value: new DbusVariant(DBUS_TYPE.string, SYSTEMD.oneshot) },
    { name: properties.collectMode, value: new DbusVariant(DBUS_TYPE.string, SYSTEMD.collectMode) },
    { name: properties.environment, value: new DbusVariant(DBUS_TYPE.stringArray, [...HOST_PACKAGE_ENVIRONMENT]) },
    { name: properties.timeout, value: new DbusVariant(DBUS_TYPE.uint64, HOST_PACKAGE_TIMEOUT_MICROSECONDS[verb]) },
    {
      name: properties.execStart,
      value: script(
        HOST_PACKAGE_WRAPPER,
        HOST_PACKAGE_LOG_FILE(jobId, verb),
        ...packageCommand(manager, verb, packages),
      ),
    },
    { name: properties.execStopPost, value: script(HOST_PACKAGE_STATUS_SCRIPT, HOST_PACKAGE_STATUS_FILE(jobId, verb)) },
  ];
}
