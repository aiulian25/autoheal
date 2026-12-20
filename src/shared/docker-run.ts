import { dotenvLine } from "./compose-lint.js";
import { DOCKER_RUN_TEXT, HEX_RADIX } from "./constants.js";
import { SECRET_NAME } from "./install.js";

export const DOCKER_RUN_COMMAND = /^\s*(?:sudo\s+)?docker\s+(?:container\s+)?run\b/;

export interface ConvertedRun {
  compose: string;
  env: string;
  // Flags with no place in a Compose file, or that this does not read: said, not silently lost.
  leftOut: string[];
  suggestedName: string;
}

/** One word of a shell command, and what the shell would put something else in place of before running it. */
export interface ShellWord {
  text: string;
  // As typed: $HOME, ~, $(id -u), > file. Between single quotes or after a backslash they are text, and not here.
  asksShell: string[];
  // The line it begins on: one that a backslash carries on is one line with the next.
  line: number;
}

const IN_ENV = /^(PUID|PGID)$/;
const SECRET_LIKE = (name: string) => IN_ENV.test(name) || SECRET_NAME.test(name);
// A name Compose can read back as ${NAME}: in any other, it takes what follows a dash or a colon for a default.
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SLUG_CHARACTERS = /[^a-z0-9_-]+/g;
const DEFAULT_SERVICE = "app";
const RUN_WORD = "run";

