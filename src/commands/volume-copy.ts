import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, opendir, readdir, rm, statfs } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  CHECKPOINT,
  COPY_ATTRIBUTES,
  COPY_DIFFERENCES,
  COPY_ERRORS,
  COPY_OUTPUT_LIMIT_CODE,
  COPY_STEP,
  COPY_TROUBLE,
  EXIT_FAILURE,
  EXIT_SUCCESS,
  EXIT_USAGE,
  VOLUME_COPY_LEAVE_RUNTIME_OBJECTS,
  VOLUME_COPY_MESSAGES,
  VOLUME_COPY_OUTCOME,
  VOLUME_COPY_VERB,
  type VolumeCopyOutcome,
} from "../shared/constants.js";
import { describeError } from "../shared/errors.js";

/** A successful report names the fidelity contract that was actually verified. */
export interface VolumeCopyReport {
  outcome: VolumeCopyOutcome;
  bytes: number;
  availableBytes: number;
  reason: string | null;
  // Which of the mounts a survey found blocked, by its place among those it was given.
  mount?: number;
  // How many sockets and named pipes were left out of reviewed mounts: never any where none was reviewed.
  runtimeObjects?: number;
  fidelity?: typeof CHECKPOINT.fidelity;
}

export interface CopyRoots {
  from: string;
  to: string;
}

const execute = promisify(execFile);
const keepArguments = z.tuple([z.literal(VOLUME_COPY_VERB.keep), z.coerce.number().int().positive()]);
const restoreArguments = z.tuple([z.literal(VOLUME_COPY_VERB.restore)]);
const surveyArguments = z.tuple([z.literal(VOLUME_COPY_VERB.survey)]);
const NO_SUCH_ENTRY = "ENOENT";
const isGone = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === NO_SUCH_ENTRY;
// Why it failed, as it may be said outside the host: this helper's own words as they are, and the file system's
// refusal by its code only, as Node's words for one hold the path of the file.
function sayable(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? VOLUME_COPY_MESSAGES.fileSystem(code) : describeError(error);
}
const reportOf = (
  outcome: VolumeCopyOutcome,
  bytes = 0,
  availableBytes = 0,
  reason: string | null = null,
): VolumeCopyReport => ({
  outcome,
  bytes,
  availableBytes,
  reason,
  ...(outcome === VOLUME_COPY_OUTCOME.kept || outcome === VOLUME_COPY_OUTCOME.restored
    ? { fidelity: CHECKPOINT.fidelity }
    : {}),
});

interface ScanOptions {
  // Data a running service still writes.
  inUse?: boolean;
  // A person reviewed this mount: its sockets and named pipes are passed over, each told to `onLeftOut`.
  leaveRuntimeObjects?: boolean;
  onLeftOut?: () => void;
  // Each entry as it is counted: for a caller that keeps a limit over several mounts together. What it throws stops
  // the scan there.
  onEntry?: () => void;
  // The bounds it keeps to: the copy's own unless a test gives smaller ones.
  limits?: ScanLimits;
}

type ScanLimits = Record<"entryLimit" | "linkLimit" | "pendingFolderCharacters" | "folderBatch", number>;

// The mounts, by their place, whose sockets and named pipes are left out; and the arguments without that one.
function reviewedPlaces(commandArguments: readonly string[]) {
  const named = commandArguments.find((argument) => argument.startsWith(VOLUME_COPY_LEAVE_RUNTIME_OBJECTS));
  const places = (named?.slice(VOLUME_COPY_LEAVE_RUNTIME_OBJECTS.length) ?? "").split(",").filter(Boolean).map(Number);
  return { places: new Set(places), rest: commandArguments.filter((argument) => argument !== named) };
}
const placeOf = (mounted: string) => Number(basename(mounted));
// Sockets and named pipes are not sent, checked or deleted for a reviewed mount; rsync's note of each one it passes
// over is turned off, as the check after the copy reads anything printed as a difference.
const WITHOUT_RUNTIME_OBJECTS = ["--no-specials", "--info=nonreg0"];

/**
 * Refuse silent omissions and links whose full relationship lies outside this one mount. `inUse` is for data a
 * running service still writes: an entry gone between being listed and being read is no finding, and hard links are
 * not judged, as both settle once the service stops and the mount is scanned again.
 */
export async function scanMount(
  path: string,
  budget: number,
  {
    inUse = false,
    leaveRuntimeObjects = false,
    onLeftOut = () => undefined,
    onEntry = () => undefined,
    limits = CHECKPOINT,
  }: ScanOptions = {},
): Promise<number> {
  const links = new Map<string, { expected: bigint; seen: bigint }>();
  let bytes = 0;
  let entries = 0;
  // The folders found and not yet read, and how long their paths are in all.
  const pending: string[] = [];
  let pendingCharacters = 0;
  // Null for an entry a running service removed meanwhile.
  const read = async <Found>(reading: Promise<Found>): Promise<Found | null> =>
    inUse ? reading.catch((error: unknown) => (isGone(error) ? null : Promise.reject(error))) : reading;
  // One entry, looked at and counted; a folder is put aside to be read in its turn, so no folder is held open
  // while another is read, however deep the tree.
  const look = async (entry: string): Promise<void> => {
    if (++entries > limits.entryLimit) throw new Error(VOLUME_COPY_MESSAGES.entryLimit);
    onEntry();
    const stats = await read(lstat(entry, { bigint: true }));
    if (stats === null) return;
    if (stats.isDirectory()) {
      pendingCharacters += entry.length;
      if (pendingCharacters > limits.pendingFolderCharacters) throw new Error(VOLUME_COPY_MESSAGES.pendingFolders);
      pending.push(entry);
      return;
    }
    // Made anew by the app when it starts: left out where that mount was reviewed, and in the way where not.
    if (stats.isSocket() || stats.isFIFO()) {
      if (!leaveRuntimeObjects) throw new Error(VOLUME_COPY_MESSAGES.runtimeObjects);
      onLeftOut();
      return;
    }
    if (!stats.isFile() && !stats.isSymbolicLink()) throw new Error(VOLUME_COPY_MESSAGES.specialFile);
    if (stats.nlink > 1n) {
      const key = `${stats.dev}:${stats.ino}`;
      const previous = links.get(key);
      if (previous === undefined && links.size >= limits.linkLimit) throw new Error(VOLUME_COPY_MESSAGES.linkLimit);
      links.set(key, { expected: stats.nlink, seen: (previous?.seen ?? 0n) + 1n });
      if (previous !== undefined) return;
    }
    if (stats.isFile()) bytes += Number(stats.size);
  };
  // A folder's names a few at a time: its size never decides how much memory reading it takes.
  const readFolder = async (folder: string): Promise<void> => {
    const opened = await read(opendir(folder, { bufferSize: limits.folderBatch }));
    if (opened === null) return;
    for await (const { name } of opened) {
      await look(join(folder, name));
      if (bytes > budget) return;
    }
  };
  await look(path);
  while (pending.length > 0 && bytes <= budget) {
    const folder = pending.pop()!;
    pendingCharacters -= folder.length;
    await readFolder(folder);
  }
  if (!inUse && bytes <= budget && [...links.values()].some(({ expected, seen }) => expected !== seen))
    throw new Error(VOLUME_COPY_MESSAGES.externalLinks);
  return bytes;
}

/**
 * Looks at what a copy would read, while its service still runs, and changes nothing: the first mount that holds more
 * entries than a copy takes, or a socket, pipe or device among its files, and which mount that is.
 */
async function survey(roots: CopyRoots, reviewed: ReadonlySet<number>): Promise<VolumeCopyReport> {
  const places = (await readdir(roots.from)).map(Number).toSorted((first, second) => first - second);
  for (const place of places) {
    const mounted = resolve(roots.from, String(place));
    // A socket, pipe, device or link mounted on its own is left out of a copy, so it stops none.
    if (!holdsData(await lstat(mounted))) continue;
    const blocker = await scanMount(mounted, Infinity, { inUse: true, leaveRuntimeObjects: reviewed.has(place) }).then(
      () => null,
      (error: unknown) => sayable(error),
    );
    if (blocker !== null) return { ...reportOf(VOLUME_COPY_OUTCOME.blocked, 0, 0, blocker), mount: place };
  }
  return reportOf(VOLUME_COPY_OUTCOME.clear);
}