// Between double quotes a backslash escapes only these, as in any POSIX shell; before anything else it stays.
const ESCAPED_IN_DOUBLE_QUOTES: ReadonlySet<string> = new Set(["$", "`", '"', "\\"]);
const DOUBLE_QUOTE = '"';
const SINGLE_QUOTE = "'";
const LINE_BREAK = "\n";
// A backslash at the end of a line, or of all there is: the next line goes on with this one.
const LINE_GOES_ON = /^\\(?:\r?\n|$)/;
// Outside quotes each of these ends the command: what follows is another one's.
const ENDS_COMMAND: ReadonlySet<string> = new Set([";", "&", "|"]);
// Where a word would begin: to the end of its line, or between backticks, where a command of nothing else says nothing.
const REMARK = /^(?:#.*|`#[^`]*`)/;
// Where a word would begin: one's own home folder, or that of the user it names. Compose would take its own user's.
const HOME_FOLDER = /^~(?:[A-Za-z_][\w.-]*)?(?![^\s/:;&|<>()])/;
// <port>, as people write where a value of one's own belongs: text here, though a shell would read a file by that name.
const PLACEHOLDER = /^<[^<>\s]+>/;
// What a shell works out and puts in its place, by how each begins; a $ before anything else is a dollar.
// ponytail: a $(…) holding another, or a ) between quotes, is cut short there. It is refused all the same.
const ASKS_SHELL = /^(?:\$\([^)]*\)?|`[^`]*`?|\$\{[^}]*\}?|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?$!-])/;
// Outside quotes also text with escapes of its own, $'a\nb', and where output goes or input comes from: > file, >&1,
// <(command).
const ASKS_SHELL_UNQUOTED = /^(?:\$(["'])(?:\\[^]|(?!\1)[^\\])*\1?|[<>]+(?:\([^)]*\)?|[&|]?[ \t]*[^\s;&|<>()]*))/;

const foundAt = (pattern: RegExp, source: string, at: number) => pattern.exec(source.slice(at))?.[0] ?? null;

function askedAt(source: string, at: number, quote: string | null): string | null {
  if (quote === SINGLE_QUOTE) return null;
  if (quote === DOUBLE_QUOTE) return foundAt(ASKS_SHELL, source, at);
  if (foundAt(PLACEHOLDER, source, at) !== null) return null;
  return foundAt(ASKS_SHELL_UNQUOTED, source, at) ?? foundAt(ASKS_SHELL, source, at);
}

/**
 * The words of the first command typed, as a shell would split them: quotes, remarks and line continuations, nothing
 * expanded. An unquoted `;`, `&` or `|` ends it. A new line does too where the command is whole, which is for its
 * reader to tell: each word says which line it begins on.
 */
export function shellWords(command: string): ShellWord[] {
  const words: ShellWord[] = [];
  let inWord = false;
  let quote: string | null = null;
  let line = 0;
  const add = (text: string): ShellWord => {
    if (!inWord) words.push({ text: "", asksShell: [], line });
    inWord = true;
    const word = words.at(-1)!;
    word.text += text;
    return word;
  };
  for (let at = 0; at < command.length; at += 1) {
    const character = command[at]!;
    const next = command[at + 1] ?? "";
    const goesOn = quote === SINGLE_QUOTE ? null : foundAt(LINE_GOES_ON, command, at);
    if (goesOn !== null) {
      // Outside quotes it also parts two words, which a shell runs together and nobody means to.
      if (quote === null) inWord = false;
      at += goesOn.length - 1;
      continue;
    }
    const wouldBegin = quote === null && !inWord;
    const remark = wouldBegin ? foundAt(REMARK, command, at) : null;
    if (remark !== null) {
      at += remark.length - 1;
      continue;
    }
    const homeFolder = wouldBegin ? foundAt(HOME_FOLDER, command, at) : null;
    const asked = homeFolder ?? askedAt(command, at, quote);
    if (asked !== null) {
      add(asked).asksShell.push(asked);
      at += asked.length - 1;
      continue;
    }
    if (character === quote) {
      quote = null;
      continue;
    }
    const escapesInQuotes = quote === DOUBLE_QUOTE && ESCAPED_IN_DOUBLE_QUOTES.has(next);
    const escapes = character === "\\" && (escapesInQuotes || quote === null);
    if (escapes) {
      at += 1;
      add(next);
      continue;
    }
    if (quote !== null) {
      add(character);
      continue;
    }
    if (character === DOUBLE_QUOTE || character === SINGLE_QUOTE) {
      quote = character;
      add("");
      continue;
    }
    if (ENDS_COMMAND.has(character)) break;
    if (/\s/.test(character)) {
      inWord = false;
      if (character === LINE_BREAK) line += 1;
      continue;
    }
    const text = foundAt(PLACEHOLDER, command, at) ?? character;
    add(text);
    at += text.length - 1;
  }
  return words;
}

// Text YAML reads back as itself with no quotes: nothing it takes for a number, a truth value, nothing at all, a
// key, or one of its own signs. A $ and braces are Compose's, and mean nothing to YAML where they stand.
const PLAIN_YAML = /^(?:[A-Za-z_/]|\.{1,2}\/)[A-Za-z0-9_./:@%+,=${}-]*$/;
const YAML_WORD = /^(?:y|n|yes|no|on|off|true|false|null)$/i;
const YAML_KEY_END = ":";
// What a YAML file may not hold as it is, or reads as the end of a line: control and format characters, its other
// line breaks, and code points that are no character. Each is written by its number, which YAML reads back.
const YAML_UNPRINTABLE = /[\p{C}\p{Zl}\p{Zp}]/gu;
const BASIC_PLANE_END = 0xffff;
const SHORT_ESCAPE = { mark: "u", digits: 4 } as const;
const LONG_ESCAPE = { mark: "U", digits: 8 } as const;

function yamlEscape(character: string): string {
  const code = character.codePointAt(0)!;
  const { mark, digits } = code > BASIC_PLANE_END ? LONG_ESCAPE : SHORT_ESCAPE;
  return `\\${mark}${code.toString(HEX_RADIX).padStart(digits, "0")}`;
}

// Between double quotes JSON's escapes are YAML's too, so a line break stays inside the value.
const quoted = (value: string) => JSON.stringify(value).replace(YAML_UNPRINTABLE, yamlEscape);
const readsAsItself = (value: string) =>
  PLAIN_YAML.test(value) && !value.endsWith(YAML_KEY_END) && !YAML_WORD.test(value);
/** A key or a value as YAML reads back the same text: every one written goes through here. */
const yamlText = (value: string) => (readsAsItself(value) ? value : quoted(value));
// Compose fills in every $NAME it reads, wherever it stands: a dollar that is text is written twice.
const composeText = (value: string) => value.replaceAll("$", "$$$$");
const scalar = (value: string) => yamlText(composeText(value));

// docker run's own flags, by what each takes: its switches take nothing, every other takes a value. One that is
// in neither is refused, since what follows it could be its value as much as the image.
const SHORT_FLAGS: Readonly<Record<string, string>> = {
  a: "--attach",
  c: "--cpu-shares",
  d: "--detach",
  e: "--env",
  h: "--hostname",
  i: "--interactive",
  l: "--label",
  m: "--memory",
  p: "--publish",
  P: "--publish-all",
  q: "--quiet",
  t: "--tty",
  u: "--user",
  v: "--volume",
  w: "--workdir",
};
// Spellings Docker still takes for a flag it has since renamed.
const OTHER_SPELLINGS: Readonly<Record<string, string>> = {
  "--net": "--network",
  "--dns-opt": "--dns-option",
  "--net-alias": "--network-alias",
};
const VOLUME_FLAG = "--volume";
// Flags with a value, and the Compose key each becomes.
const LIST_KEYS: Readonly<Record<string, string>> = {
  "--cap-add": "cap_add",
  "--cap-drop": "cap_drop",
  "--device": "devices",
  "--dns": "dns",
  "--add-host": "extra_hosts",
  "--tmpfs": "tmpfs",
  "--security-opt": "security_opt",
  "--sysctl": "sysctls",
  "--env-file": "env_file",
  "--group-add": "group_add",
};
const RESTART_KEY = "restart";
const TEXT_KEYS: Readonly<Record<string, string>> = {
  "--hostname": "hostname",
  "--user": "user",
  "--workdir": "working_dir",
  "--entrypoint": "entrypoint",
  "--memory": "mem_limit",
  "--cpus": "cpus",
  "--shm-size": "shm_size",
  "--pid": "pid",
  "--ipc": "ipc",
  "--runtime": "runtime",
  "--stop-signal": "stop_signal",
  "--platform": "platform",
  "--restart": RESTART_KEY,
};
const SWITCH_KEYS: Readonly<Record<string, string>> = {
  "--privileged": "privileged",
  "--read-only": "read_only",
  "--init": "init",
  "--tty": "tty",
  "--interactive": "stdin_open",
};
// Mean nothing once it is a Compose app, so they go without a word.
const NO_MEANING: ReadonlySet<string> = new Set(["--detach", "--rm"]);
const SWITCHES_NOT_CARRIED = [
  "--disable-content-trust",
  "--help",
  "--no-healthcheck",
  "--oom-kill-disable",
  "--publish-all",
  "--quiet",
  "--sig-proxy",
  "--use-api-socket",
];
const VALUES_NOT_CARRIED: ReadonlySet<string> = new Set([
  "--annotation",
  "--attach",
  "--blkio-weight",
  "--blkio-weight-device",
  "--cgroup-parent",
  "--cgroupns",
  "--cidfile",
  "--cpu-count",
  "--cpu-percent",
  "--cpu-period",
  "--cpu-quota",
  "--cpu-rt-period",
  "--cpu-rt-runtime",
  "--cpu-shares",
  "--cpuset-cpus",
  "--cpuset-mems",
  "--detach-keys",
  "--device-cgroup-rule",
  "--device-read-bps",
  "--device-read-iops",
  "--device-write-bps",
  "--device-write-iops",
  "--dns-option",
  "--dns-search",
  "--domainname",
  "--expose",
  "--gpus",
  "--health-cmd",
  "--health-interval",
  "--health-retries",
  "--health-start-interval",
  "--health-start-period",
  "--health-timeout",
  "--io-maxbandwidth",
  "--io-maxiops",
  "--ip",
  "--ip6",
  "--isolation",
  "--kernel-memory",
  "--label-file",
  "--link",
  "--link-local-ip",
  "--log-driver",
  "--log-opt",
  "--mac-address",
  "--memory-reservation",
  "--memory-swap",
  "--memory-swappiness",
  "--mount",
  "--network-alias",
  "--oom-score-adj",
  "--pids-limit",
  "--pull",
  "--stop-timeout",
  "--storage-opt",
  "--ulimit",
  "--userns",
  "--uts",
  "--volume-driver",
  "--volumes-from",
]);
// How Docker reads a switch that is given a value, as in --init=false.
const ON_WORDS: readonly string[] = ["1", "t", "T", "true", "TRUE", "True"];
const OFF_WORDS: readonly string[] = ["0", "f", "F", "false", "FALSE", "False"];
const END_OF_FLAGS = "--";
const NO_WORD: ShellWord = { text: "", asksShell: [], line: 0 };
const NETWORK_MODES: readonly string[] = ["host", "none", "bridge"];

// The folder a command is typed in, as a shell spells it. Compose reads `.` as the folder its file is in, which is
// the app's own once it is a Compose app.
const TYPED_IN_FOLDER = /^(?:\$\(pwd\)|`pwd`|\$\{PWD\}|\$PWD(?![A-Za-z0-9_]))/;
const APP_FOLDER = ".";
const MOUNT_SEPARATOR = ":";
const BIND_SOURCE = /^[/.]/;
const VOLUME_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const sourceOf = (mount: string) => mount.split(MOUNT_SEPARATOR)[0]!;
const namesVolume = (mount: string) => mount.includes(MOUNT_SEPARATOR) && !BIND_SOURCE.test(sourceOf(mount));

interface RunFacts {
  name: string | null;
  ports: string[];
  environment: { name: string; value: string | null }[];
  volumes: string[];
  networks: string[];
  labels: string[];
  lists: Map<string, string[]>;
  texts: Map<string, string>;
  switches: Set<string>;
  leftOut: string[];
  image: string | null;
  command: string[];
  // Why this cannot be a Compose file that does what the command does, in the order the command shows it.
  problems: string[];
}

interface GivenFlag {
  // Docker's long name for it.
  name: string;
  // As typed, with the value it carries in its own word: for saying it was not carried over, or is not known.
  typed: string;
  // What it was given, in its own word (--name=web, -p80:80) or the next. Null for a switch given nothing.
  value: ShellWord | null;
}

interface GivenRun {
  flags: GivenFlag[];
  // The image and what it is to run.
  rest: readonly ShellWord[];
  // The first flag docker run does not have, as typed.
  unknown: string | null;
}

function environmentPair(text: string): RunFacts["environment"][number] {
  const at = text.indexOf("=");
  return at < 0 ? { name: text, value: null } : { name: text.slice(0, at), value: text.slice(at + 1) };
}

function takeVolume(facts: RunFacts, mount: string) {
  facts.volumes.push(mount);
  // Docker takes it for a volume's name, and refuses one that is none.
  const unread = namesVolume(mount) && !VOLUME_NAME.test(sourceOf(mount));
  if (unread) facts.problems.push(DOCKER_RUN_TEXT.volumeUnread(mount));
}

// The flags whose value has a place of its own in a Compose file.
const TAKERS: Readonly<Record<string, (facts: RunFacts, value: string) => void>> = {
  "--name": (facts, value) => {
    facts.name = value;
  },
  "--publish": (facts, value) => {
    facts.ports.push(value);
  },
  [VOLUME_FLAG]: takeVolume,
  "--network": (facts, value) => {
    facts.networks.push(value);
  },
  "--label": (facts, value) => {
    facts.labels.push(value);
  },
  "--env": (facts, value) => {
    facts.environment.push(environmentPair(value));
  },
};
const SWITCHES: ReadonlySet<string> = new Set([...Object.keys(SWITCH_KEYS), ...NO_MEANING, ...SWITCHES_NOT_CARRIED]);
const TAKES_VALUE: ReadonlySet<string> = new Set([
  ...Object.keys(TAKERS),
  ...Object.keys(LIST_KEYS),
  ...Object.keys(TEXT_KEYS),
  ...VALUES_NOT_CARRIED,
]);

function longFlag(word: ShellWord): GivenFlag[] {
  const equals = word.text.indexOf("=");
  const typedName = equals < 0 ? word.text : word.text.slice(0, equals);
  const value = equals < 0 ? null : { ...word, text: word.text.slice(equals + 1) };
  return [{ name: OTHER_SPELLINGS[typedName] ?? typedName, typed: word.text, value }];
}

// One word of short flags as Docker's own reader takes it: -dit is three switches, the p of -dp takes the next
// word, and -p80:80 and -p=80:80 carry their value.
function shortFlags(word: ShellWord): GivenFlag[] {
  const letters = word.text.slice(1);
  const flags: GivenFlag[] = [];
  for (let at = 0; at < letters.length; at += 1) {
    const typed = `-${letters[at]}`;
    const name = SHORT_FLAGS[letters[at]!] ?? typed;
    const rest = letters.slice(at + 1);
    const carriesRest = rest.startsWith("=") || (rest !== "" && !SWITCHES.has(name));
    if (!carriesRest) {
      flags.push({ name, typed, value: null });
      continue;
    }
    flags.push({ name, typed: `${typed}${rest}`, value: { ...word, text: rest.replace(/^=/, "") } });
    break;
  }
  return flags;
}

const isFlag = (text: string) => text.startsWith("-") && text !== "-";

// Once the image is named, a new line is another command's, as in a shell. One that begins with a dash is none: it
// is the rest of this one with its backslash lost, as any line before the image is.
function upToNextCommand(words: readonly ShellWord[]): readonly ShellWord[] {
  const next = words.findIndex(({ text, line }, at) => at > 0 && line !== words[at - 1]!.line && !text.startsWith("-"));
  return next < 0 ? words : words.slice(0, next);
}

function givenRun(words: readonly ShellWord[]): GivenRun {
  const flags: GivenFlag[] = [];
  for (let at = 0; at < words.length; at += 1) {
    const word = words[at]!;
    if (word.text === END_OF_FLAGS) return { flags, rest: upToNextCommand(words.slice(at + 1)), unknown: null };
    if (!isFlag(word.text)) return { flags, rest: upToNextCommand(words.slice(at)), unknown: null };
    const typed = word.text.startsWith("--") ? longFlag(word) : shortFlags(word);
    const unknown = typed.find(({ name }) => !SWITCHES.has(name) && !TAKES_VALUE.has(name));
    if (unknown !== undefined) return { flags, rest: [], unknown: unknown.typed };
    const last = typed.at(-1)!;
    const takesNext = last.value === null && TAKES_VALUE.has(last.name);
    flags.push(...typed.slice(0, -1), takesNext ? { ...last, value: words[at + 1] ?? NO_WORD } : last);
    if (takesNext) at += 1;
  }
  return { flags, rest: [], unknown: null };
}

function inAppFolder(mount: ShellWord): ShellWord {
  const here = TYPED_IN_FOLDER.exec(mount.text)?.[0];
  if (here === undefined) return mount;
  const answered = mount.asksShell[0] === here ? 1 : 0;
  return {
    ...mount,
    text: `${APP_FOLDER}${mount.text.slice(here.length)}`,
    asksShell: mount.asksShell.slice(answered),
  };
}

function takeSwitch(facts: RunFacts, { name, typed, value }: GivenFlag) {
  const on = value === null || ON_WORDS.includes(value.text);
  const off = value !== null && OFF_WORDS.includes(value.text);
  if (!on && !off) {
    facts.problems.push(DOCKER_RUN_TEXT.unreadSwitch(typed));
    return;
  }
  if (NO_MEANING.has(name)) return;
  const key = SWITCH_KEYS[name];
  if (key === undefined) {
    facts.leftOut.push(typed);
    return;
  }
  // Given more than once, the last one counts.
  if (on) facts.switches.add(key);
  else facts.switches.delete(key);
}

function takeValue(facts: RunFacts, name: string, given: ShellWord) {
  const { text, asksShell } = name === VOLUME_FLAG ? inAppFolder(given) : given;
  facts.problems.push(...asksShell.map(DOCKER_RUN_TEXT.asksShell));
  const take = TAKERS[name];
  if (take !== undefined) {
    take(facts, text);
    return;
  }
  const list = LIST_KEYS[name];
  if (list === undefined) {
    facts.texts.set(TEXT_KEYS[name]!, text);
    return;
  }
  facts.lists.set(list, [...(facts.lists.get(list) ?? []), text]);
}

function take(facts: RunFacts, flag: GivenFlag) {
  if (SWITCHES.has(flag.name)) {
    takeSwitch(facts, flag);
    return;
  }
  if (VALUES_NOT_CARRIED.has(flag.name)) {
    facts.leftOut.push(flag.typed);
    return;
  }
  takeValue(facts, flag.name, flag.value ?? NO_WORD);
}

function factsOf({ flags, rest }: GivenRun): RunFacts {
  const [image, ...command] = rest;
  const facts: RunFacts = {
    name: null,
    ports: [],
    environment: [],
    volumes: [],
    networks: [],
    labels: [],
    lists: new Map(),
    texts: new Map(),
    switches: new Set(),
    leftOut: [],
    image: image?.text ?? null,
    command: command.map(({ text }) => text),
    problems: [],
  };
  flags.forEach((flag) => take(facts, flag));
  facts.problems.push(...rest.flatMap(({ asksShell }) => asksShell).map(DOCKER_RUN_TEXT.asksShell));
  return facts;
}

const list = (key: string, items: readonly string[]) => [
  `    ${key}:`,
  ...items.map((item) => `      - ${scalar(item)}`),
];

// A variable with no value given, a password or an ID is kept in the .env, and the Compose file reads it from there.
function environmentEntry({ name, value }: RunFacts["environment"][number]): { line: string; kept: string | null } {
  const inEnvFile = ENV_NAME.test(name) && (value === null || SECRET_LIKE(name));
  if (!inEnvFile) return { line: composeText(value === null ? name : `${name}=${value}`), kept: null };
  return { line: `${name}=\${${name}}`, kept: value === null ? `${name}=` : dotenvLine(name, value) };
}

function written(facts: RunFacts, image: string): ConvertedRun {
  const last = image.split("/").at(-1)!.split(/[:@]/)[0]!;
  const slug = (facts.name ?? last).toLowerCase().replace(SLUG_CHARACTERS, "-").replace(/^-+/, "");
  const service = slug || DEFAULT_SERVICE;
  const environment = facts.environment.map(environmentEntry);
  const envLines = environment.flatMap(({ kept }) => (kept === null ? [] : [kept]));
  const lines = ["services:", `  ${yamlText(service)}:`, `    image: ${scalar(image)}`];
  if (facts.name !== null) lines.push(`    container_name: ${scalar(facts.name)}`);
  for (const [key, value] of facts.texts) {
    lines.push(`    ${key}: ${key === RESTART_KEY ? quoted(composeText(value)) : scalar(value)}`);
  }
  for (const key of facts.switches) lines.push(`    ${key}: true`);
  const networkMode = facts.networks.find((name) => NETWORK_MODES.includes(name) || name.includes(MOUNT_SEPARATOR));
  const networks = facts.networks.filter((name) => name !== networkMode);
  if (networkMode !== undefined) lines.push(`    network_mode: ${scalar(networkMode)}`);
  if (facts.ports.length > 0) {
    lines.push("    ports:", ...facts.ports.map((port) => `      - ${quoted(composeText(port))}`));
  }
  if (environment.length > 0) {
    lines.push("    environment:", ...environment.map(({ line }) => `      - ${yamlText(line)}`));
  }
  if (facts.volumes.length > 0) lines.push(...list("volumes", facts.volumes));
  if (facts.labels.length > 0) lines.push(...list("labels", facts.labels));
  for (const [key, items] of facts.lists) lines.push(...list(key, items));
  if (networks.length > 0) lines.push(...list("networks", networks));
  if (facts.command.length > 0) {
    lines.push(`    command: [${facts.command.map((word) => quoted(composeText(word))).join(",")}]`);
  }
  const named = [...new Set(facts.volumes.filter(namesVolume).map(sourceOf))];
  // By its own name, as docker run would: an existing volume keeps being the one in use.
  if (named.length > 0) {
    lines.push("", "volumes:", ...named.flatMap((name) => [`  ${yamlText(name)}:`, `    name: ${scalar(name)}`]));
  }
  if (networks.length > 0) {
    lines.push("", "networks:", ...networks.flatMap((name) => [`  ${yamlText(name)}:`, "    external: true"]));
  }
  return {
    compose: `${lines.join("\n")}\n`,
    env: envLines.length === 0 ? "" : `${envLines.join("\n")}\n`,
    leftOut: facts.leftOut,
    suggestedName: service,
  };
}

/**
 * A `docker run` command as a Compose file and .env: passwords and IDs in the .env, what has no place said aloud.
 * What it cannot write as the command means it is refused, with why: a flag it does not know, and what only the
 * shell the command is typed in can work out.
 */
export function dockerRunToCompose(command: string): ConvertedRun | { problem: string } {
  const words = shellWords(command);
  const start = words.findIndex(({ text }) => text === RUN_WORD);
  if (start < 0) return { problem: DOCKER_RUN_TEXT.notRun };
  const given = givenRun(words.slice(start + 1));
  if (given.unknown !== null) return { problem: DOCKER_RUN_TEXT.unknownFlag(given.unknown) };
  const facts = factsOf(given);
  if (facts.image === null) return { problem: DOCKER_RUN_TEXT.noImage };
  const [problem] = facts.problems;
  if (problem !== undefined) return { problem };
  return written(facts, facts.image);
}