async function pairsOf(roots: CopyRoots): Promise<CopyRoots[]> {
  const sources = (await readdir(roots.from)).toSorted();
  const targets = (await readdir(roots.to)).toSorted();
  if (JSON.stringify(sources) !== JSON.stringify(targets)) throw new Error(VOLUME_COPY_MESSAGES.mismatch);
  return sources.map((name) => ({ from: resolve(roots.from, name), to: resolve(roots.to, name) }));
}

// What Node says of a run that failed: its exit code, the signal that ended it, whether Node itself stopped it.
interface CopierFailure {
  code?: unknown;
  signal?: unknown;
  killed?: unknown;
  stderr?: unknown;
}

function howItStopped({ code, signal, killed }: CopierFailure): string {
  if (code === COPY_OUTPUT_LIMIT_CODE) return COPY_TROUBLE.saidTooMuch;
  if (killed === true) return COPY_TROUBLE.tookTooLong;
  if (typeof signal === "string") return COPY_TROUBLE.killed(signal);
  if (typeof code === "number") return COPY_TROUBLE.exited(code);
  return COPY_TROUBLE.didNotRun;
}

// rsync ends an error's line with the C library's words for it and their number, as ": Permission denied (13)".
const ERROR_NUMBER_AT_END = /\((\d+)\)$/;

// Only the numbers are read, and only known ones are told, each once: whatever else a line holds stays unsaid.
function errorsIn(stderr: unknown): string[] {
  if (typeof stderr !== "string") return [];
  const named = stderr
    .split("\n")
    .map((line) => COPY_ERRORS[Number(ERROR_NUMBER_AT_END.exec(line.trim())?.[1])])
    .filter((words) => words !== undefined);
  return [...new Set(named)];
}

/** Never invoke a shell; output is bounded and never echoed because diagnostics can contain private filenames. */
export async function runCopier(program: string, args: readonly string[], step: string = COPY_STEP.copy) {
  const result = await execute(program, [...args], {
    timeout: CHECKPOINT.exitDeadlineMilliseconds,
    maxBuffer: CHECKPOINT.copyOutputBytes,
    env: { LC_ALL: "C", PATH: dirname(program), LD_LIBRARY_PATH: join(dirname(program), "lib") },
  }).catch((thrown: unknown) => {
    const failure = (thrown ?? {}) as CopierFailure;
    throw new Error(VOLUME_COPY_MESSAGES.failed(step, howItStopped(failure), errorsIn(failure.stderr)));
  });
  if (result.stderr !== "") {
    throw new Error(VOLUME_COPY_MESSAGES.failed(step, COPY_TROUBLE.warned, errorsIn(result.stderr)));
  }
  return result.stdout;
}

// One entry's itemized change: its kind of change and of entry, then a place for each attribute. A dot is one that
// matches, a letter one that differs, and pluses an entry the copy lacks; a deletion is an entry only the copy has.
const ITEMIZED_CHANGE = /^[<>ch.][fdLDS](.{9})$/;
const ITEMIZED_ATTRIBUTE_DIFFERS = /[a-zA-Z]/;
const ITEMIZED_NEW = "+";
const ITEMIZED_DELETION = "*";

function differencesIn(itemized: string): string[] {
  const lines = itemized.split("\n").filter((line) => line !== "");
  const extra = lines.filter((line) => line.startsWith(ITEMIZED_DELETION));
  const kept = lines.filter((line) => !line.startsWith(ITEMIZED_DELETION));
  const attributesOf = (line: string) => ITEMIZED_CHANGE.exec(line)?.[1] ?? "";
  const missing = kept.filter((line) => attributesOf(line).startsWith(ITEMIZED_NEW));
  const changed = kept.filter((line) => !attributesOf(line).startsWith(ITEMIZED_NEW));
  const attributes = COPY_ATTRIBUTES.filter((_, place) =>
    changed.some((line) => ITEMIZED_ATTRIBUTE_DIFFERS.test(attributesOf(line).charAt(place))),
  );
  return [
    changed.length > 0 ? COPY_DIFFERENCES.differ(changed.length, attributes) : null,
    missing.length > 0 ? COPY_DIFFERENCES.missing(missing.length) : null,
    extra.length > 0 ? COPY_DIFFERENCES.extra(extra.length) : null,
  ].filter((difference) => difference !== null);
}

export async function requireCopier(program: string) {
  try {
    const version = await runCopier(program, ["--version"]);
    const features = ["ACLs", "xattrs", "hardlinks", "hardlink-symlinks", "symtimes", "atimes"];
    if (
      !version.startsWith("rsync  version ") ||
      features.some((feature) => !version.includes(feature) || version.includes(`no ${feature}`))
    )
      throw new Error(VOLUME_COPY_MESSAGES.metadataUnavailable);
  } catch {
    throw new Error(VOLUME_COPY_MESSAGES.metadataUnavailable);
  }
}

// The copy sets access times; the check after it does not compare them. Reading a file moves its access time, and the
// check reads every file it compares the contents of: a file's second name, looked at after its first was read, then
// differed in nothing else, and data put back whole was called different. --open-noatime is no cure: rsync 3.4.1 reads
// a file for its checksum without it, 3.5.0 with it, and the image holds whichever Debian had when it was built.
const SET_ACCESS_TIMES = "--atimes";
const CHECK_WITHOUT_CHANGING = ["--dry-run", "--itemize-changes", "--out-format=%i"];

/**
 * Root attributes are included by trailing-slash directory transfers. Single-file mounts keep their inode. Into an
 * empty checkpoint, contents are not compared beforehand: rsync checks each file it sends as it lands, so reading
 * every byte first, and both copies again after, only makes the update wait. A restore over existing files compares
 * contents, as a file of the same size and time may still differ.
 */
async function copyAndVerify(
  program: string,
  pair: CopyRoots,
  directory: boolean,
  inPlace: boolean,
  compareContents: boolean,
  leaveRuntimeObjects = false,
) {
  const args = [
    "--archive",
    "--hard-links",
    "--acls",
    "--xattrs",
    "--open-noatime",
    "--numeric-ids",
    ...(compareContents ? ["--checksum"] : []),
    "--modify-window=-1",
    "--no-inc-recursive",
    ...(directory ? ["--delete"] : []),
    ...(inPlace ? ["--inplace"] : []),
    ...(leaveRuntimeObjects ? WITHOUT_RUNTIME_OBJECTS : []),
  ];
  const paths = ["--", directory ? `${pair.from}/` : pair.from, directory ? `${pair.to}/` : pair.to];
  await runCopier(program, [...args, SET_ACCESS_TIMES, ...paths]);
  // A zero exit status alone is not proof that ownership, hard links, ACLs and xattrs converged.
  const differences = await runCopier(program, [...args, ...CHECK_WITHOUT_CHANGING, ...paths], COPY_STEP.check);
  if (differences !== "") throw new Error(VOLUME_COPY_MESSAGES.differs(differencesIn(differences)));
}

interface CopyStep {
  pair: CopyRoots;
  directory: boolean;
  leaveRuntimeObjects: boolean;
}

// A mount whose root is a folder or a file; anything else there holds no data of the app's.
const holdsData = (root: Stats) => root.isDirectory() || root.isFile();

async function keep(
  roots: CopyRoots,
  limit: number,
  program: string,
  reviewed: ReadonlySet<number>,
): Promise<VolumeCopyReport> {
  const pairs = await pairsOf(roots);
  const disk = pairs[0] === undefined ? null : await statfs(pairs[0].to);
  const availableBytes = disk === null ? 0 : disk.bavail * disk.bsize;
  let bytes = 0;
  let runtimeObjects = 0;
  const plan: CopyStep[] = [];
  for (const pair of pairs) {
    const source = await lstat(pair.from);
    // A socket, pipe, device or link mounted on its own is the host's plumbing, never the app's data: left out.
    if (!holdsData(source)) continue;
    const leaveRuntimeObjects = reviewed.has(placeOf(pair.from));
    bytes += await scanMount(pair.from, limit - bytes, { leaveRuntimeObjects, onLeftOut: () => (runtimeObjects += 1) });
    if (bytes > limit) return reportOf(VOLUME_COPY_OUTCOME.tooBig, bytes, availableBytes);
    plan.push({
      pair: source.isFile() ? { ...pair, to: join(pair.to, CHECKPOINT.fileEntry) } : pair,
      directory: source.isDirectory(),
      leaveRuntimeObjects,
    });
  }
  if (bytes > availableBytes * CHECKPOINT.freeSpaceShare)
    return reportOf(VOLUME_COPY_OUTCOME.noRoom, bytes, availableBytes);
  await requireCopier(program);
  for (const { pair, directory, leaveRuntimeObjects } of plan)
    await copyAndVerify(program, pair, directory, false, false, leaveRuntimeObjects);
  return {
    ...reportOf(VOLUME_COPY_OUTCOME.kept, bytes, availableBytes),
    ...(runtimeObjects > 0 ? { runtimeObjects } : {}),
  };
}

async function restore(roots: CopyRoots, program: string, reviewed: ReadonlySet<number>): Promise<VolumeCopyReport> {
  const plan: CopyStep[] = [];
  for (const pair of await pairsOf(roots)) {
    const target = await lstat(pair.to);
    // Left out when kept, so nothing is put back over it either.
    if (!holdsData(target)) continue;
    const from = target.isFile() ? join(pair.from, CHECKPOINT.fileEntry) : pair.from;
    const source = await lstat(from);
    if (source.isDirectory() !== target.isDirectory() || source.isFile() !== target.isFile())
      throw new Error(VOLUME_COPY_MESSAGES.incomplete);
    // What was left out when kept is passed over where the copy goes back, too: a stopped app can leave its socket
    // behind, and it is removed with the rest and made anew.
    const leaveRuntimeObjects = reviewed.has(placeOf(pair.from));
    await scanMount(from, Infinity);
    await scanMount(pair.to, Infinity, { leaveRuntimeObjects });
    plan.push({ pair: { from, to: pair.to }, directory: target.isDirectory(), leaveRuntimeObjects });
  }
  // All roots, link boundaries and tool availability are checked before removing or replacing any data.
  await requireCopier(program);
  for (const { pair, directory, leaveRuntimeObjects } of plan) {
    // Rebuild directory link topology, including splitting unintended links between identical files.
    // Keep the mounted root itself; rsync restores its attributes and removes replacement-only xattrs.
    if (directory)
      for (const entry of await readdir(pair.to)) await rm(join(pair.to, entry), { recursive: true, force: true });
    await copyAndVerify(program, pair, directory, !directory, true, leaveRuntimeObjects);
  }
  return reportOf(VOLUME_COPY_OUTCOME.restored);
}

/** The packaged tool runs locally inside the existing isolated helper, never as a daemon or remote transfer. */
export async function runVolumeCopy(
  commandArguments: string[],
  output: Pick<Console, "log" | "error"> = console,
  roots: CopyRoots = { from: CHECKPOINT.fromTarget, to: CHECKPOINT.toTarget },
  program: string = CHECKPOINT.copyProgram,
): Promise<number> {
  const { places, rest } = reviewedPlaces(commandArguments);
  const keeping = keepArguments.safeParse(rest);
  const restoring = restoreArguments.safeParse(rest);
  const surveying = surveyArguments.safeParse(rest);
  if (!keeping.success && !restoring.success && !surveying.success) {
    output.error(VOLUME_COPY_MESSAGES.usage);
    return EXIT_USAGE;
  }
  const working = (): Promise<VolumeCopyReport> => {
    if (surveying.success) return survey(roots, places);
    return keeping.success ? keep(roots, keeping.data[1], program, places) : restore(roots, program, places);
  };
  const copying = working();
  const report = await copying.catch((error: unknown) => reportOf(VOLUME_COPY_OUTCOME.failed, 0, 0, sayable(error)));
  output.log(JSON.stringify(report));
  return report.outcome === VOLUME_COPY_OUTCOME.failed ? EXIT_FAILURE : EXIT_SUCCESS;
}
