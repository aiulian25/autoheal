import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { posix } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { z } from "zod";
import {
  STACK_OUTCOMES,
  COMMAND_BACKUP_COPY,
  COMPOSE_PROJECT_LABEL,
  HOST_HELPER,
  CHECKPOINT,
  JOB_ACTION,
  JOB_OUTPUT_CHARACTERS,
  MILLISECONDS_PER_MINUTE,
  MILLISECONDS_PER_SECOND,
  COMPOSE_DEPENDS_ON_LABEL,
  COMPOSE_SERVICE_LABEL,
  STOP_GRACE_SECONDS,
  UPDATE_PHASE,
  sizeText,
  type UpdatePhase,
} from "../shared/constants.js";
import {
  BACKUP_ASK,
  BACKUP_LEFT_OUT,
  BACKUP_METHOD,
  BACKUP_STEP,
  BACKUP_TEXT,
  BACKUP_WHY,
  CONTAINER_BACKUP,
  COPY_COMMAND,
  backupFolderName,
  backupManifestSchema,
  isHostFolder,
  type BackupAnswer,
  type BackupJobDetails,
  type BackupManifest,
  type BackupMember,
  type BackupPreview,
  type BackupRequest,
  type BackupTarget,
} from "../shared/container-backups.js";
import { describeError } from "../shared/errors.js";
import { log } from "../shared/log.js";
import type { UpdateProgress } from "../shared/protocol.js";
import { STACK_ASK, STACK_FILE_KIND, type StackFile } from "../shared/stacks.js";
import { HelperImageMissing, type HelperImage } from "./application-backups.js";
import { manifestSeal, manifestSealMatches } from "./backup-manifest-seal.js";
import type { DockerClient } from "./docker-client.js";
import type { ContainerDetails } from "./incident-report.js";
import { containerResources } from "./operation-coordinator.js";
import type { RemedyGuard } from "./remedy-guard.js";
import type { Stacks } from "./stacks.js";
import { dataMountsOf, type DataMount } from "./volume-checkpoints.js";

const NODE = "/nodejs/bin/node";
const MAIN = "/app/dist/server/main.js";
// It only passes data through: most of what it holds is the stream, not the heap.
const HELPER_HEAP = "--max-old-space-size=96";
const DATA_ROOT = "/backup-data";
const BACKUPS_ROOT = "/backups";
const COPY_ROOT = "/backup-copy";
// How Docker says a folder it was given is not there, with the folder in quotes before it.
const FOLDER_NOT_THERE = "does not exist";
const HEALTHY = "healthy";
const UNHEALTHY = "unhealthy";
const EXITED = "exited";

/** A database's own tool. Only what has been proven by a real dump and restore is listed here. */
interface DumpRecipe {
  engine: string;
  dump: string[];
  databases: string[];
  ready: string[];
  feed: string[];
  // What its dump always says on the way in, and is no fault.
  harmless: RegExp;
}

const POSTGRES_USER = 'U="${POSTGRES_USER:-$(cat "${POSTGRES_USER_FILE:-/dev/null}" 2>/dev/null)}"; U="${U:-postgres}"';
const shell = (line: string) => ["sh", "-c", `${POSTGRES_USER}; ${line}`];
const POSTGRES: DumpRecipe = {
  engine: "PostgreSQL",
  dump: shell('exec pg_dumpall -U "$U"'),
  databases: shell(
    `exec psql -X -At -U "$U" -d postgres -c "select datname from pg_database where not datistemplate order by 1"`,
  ),
  // Over TCP: while its first start runs its set-up scripts, it listens only on its socket.
  ready: shell('exec pg_isready -q -h 127.0.0.1 -U "$U"'),
  feed: shell('exec psql -X -q -U "$U" -d postgres'),
  // The image's own settings already made its first role and database, which the dump makes again.
  harmless: /(role|database) "[^"]+" already exists/,
};
const DUMP_IMAGES = /^(?:[^/]+\/)*(postgres|pgvector|timescaledb|postgis)(?::|@|$)/;

// What the helper says of each file it read back in full: its first block's checksum, as read in that pass.
interface CheckedFiles {
  firstBlocks: { file: string; sha256: string }[];
}

// What each file of a backup must read as from now on: its sealed manifest's checksum, and its first block's as just
// read back. The helper uses no other file as that one, and refuses another before writing anything from it.
function checksumsFor(manifest: BackupManifest, { firstBlocks }: CheckedFiles) {
  return (file: string) => {
    const sha256 = manifest.files.find((each) => each.file === file)?.sha256;
    const firstBlockSha256 = firstBlocks.find((each) => each.file === file)?.sha256;
    if (sha256 === undefined || firstBlockSha256 === undefined) throw new Refused(BACKUP_TEXT.sealBroken);
    return { sha256, firstBlockSha256 };
  };
}
type Checksums = ReturnType<typeof checksumsFor>;

// A file opened onto a stream is the one named, and whole, only if the helper ends saying so: why not is on its stderr.
function revealedWhole({ exitCode, stderr }: { exitCode: number | null; stderr: string }) {
  if (exitCode !== 0) throw new Error(stderr.trim() || BACKUP_TEXT.helperDied);
}

const recipeOf = (details: ContainerDetails): DumpRecipe | null =>
  DUMP_IMAGES.test(details.Config.Image ?? "") ? POSTGRES : null;

export interface ContainerBackupsDependencies {
  docker: Pick<
    DockerClient,
    | "inspect"
    | "containerSummaries"
    | "create"
    | "start"
    | "stop"
    | "remove"
    | "setRestartPolicy"
    | "streamCommand"
    | "volumes"
    | "createVolume"
    | "removeVolume"
  >;
  stacks: Pick<Stacks, "answer" | "run"> | null;
  guard: Pick<RemedyGuard, "hold" | "release" | "persisted" | "operations">;
  settings: { protectedContainers: ReadonlySet<string>; selfContainerName: string; dryRun: boolean };
  helperImage: HelperImage;
  // The dashboard alone holds the passphrase: it opens a backup's key for the job that needs it, and keeps nothing. A
  // restore sends the manifest of the backup it puts back, sealed with that key, as the dashboard opens no other.
  openKey: (jobId: string, sealedKey: string, manifest?: BackupManifest) => Promise<string>;
  reportProgress: (jobId: string, progress: UpdateProgress) => Promise<unknown>;
  // The steps a job has taken so far, for the dashboard to show as it works.
  reportOutput: (jobId: string, output: string) => Promise<unknown>;
  clock?: () => number;
  sleep?: (milliseconds: number) => Promise<unknown>;
}

interface Container {
  name: string;
  details: ContainerDetails;
}

interface Plan {
  target: BackupTarget;
  members: Container[];
  dumps: { member: Container; recipe: DumpRecipe }[];
  mounts: (DataMount & { member: string; bytes: number | null; leftOut: BackupPreview["mounts"][number]["leftOut"] })[];
  stops: Container[];
  freeBytes: number | null;
}

class Refused extends Error {}

const journalSchema = z.object({
  id: z.string(),
  revision: z.number(),
  kind: z.enum(["backup", "restore"]),
  // Only stopped may be started again by itself. Writing means data is half-way. Activating means the data is whole
  // but what it belongs with is not in place and checked yet. Incomplete means the data is whole but something the
  // restore was asked for did not happen. None of those is over, and nobody should act on it alone. Done means it is
  // over, and is only written where an earlier revision would not go: alone, that one would be taken for the last word.
  phase: z.enum(["stopped", "writing", "activating", "incomplete", "done"]),
  stopped: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      policy: z.object({ Name: z.string(), MaximumRetryCount: z.number() }).nullable(),
    }),
  ),
  // Every container a restore holds, those it found already stopped too: `stopped` is only what to start again.
  // Absent from a backup's record, and from one written before this was kept.
  held: z.array(z.string()).optional(),
  // Where a restore writes, by source. Absent from a backup's record, and from one written before this was kept.
  mounts: z.array(z.string()).optional(),
});
type JournalRecord = z.infer<typeof journalSchema>;
type Stopped = JournalRecord["stopped"];
// One volume of the journal: which operation and revision it is, and its record where that reads.
interface JournalRevision {
  volume: string;
  operation: string;
  revision: number;
  record: JournalRecord | null;
}

const OPERATION_ID_LENGTH = 36;
const operationOf = (id: string) => id.slice(0, OPERATION_ID_LENGTH);
const JOURNAL_VOLUME = new RegExp(`^${CONTAINER_BACKUP.journalPrefix}(.+)-(\\d+)$`);
const heldBy = (record: JournalRecord) => record.held ?? record.stopped.map(({ name }) => name);

// What interrupted restores hold that a new one would not put back: a container it does not stop, or one whose
// record says it wrote somewhere this one does not. A record from before its mounts were kept is told by its
// containers alone.
function notCoveredBy(earlier: readonly JournalRecord[], names: readonly string[], written: readonly string[]) {
  const writesElsewhere = (record: JournalRecord) => (record.mounts ?? []).some((source) => !written.includes(source));
  return [
    ...new Set(
      earlier.flatMap((record) =>
        writesElsewhere(record) ? heldBy(record) : heldBy(record).filter((name) => !names.includes(name)),
      ),
    ),
  ];
}

function recordIn(labels: Record<string, string> | null | undefined): JournalRecord | null {
  try {
    return journalSchema.parse(JSON.parse(labels?.[CONTAINER_BACKUP.journalRecord] ?? "null"));
  } catch {
    return null;
  }
}

// A record that reads says which operation and revision it is. One that does not is still told by its volume's name.
function revisionIn(volume: { Name: string; Labels?: Record<string, string> | null }): JournalRevision | null {
  const record = recordIn(volume.Labels);
  if (record !== null)
    return { volume: volume.Name, operation: operationOf(record.id), revision: record.revision, record };
  const named = JOURNAL_VOLUME.exec(volume.Name);
  if (named === null) return null;
  return { volume: volume.Name, operation: named[1]!, revision: Number(named[2]), record: null };
}

const nameOf = (details: ContainerDetails) => details.Name.replace(/^\//, "");
const reportSchema = z.looseObject({ ok: z.boolean(), message: z.string().optional() });
const startOrderDepends = (details: ContainerDetails) =>
  (details.Config.Labels?.[COMPOSE_DEPENDS_ON_LABEL] ?? "")
    .split(",")
    .map((part) => part.split(":")[0] ?? "")
    .filter((service) => service !== "");

/** What is depended on comes first. A loop cannot be ordered, and keeps its order. */
function startOrder(containers: readonly Container[]) {
  const serviceOf = (one: Container) => one.details.Config.Labels?.[COMPOSE_SERVICE_LABEL];
  const placed: Container[] = [];
  let waiting = [...containers];
  while (waiting.length > 0) {
    const ready = waiting.filter(({ details }) =>
      startOrderDepends(details).every(
        (service) => !waiting.some((other) => other.details !== details && serviceOf(other) === service),
      ),
    );
    const next = ready.length === 0 ? waiting : ready;
    placed.push(...next);
    waiting = waiting.filter((one) => !next.includes(one));
  }
  return placed;
}

const withSlash = (path: string) => (path.endsWith("/") ? path : `${path}/`);
const overlaps = (one: string, other: string) =>
  one === other || one.startsWith(withSlash(other)) || other.startsWith(withSlash(one));

const uniqueBySource = <Mount extends DataMount>(mounts: readonly Mount[]) => [
  ...new Map(mounts.map((mount) => [`${mount.type}:${mount.source}`, mount])).values(),
];

// Written to only where the container keeps this very data now: the manifest alone never grants a destination.
const stillMounted = ({ type, source, target }: BackupMember["mounts"][number], details: ContainerDetails) =>
  !isHostFolder(source) &&
  dataMountsOf(details).some((live) => live.type === type && live.source === source && live.target === target);

// Where a container keeps its data now, as a helper may be given it: never a host folder such as /etc.
const currentMounts = (one: Container) => dataMountsOf(one.details).filter(({ source }) => !isHostFolder(source));

interface RestoreMember {
  member: BackupMember;
  current: Container;
}

/**
 * What a restore of these writes, and what it stops while it does: them, whatever else writes where they keep their
 * data, and, for a database fed its dump, the rest of its Compose project. That database is empty until its dump is
 * in, and what uses it would find it so and keep what it saw.
 */
function restoreWork(all: readonly Container[], members: readonly RestoreMember[]) {
  const fed = members.filter(({ member }) => member.dump !== null);
  const mounts: DataMount[] = uniqueBySource([
    ...members
      .flatMap(({ member }) => member.mounts)
      .map(({ type, source, target }) => ({ type: type as DataMount["type"], source, target })),
    ...fed.flatMap(({ current }) => currentMounts(current)),
  ]);
  const fedProjects = new Set(fed.flatMap(({ current }) => projectOf(current) ?? []));
  const stopping = all.filter(
    (container) =>
      members.some(({ member }) => member.name === container.name) ||
      dataMountsOf(container.details).some(({ source }) => mounts.some((mount) => overlaps(mount.source, source))) ||
      fedProjects.has(projectOf(container) ?? ""),
  );
  return { mounts, stopping };
}

// What a restore of a backup puts back: all of it, or one container restored from its stack's backup, alone.
const wantedOf = (manifest: BackupManifest, target: BackupTarget) =>
  manifest.members.filter(({ name }) => target.container === null || name === target.container);

// What restoring a backup would stop now, of what runs, by name. Null where one of it is gone: that restore is refused.
function restoreStopsOf(all: readonly Container[], manifest: BackupManifest, target: BackupTarget) {
  const members: RestoreMember[] = [];
  for (const member of wantedOf(manifest, target)) {
    const current = all.find(({ name }) => name === member.name);
    if (current === undefined) return null;
    members.push({ member, current });
  }
  return runningNames(restoreWork(all, members).stopping);
}

const SECONDS_DIGITS = 2;
const elapsedText = (milliseconds: number) => {
  const minutes = Math.floor(milliseconds / MILLISECONDS_PER_MINUTE);
  const seconds = Math.floor((milliseconds % MILLISECONDS_PER_MINUTE) / MILLISECONDS_PER_SECOND);
  return `+${minutes}:${String(seconds).padStart(SECONDS_DIGITS, "0")}`;
};

/** What a job did, each step after the time since it began: told to the dashboard as it grows, and kept as its output. */
function stepLog(clock: () => number, tell: (text: string) => void) {
  const began = clock();
  const lines: string[] = [];
  const joined = () => lines.join("\n").slice(-JOB_OUTPUT_CHARACTERS);
  return {
    add(step: string) {
      lines.push(`${elapsedText(clock() - began)}  ${step}`);
      tell(joined());
    },
    text: () => (lines.length === 0 ? undefined : joined()),
  };
}
type StepLog = ReturnType<typeof stepLog>;

const runningNames = (containers: readonly Container[]) =>
  containers.filter(({ details }) => details.State.Running === true).map(({ name }) => name);
const sizeOfFiles = (files: BackupManifest["files"]) => sizeText(files.reduce((sum, { bytes }) => sum + bytes, 0));
const sizeOfFile = (manifest: BackupManifest, file: string) =>
  sizeText(manifest.files.find((each) => each.file === file)?.bytes ?? 0);

// What a settle started again, and what it could not; `taken` were left for something else to start.
function noteStarted(
  steps: StepLog,
  stopped: Stopped,
  failed: readonly string[],
  taken: ReadonlySet<string> = new Set(),
) {
  const started = stopped.map(({ name }) => name).filter((name) => !taken.has(name) && !failed.includes(name));
  if (started.length > 0) steps.add(BACKUP_STEP.started(started.join(", ")));
  if (failed.length > 0) steps.add(BACKUP_STEP.notStarted(failed.join(", ")));
}

const backupId = (at: number) => new Date(at).toISOString().replace(/[-:]|\.\d{3}/g, "");
// Where a host finds a target's backups: its own folder, then the one every host shared before. It only ever writes to,
// and lets go of backups in, the first.
const foldersOf = (target: BackupTarget, hostId: string | null) => [
  ...new Set([backupFolderName(target, hostId), backupFolderName(target, null)]),
];
// Where a backup is written until it is checked: beside the finished ones, under a name no list offers.
const unfinishedFolder = (target: BackupTarget, hostId: string | null, id: string) =>
  `${backupFolderName(target, hostId)}/${CONTAINER_BACKUP.unfinishedPrefix}${id}`;

// A restore names its own safety copy when going back from it means something.
export interface BackupJobResult {
  succeeded: boolean;
  outcome: string;
  recoveryBackupId?: string;
  // Each step it took, after the time since it began; absent when it stopped before taking any.
  output?: string;
}

/**
 * Backs up a container or a stack into a plain folder on its host, and puts one back. What a database's own tool can
 * do while it runs, that tool does; everything else stops, is copied by a helper, and starts again. It always starts
 * again, unless a restore has half-written its data: then it stays stopped, and says so.
 */
// What a backup saves of how its containers were made, or why it cannot.
type BackupSettings =
  | { saved: { projects: string[]; files: Pick<StackFile, "path" | "kind" | "text">[]; containers: unknown[] } }
  | { unavailable: string };

export class ContainerBackups {
  private readonly clock: () => number;
  private readonly sleep: (milliseconds: number) => Promise<unknown>;
  private readonly blocked = new Map<string, JournalRecord>();
  // Per operation, the volumes of earlier revisions that would not go when the next was written.
  private readonly lingering = new Map<string, Set<string>>();
  private busy = false;

  constructor(private readonly dependencies: ContainerBackupsDependencies) {
    this.clock = dependencies.clock ?? Date.now;
    this.sleep = dependencies.sleep ?? ((milliseconds) => new Promise((done) => setTimeout(done, milliseconds)));
  }

  // --- what a crash left behind ------------------------------------------------------------------

  private journalName = (record: Pick<JournalRecord, "id" | "revision">) =>
    `${CONTAINER_BACKUP.journalPrefix}${operationOf(record.id)}-${record.revision}`;

  // Removes journal volumes, and remembers those that would not go: a start reads the latest revision as the last
  // word, and whatever ends the operation has to know that earlier ones are still there.
  private async forget(id: string, volumes: readonly string[]) {
    const left = new Set<string>();
    for (const volume of volumes) {
      await this.dependencies.docker.removeVolume(volume).catch(() => left.add(volume));
    }
    if (left.size === 0) this.lingering.delete(operationOf(id));
    else this.lingering.set(operationOf(id), left);
    return left.size === 0;
  }

  private stillThere = (id: string) => [...(this.lingering.get(operationOf(id)) ?? [])];

  private async journal(record: Omit<JournalRecord, "revision"> & { revision?: number }) {
    const saved: JournalRecord = { ...record, revision: (record.revision ?? -1) + 1 };
    await this.dependencies.docker.createVolume(this.journalName(saved), {
      [CONTAINER_BACKUP.journalLabel]: "1",
      [CONTAINER_BACKUP.journalRecord]: JSON.stringify(saved),
    });
    const earlier = saved.revision > 0 ? [this.journalName({ id: saved.id, revision: saved.revision - 1 })] : [];
    await this.forget(saved.id, [...this.stillThere(saved.id), ...earlier]);
    return saved;
  }

  // The record of an operation that is over goes, every revision of it. Where one will not go, a last revision says
  // that it is over: left alone, an earlier one would have its containers started, or blocked, at the next start.
  private async closeJournal(record: JournalRecord) {
    // The latest goes last, and only once the earlier ones have: until then it is what says which of them is true.
    const earlierGone = await this.forget(record.id, this.stillThere(record.id));
    if (earlierGone && (await this.forget(record.id, [this.journalName(record)]))) return;
    if (record.phase === "done") return;
    await this.journal({ ...record, phase: "done", stopped: [], held: [] }).catch(() => undefined);
  }

  // A record whose scope nothing tells: an unreadable one with no readable revision, or a volume no name explains.
  private scopeUnknown: string[] = [];

  private block(record: JournalRecord) {
    for (const name of heldBy(record)) this.blocked.set(name, record);
  }

  // The latest revision of one operation is its last word, and the earlier ones go. Returns it where it says its
  // containers may be started again. Where the latest cannot be read, or two volumes claim to be it, nothing is
  // removed and everything any of its revisions names is blocked: which of them is true is for a person to say.
  private async lastWord(revisions: readonly JournalRevision[]): Promise<JournalRecord | null> {
    const [latest, ...earlier] = revisions.toSorted((one, other) => other.revision - one.revision);
    const record = latest!.record;
    const unclear = record === null || earlier[0]?.revision === latest!.revision;
    if (unclear) {
      const readable = revisions.flatMap((revision) => revision.record ?? []);
      for (const known of readable) this.block(known);
      const volumes = revisions.map(({ volume }) => volume);
      if (readable.length === 0) this.scopeUnknown.push(...volumes);
      log(BACKUP_TEXT.recordUnclear(volumes.join(", ")));
      return null;
    }
    await this.forget(
      record.id,
      earlier.map(({ volume }) => volume),
    );
    if (record.phase === "stopped") return record;
    if (record.phase === "done") await this.closeJournal(record);
    else this.block(record);
    return null;
  }

  /** On starting: whatever a backup stopped starts again. What a restore was half-way through stays stopped. */
  async recover() {
    const { docker } = this.dependencies;
    for (const summary of await docker.containerSummaries()) {
      if (summary.Labels?.[CONTAINER_BACKUP.helperLabel] !== undefined)
        await docker.remove(summary.Id).catch(() => undefined);
    }
    const operations = new Map<string, JournalRevision[]>();
    for (const volume of await docker.volumes(CONTAINER_BACKUP.journalLabel)) {
      const revision = revisionIn(volume);
      if (revision === null) {
        this.scopeUnknown.push(volume.Name);
        log(BACKUP_TEXT.recordUnclear(volume.Name));
        continue;
      }
      operations.set(revision.operation, [...(operations.get(revision.operation) ?? []), revision]);
    }
    // Half-written data, data not yet under what it belongs with, or a restore that could not finish what it was
    // asked: each waits for a person, and each is still here to be found after this runner went down. All of them are
    // known before anything starts, so that no other record starts what one of them holds.
    const toStart: JournalRecord[] = [];
    for (const revisions of operations.values()) {
      const record = await this.lastWord(revisions);
      if (record !== null) toStart.push(record);
    }
    if (this.scopeUnknown.length > 0) {
      this.holdBesideUnknown(toStart);
      return;
    }
    for (const record of toStart) await this.settle(record, new Set(this.blocked.keys()));
  }

  // A record nothing can be read from may hold any of these: none is started, and each record stays as it is, for
  // the start after a person has looked at the unreadable one.
  private holdBesideUnknown(waiting: readonly JournalRecord[]) {
    for (const record of waiting) this.block(record);
    const names = [...new Set(waiting.flatMap(heldBy))].join(", ");
    log(BACKUP_TEXT.scopeUnknown(this.scopeUnknown.join(", "), names));
  }

  isBlocked(name: string) {
    return this.blocked.has(name);
  }

  // --- what is there ----------------------------------------------------------------------------

  private async containers() {
    const { docker } = this.dependencies;
    const found: Container[] = [];
    for (const summary of await docker.containerSummaries()) {
      if (summary.Labels?.[HOST_HELPER.label] === HOST_HELPER.labelValue) continue;
      const details = await docker.inspect(summary.Id);
      if (details !== null) found.push({ name: nameOf(details), details });
    }
    return found;
  }

  private membersIn(all: readonly Container[], { container, stack }: BackupTarget) {
    if (stack !== null) return all.filter(({ details }) => details.Config.Labels?.[COMPOSE_PROJECT_LABEL] === stack);
    return all.filter(({ name }) => name === container);
  }

  private refusalFor(containers: readonly Container[]): string | null {
    const { protectedContainers, selfContainerName } = this.dependencies.settings;
    for (const { name } of containers) {
      if (name === selfContainerName) return BACKUP_TEXT.self;
      if (protectedContainers.has(name)) return BACKUP_TEXT.protected(name);
    }
    return null;
  }

  private withHelper<Result>(
    mounts: readonly DataMount[],
    {
      directory,
      copyDirectory = null,
      writable = false,
    }: { directory: string; copyDirectory?: string | null; writable?: boolean },
    work: (helper: string) => Promise<Result>,
  ): Promise<Result> {
    const { docker, helperImage } = this.dependencies;
    return helperImage().then(async (image) => {
      const helper = `${CONTAINER_BACKUP.containerPrefix}${randomUUID()}`;
      const folders = [directory, ...(copyDirectory === null ? [] : [copyDirectory])];
      const specification = {
        Image: image,
        Cmd: [COMMAND_BACKUP_COPY, COPY_COMMAND.wait],
        User: HOST_HELPER.user,
        Labels: { [HOST_HELPER.label]: HOST_HELPER.labelValue, [CONTAINER_BACKUP.helperLabel]: "1" },
        NetworkDisabled: true,
        Healthcheck: { Test: [HOST_HELPER.noHealthcheck] },
        HostConfig: {
          Mounts: mounts.map((mount, index) => ({
            Type: mount.type,
            Source: mount.source,
            Target: `${DATA_ROOT}/${index}`,
            ReadOnly: !writable,
            ...(mount.type === "volume" ? { VolumeOptions: { NoCopy: true } } : {}),
          })),
          // Binds make a missing folder: a first backup needs its home.
          Binds: [`${directory}:${BACKUPS_ROOT}`, ...(copyDirectory === null ? [] : [`${copyDirectory}:${COPY_ROOT}`])],
          ReadonlyRootfs: true,
          CapDrop: [HOST_HELPER.allCapabilities],
          CapAdd: [...CHECKPOINT.capabilities],
          SecurityOpt: [HOST_HELPER.noNewPrivileges, HOST_HELPER.noSelinuxLabel],
          NetworkMode: HOST_HELPER.network,
          Memory: CONTAINER_BACKUP.memoryBytes,
          PidsLimit: HOST_HELPER.pidsLimit,
        },
      };
      try {
        await this.startHelper(helper, specification, folders);
        return await work(helper);
      } finally {
        await docker.remove(helper).catch(() => undefined);
      }
    });
  }

  // Stock Docker makes a missing backup folder. A NAS's own build of it refuses instead, at making the helper or at
  // starting it, and its raw answer tells a person nothing of what to do.
  private async startHelper(helper: string, specification: Record<string, unknown>, folders: readonly string[]) {
    const { docker } = this.dependencies;
    try {
      await docker.create(helper, specification);
      await docker.start(helper);
    } catch (error) {
      const said = describeError(error);
      const missing = folders.find((folder) => said.includes(`'${folder}' ${FOLDER_NOT_THERE}`));
      throw missing === undefined ? error : new Refused(BACKUP_TEXT.folderMissing(missing));
    }
  }

  private command = (what: string, ...args: string[]) => [NODE, HELPER_HEAP, MAIN, COMMAND_BACKUP_COPY, what, ...args];

  /** Asks the helper one thing, with its input on stdin. Its last line says how it went. */
  private async ask<Answer extends object>(
    helper: string,
    what: string,
    input: object | Readable | null,
    { args = [], onLine }: { args?: string[]; onLine?: (line: Record<string, unknown>) => void } = {},
  ): Promise<Answer> {
    let last = "";
    let partial = "";
    // One decoder for the whole answer: a character Docker's stream splits between two pieces is read whole.
    const decoder = new StringDecoder("utf8");
    const take = (text: string) => {
      const lines = `${partial}${text}`.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines.filter((each) => each !== "")) {
        last = line;
        const parsed = safeJson(line);
        if (parsed !== null) onLine?.(parsed);
      }
    };
    const output = new Writable({
      write(chunk: Buffer, _encoding, done) {
        take(decoder.write(chunk));
        done();
      },
    });
    const stdin =
      input === null
        ? undefined
        : input instanceof Readable
          ? input
          : Readable.from([Buffer.from(JSON.stringify(input))]);
    const { stderr } = await this.dependencies.docker.streamCommand(helper, this.command(what, ...args), {
      ...(stdin === undefined ? {} : { input: stdin }),
      output,
      timeoutMilliseconds: CONTAINER_BACKUP.copyMilliseconds,
    });
    take(decoder.end());
    // Its last line, whether or not a newline ended it.
    const report = reportSchema.safeParse(safeJson(partial !== "" ? partial : last));
    if (!report.success) throw new Error(stderr || BACKUP_TEXT.helperDied);
    if (!report.data.ok) throw new Error(report.data.message ?? `The helper failed at ${what}.`);
    return report.data as unknown as Answer;
  }

  // --- what a backup would do ---------------------------------------------------------------------

  /**
   * All a job on these members could touch: them, and every container that can write where they keep their data, in
   * or above or below it, running or not, as a stopped one can be started. Worked out before anything is known of what
   * will be left out, so it holds at least what the job then stops. A restore of a database may feed it its dump, and
   * then holds the rest of its Compose project too (see restoreWork).
   */
  private scopeOf(all: readonly Container[], target: BackupTarget, restoring: boolean): Container[] {
    const members = this.membersIn(all, target);
    const sources = members
      .flatMap(({ details }) => dataMountsOf(details))
      .map(({ source }) => source)
      .filter((source) => source !== "" && !isHostFolder(source));
    const databases = restoring ? members.filter(({ details }) => recipeOf(details) !== null) : [];
    const databaseProjects = new Set(databases.flatMap((database) => projectOf(database) ?? []));
    return all.filter(
      (container) =>
        members.includes(container) ||
        dataMountsOf(container.details).some(({ source }) => sources.some((held) => overlaps(held, source))) ||
        databaseProjects.has(projectOf(container) ?? ""),
    );
  }

  private async plan(
    all: readonly Container[],
    target: BackupTarget,
    directory: string,
    include: readonly string[],
  ): Promise<Plan> {
    const members = this.membersIn(all, target);
    if (members.length === 0) throw new Refused(BACKUP_TEXT.notThere(target.stack ?? target.container ?? ""));
    const refusal = this.refusalFor(members);
    if (refusal !== null) throw new Refused(refusal);
    const stuck = members.filter(({ name }) => this.blocked.has(name));
    if (stuck.length > 0) throw new Refused(BACKUP_TEXT.blocked(stuck.map(({ name }) => name).join(", ")));
    const dumps = members.flatMap((member) => {
      const recipe = recipeOf(member.details);
      return recipe !== null && member.details.State.Running === true ? [{ member, recipe }] : [];
    });
    const dumped = new Set(dumps.map(({ member }) => member.name));
    const candidates = uniqueBySource(
      members
        .filter(({ name }) => !dumped.has(name))
        .flatMap(({ name, details }) =>
          dataMountsOf(details)
            .filter(({ source }) => source !== "" && !isHostFolder(source))
            .map((mount) => ({ ...mount, member: name })),
        ),
    );
    if (candidates.length === 0 && dumps.length === 0) throw new Refused(BACKUP_TEXT.nothing);
    const { sizes, freeBytes } = await this.withHelper(candidates, { directory }, (helper) =>
      this.ask<{ sizes: (number | null)[]; freeBytes: number }>(helper, COPY_COMMAND.measure, null, {
        args: [String(candidates.length), String(CONTAINER_BACKUP.measureMilliseconds)],
      }),
    );
    const leftOutWhy = (bytes: number | null): Plan["mounts"][number]["leftOut"] => {
      if (bytes === null) return BACKUP_LEFT_OUT.unmeasured;
      if (bytes > freeBytes) return BACKUP_LEFT_OUT.noRoom;
      return bytes > CONTAINER_BACKUP.largeBytes ? BACKUP_LEFT_OUT.large : null;
    };
    const mounts = candidates.map((mount, index) => {
      const bytes = sizes[index] ?? null;
      const why = leftOutWhy(bytes);
      return { ...mount, bytes, leftOut: include.includes(mount.source) ? null : why };
    });
    const copied = mounts.filter(({ leftOut }) => leftOut === null);
    // What shares a copied folder has to stop too. Sharing a folder that was left out does not matter.
    const stops = all.filter(({ name, details }) => {
      if (dumped.has(name)) return false;
      if (details.State.Running !== true) return false;
      if (target.stack !== null && members.some((member) => member.name === name)) return true;
      return dataMountsOf(details).some(({ source }) => copied.some((mount) => overlaps(mount.source, source)));
    });
    const refused = this.refusalFor(stops);
    if (refused !== null) throw new Refused(refused);
    return { target, members, dumps, mounts, stops, freeBytes };
  }

  private async preview(request: BackupRequest): Promise<BackupPreview> {
    const plan = await this.plan(await this.containers(), request.target, request.directory, []);
    const composed = plan.members.some(({ details }) => details.Config.Labels?.[COMPOSE_PROJECT_LABEL] !== undefined);
    const read = composed ? await this.settingsOf(plan.members) : null;
    const unavailable = read !== null && "unavailable" in read ? read.unavailable : null;
    return {
      mounts: plan.mounts.map(({ member, source, target, bytes, leftOut }) => ({
        member,
        source,
        target,
        bytes,
        leftOut,
      })),
      dumps: plan.dumps.map(({ member, recipe }) => ({ member: member.name, engine: recipe.engine })),
      stops: plan.stops.map(({ name }) => name),
      // What the backup does save, as it would read them now: never a promise its run could not keep.
      savesSettings: composed && unavailable === null,
      settingsUnavailable: unavailable,
      directory: request.directory,
      freeBytes: plan.freeBytes,
    };
  }

  private foldersFor(target: BackupTarget, all: readonly Container[], hostId: string | null) {
    const project = this.membersIn(all, target)[0]?.details.Config.Labels?.[COMPOSE_PROJECT_LABEL];
    const stack: BackupTarget[] = project === undefined ? [] : [{ container: null, stack: project }];
    return [...new Set([target, ...stack].flatMap((one) => foldersOf(one, hostId)))];
  }

  private async list(request: BackupRequest): Promise<BackupAnswer> {
    const all = await this.containers();
    const { manifests, unreadable, unreadableCount } = await this.withHelper(
      [],
      { directory: request.directory },
      (helper) =>
        this.ask<
          { manifests: { manifest: BackupManifest; sizeBytes: number }[] } & Pick<
            BackupAnswer,
            "unreadable" | "unreadableCount"
          >
        >(helper, COPY_COMMAND.list, { folders: this.foldersFor(request.target, all, request.hostId ?? null) }),
    );
    const images = new Map(all.map(({ name, details }) => [name, details.Image ?? null]));
    const backups = manifests
      .map(({ manifest, sizeBytes }) => ({
        id: manifest.id,
        createdAt: manifest.createdAt,
        why: manifest.why,
        bytes: sizeBytes,
        fromStack: manifest.target.stack !== null && request.target.stack === null,
        members: manifest.members.map(({ name, image, imageId, method }) => ({
          name,
          image,
          method,
          sameImage: imageId === null || images.get(name) === imageId,
        })),
        hasSettings: manifest.hasSettings,
        leftOut: manifest.leftOut,
        unsealed: manifest.format !== CONTAINER_BACKUP.format,
        stops: restoreStopsOf(all, manifest, request.target),
      }))
      .toSorted((one, other) => other.createdAt - one.createdAt);
    return { refusal: null, backups, unreadable, unreadableCount };
  }

  async answer(request: BackupRequest): Promise<BackupAnswer> {
    try {
      if (request.kind === BACKUP_ASK.list) return await this.list(request);
      return { refusal: null, preview: await this.preview(request) };
    } catch (error) {
      if (error instanceof Refused || error instanceof HelperImageMissing) return { refusal: error.message };
      return { refusal: describeError(error) };
    }
  }

  // --- stopping and starting --------------------------------------------------------------------

  // Each is noted before anything is done to it, through the caller's own record, so a failure at any step leaves the
  // caller knowing exactly what to put back.
  private async stopAll(
    containers: readonly Container[],
    turnOffRestart: boolean,
    note: (one: Stopped[number]) => Promise<void>,
  ) {
    const { docker, guard } = this.dependencies;
    // Last started, first stopped: an app stops before the database it needs.
    for (const { name, details } of startOrder(containers).toReversed()) {
      guard.hold(name);
      if (details.State.Running !== true) continue;
      const policy = details.HostConfig?.RestartPolicy;
      const kept =
        turnOffRestart && policy !== undefined
          ? { Name: policy.Name ?? "no", MaximumRetryCount: policy.MaximumRetryCount ?? 0 }
          : null;
      await note({ id: details.Id ?? name, name, policy: kept });
      if (kept !== null) await docker.setRestartPolicy(name, { Name: "no", MaximumRetryCount: 0 });
      await docker.stop(name, details.Config.StopTimeout ?? STOP_GRACE_SECONDS);
    }
    await guard.persisted();
  }

  // The very container that was stopped: its policy back, started, and seen running. A policy that will not go back
  // does not keep it down, but it stays on record.
  private async putBack({ id, name, policy }: Stopped[number]) {
    const { docker } = this.dependencies;
    const before = await docker.inspect(name).catch(() => null);
    if (before === null || (before.Id ?? name) !== id) return false;
    const policyBack =
      policy === null ||
      (await docker.setRestartPolicy(name, policy).then(
        () => true,
        () => false,
      ));
    const started = await docker.start(name).then(
      () => true,
      () => false,
    );
    if (!started || !policyBack) return false;
    return (await docker.inspect(name).catch(() => null))?.State.Running === true;
  }

  // Started in the order they were not stopped. Each failure is noted, and the rest still start.
  private async restartAll(stopped: Stopped) {
    const failed: string[] = [];
    for (const one of stopped.toReversed()) {
      if (!(await this.putBack(one))) failed.push(one.name);
    }
    return failed;
  }

  // Puts back what a record holds, and closes it only if all of it went back: what did not stays on record, for the
  // next start of this runner to try again. A record that cannot be rewritten stands as it was, and says more than is
  // left, which only starts what is already running.
  private async settle(record: JournalRecord, taken: ReadonlySet<string> = new Set(), close = true) {
    const failed = await this.restartAll(record.stopped.filter(({ name }) => !taken.has(name)));
    // Not closed yet where the caller has more to check: what it does with the record is its own to write.
    if (!close) return failed;
    if (failed.length === 0) {
      await this.closeJournal(record);
      return failed;
    }
    const left = record.stopped.filter(({ name }) => failed.includes(name));
    await this.journal({ ...record, stopped: left }).catch(() => undefined);
    return failed;
  }

  private release(names: readonly string[]) {
    for (const name of names) this.dependencies.guard.release(name);
  }

  // --- copying ------------------------------------------------------------------------------------

  private progress(jobId: string, phase: UpdatePhase, downloaded = 0, total: number | null = null) {
    void this.dependencies
      .reportProgress(jobId, { phase, layers: [], downloaded, total, bytesPerSecond: null, log: [] })
      .catch(() => undefined);
  }

  private async dumpDatabases(
    helper: string,
    details: BackupJobDetails["key"],
    folder: string,
    { member, recipe }: Plan["dumps"][number],
    file: string,
  ) {
    const { docker } = this.dependencies;
    const names = await collect((output) =>
      docker.streamCommand(member.name, recipe.databases, {
        output,
        timeoutMilliseconds: CONTAINER_BACKUP.startMilliseconds,
      }),
    );
    if (names.exitCode !== 0) throw new Error(BACKUP_TEXT.dumpFailed(names.stderr));
    const between = new PassThrough();
    const dumping = docker
      .streamCommand(member.name, recipe.dump, {
        output: between,
        timeoutMilliseconds: CONTAINER_BACKUP.copyMilliseconds,
      })
      .finally(() => between.end());
    const stored = await this.ask<StoredFile>(helper, COPY_COMMAND.store, between, {
      args: [folder, file, details.recipient],
    });
    const { exitCode, stderr } = await dumping;
    if (exitCode !== 0) throw new Error(BACKUP_TEXT.dumpFailed(stderr));
    if (stored.sourceBytes === 0) throw new Error(BACKUP_TEXT.dumpEmpty);
    return { stored, databases: names.text.split("\n").filter((name) => name !== "") };
  }

  /**
   * A stack's Compose files and .env, every one of them; for a container on its own, what Docker holds of how it was
   * made. Where a stack's files cannot all be read (files off on this host, a read that fails, one of them unreadable),
   * why: a backup that said it saves them never saves part of them, or none, without a person's word.
   */
  private async settingsOf(members: readonly Container[]): Promise<BackupSettings> {
    const projects = [
      ...new Set(members.flatMap(({ details }) => details.Config.Labels?.[COMPOSE_PROJECT_LABEL] ?? [])),
    ];
    const files: StackFile[] = [];
    for (const project of projects) {
      const answer = await (
        this.dependencies.stacks?.answer({ kind: STACK_ASK.read, id: randomUUID(), project }) ??
        Promise.resolve({ error: STACK_OUTCOMES.filesOff, files: null })
      ).catch((error: unknown) => ({ error: describeError(error), files: null }));
      const read = answer.files?.files ?? [];
      if (answer.error !== null || read.length === 0) {
        return {
          unavailable: BACKUP_TEXT.composeNotRead(project, answer.error ?? BACKUP_TEXT.composeIncomplete(project)),
        };
      }
      // A file with no text is one that is not there, as a stack with no .env: only the Compose file must be.
      const there = read.filter(({ text }) => text !== null);
      if (!there.some(({ kind }) => kind === STACK_FILE_KIND.compose)) {
        return { unavailable: BACKUP_TEXT.composeIncomplete(project) };
      }
      files.push(...there);
    }
    return {
      saved: {
        projects,
        files: files.map(({ path, kind, text }) => ({ path, kind, text })),
        containers:
          projects.length > 0
            ? []
            : members.map(({ name, details }) => ({ name, config: details.Config, host: details.HostConfig })),
      },
    };
  }

  /** Everything that gets sealed into a folder, once what must be stopped has stopped. */
  private async write(
    jobId: string,
    helper: string,
    folder: string,
    plan: Plan,
    key: BackupJobDetails["key"],
    why: BackupManifest["why"],
    id: string,
  ) {
    const manifestMembers = new Map<string, BackupMember>(
      plan.members.map(({ name, details }) => [
        name,
        {
          name,
          image: details.Config.Image ?? "",
          imageId: details.Image ?? null,
          method: BACKUP_METHOD.files,
          mounts: [],
          dump: null,
        },
      ]),
    );
    const files: BackupManifest["files"] = [];
    const read = await this.settingsOf(plan.members);
    // An asked backup was refused before anything stopped where they cannot be saved and nobody said to go on; a
    // safety copy takes what it can, as the restore it protects goes on regardless.
    const settings = "saved" in read ? read.saved : null;
    if (settings !== null) {
      const stored = await this.ask<StoredFile>(
        helper,
        COPY_COMMAND.store,
        Readable.from([Buffer.from(JSON.stringify(settings))]),
        {
          args: [folder, CONTAINER_BACKUP.settingsFile, key.recipient],
        },
      );
      files.push({ file: CONTAINER_BACKUP.settingsFile, bytes: stored.bytes, sha256: stored.sha256, isTar: false });
    }
    for (const [index, dump] of plan.dumps.entries()) {
      this.progress(jobId, UPDATE_PHASE.copying);
      const file = `dump-${index}.sql.age`;
      const { stored, databases } = await this.dumpDatabases(helper, key, folder, dump, file);
      files.push({ file, bytes: stored.bytes, sha256: stored.sha256, isTar: false });
      const member = manifestMembers.get(dump.member.name)!;
      member.method = BACKUP_METHOD.dump;
      member.dump = { file, databases };
    }
    const copied = plan.mounts.filter(({ leftOut }) => leftOut === null);
    const total = copied.reduce((sum, { bytes }) => sum + (bytes ?? 0), 0);
    let done = 0;
    for (const [position, mount] of copied.entries()) {
      const file = `data-${position}.tar.age`;
      const index = plan.mounts.indexOf(mount);
      const taken = await this.ask<StoredFile & { singleFile: boolean }>(
        helper,
        COPY_COMMAND.capture,
        { folder, file, index, recipient: key.recipient },
        {
          onLine: ({ copied: soFar }) => {
            if (typeof soFar === "number") this.progress(jobId, UPDATE_PHASE.copying, done + soFar, total);
          },
        },
      );
      done += taken.sourceBytes;
      files.push({ file, bytes: taken.bytes, sha256: taken.sha256, isTar: true });
      manifestMembers.get(mount.member)!.mounts.push({
        type: mount.type,
        source: mount.source,
        target: mount.target,
        file,
        singleFile: taken.singleFile,
        sourceBytes: taken.sourceBytes,
      });
    }
    return backupManifestSchema.parse({
      format: CONTAINER_BACKUP.format,
      id,
      createdAt: this.clock(),
      target: plan.target,
      why,
      members: [...manifestMembers.values()],
      hasSettings: settings !== null,
      leftOut: plan.mounts.filter(({ leftOut }) => leftOut !== null).map(({ source }) => source),
      files,
    });
  }

  /** Reads it back before it counts, and only then lets it become one of the list. */
  private async seal(
    jobId: string,
    helper: string,
    manifest: BackupManifest,
    folder: string,
    key: BackupJobDetails["key"],
    copy: boolean,
    protect: string | null = null,
  ) {
    this.progress(jobId, UPDATE_PHASE.verifyingCopy);
    const identity = await this.dependencies.openKey(jobId, key.sealedKey);
    const checked = await this.ask<CheckedFiles>(helper, COPY_COMMAND.verify, {
      folder,
      identity,
      files: manifest.files,
    });
    const { copyError } = await this.ask<{ copyError: string | null }>(helper, COPY_COMMAND.finish, {
      parent: posix.dirname(folder),
      unfinished: folder,
      manifest: { ...manifest, seal: manifestSeal(manifest, identity) },
      key: key.sealedKey,
      name: manifest.target.stack ?? manifest.target.container ?? "",
      copy,
      protect,
    });
    return { copyError, checksums: checksumsFor(manifest, checked) };
  }

  // --- the two jobs -------------------------------------------------------------------------------

  private async backUp(jobId: string, details: BackupJobDetails, all: readonly Container[], steps: StepLog) {
    const plan = await this.plan(all, details.target, details.directory, details.include);
    const needed = plan.mounts.reduce((sum, { bytes, leftOut }) => sum + (leftOut === null ? (bytes ?? 0) : 0), 0);
    if (plan.freeBytes !== null && needed > plan.freeBytes) {
      throw new Refused(BACKUP_TEXT.noRoom(sizeText(needed), sizeText(plan.freeBytes)));
    }
    if (plan.dumps.length === 0 && plan.mounts.every(({ leftOut }) => leftOut !== null)) {
      throw new Refused(BACKUP_TEXT.nothing);
    }
    // Looked at before anything stops, as it may have changed since the dialog showed it.
    const settings = await this.settingsOf(plan.members);
    if ("unavailable" in settings && details.withoutComposeFiles !== true) {
      throw new Refused(BACKUP_TEXT.composeUnreadable(settings.unavailable));
    }
    const id = backupId(this.clock());
    const folder = unfinishedFolder(details.target, details.hostId ?? null, id);
    const mounts = plan.mounts;
    return this.withHelper(mounts, details, async (helper) => {
      let record = await this.journal({ id: jobId, kind: "backup", phase: "stopped", stopped: [] });
      let manifest: BackupManifest;
      try {
        await this.stopAll(plan.stops, false, async (one) => {
          record = await this.journal({ ...record, stopped: [...record.stopped, one] });
        });
        const stoppedNow = runningNames(plan.stops);
        if (stoppedNow.length > 0) steps.add(BACKUP_STEP.stopped(stoppedNow.join(", ")));
        this.progress(jobId, UPDATE_PHASE.copying);
        manifest = await this.write(jobId, helper, folder, plan, details.key, BACKUP_WHY.asked, id);
        steps.add(BACKUP_STEP.saved(sizeOfFiles(manifest.files)));
      } catch (error) {
        const reason = describeError(error);
        steps.add(BACKUP_STEP.stoppedThere(reason));
        const failed = await this.settle(record);
        noteStarted(steps, record.stopped, failed);
        this.release(plan.stops.map(({ name }) => name));
        await this.ask(helper, COPY_COMMAND.discard, { folder }).catch(() => undefined);
        return {
          succeeded: false,
          outcome:
            failed.length === 0
              ? BACKUP_TEXT.failedRunning(reason)
              : BACKUP_TEXT.failedStopped(reason, failed.join(", ")),
        };
      }
      const failed = await this.settle(record);
      noteStarted(steps, record.stopped, failed);
      this.release(plan.stops.map(({ name }) => name));
      const { copyError } = await this.seal(
        jobId,
        helper,
        manifest,
        folder,
        details.key,
        details.copyDirectory !== null,
      ).catch(async (error: unknown) => {
        await this.ask(helper, COPY_COMMAND.discard, { folder }).catch(() => undefined);
        throw error;
      });
      steps.add(BACKUP_STEP.copyChecked);
      const size = sizeOfFiles(manifest.files);
      const notes = [
        BACKUP_TEXT.backedUp(size),
        ...(failed.length === 0 ? [] : [BACKUP_TEXT.notStarted(failed.join(", "))]),
        ...(copyError === null ? [] : [BACKUP_TEXT.copyFailed(copyError)]),
      ];
      return { succeeded: failed.length === 0, outcome: notes.join(" ") };
    });
  }

  private async waitUp(name: string) {
    const { docker } = this.dependencies;
    const giveUpAt = this.clock() + CONTAINER_BACKUP.startMilliseconds;
    while (this.clock() < giveUpAt) {
      const state = (await docker.inspect(name))?.State;
      const health = state?.Health?.Status;
      if (state?.Running === true && (health === undefined || health === HEALTHY)) return true;
      if (health === UNHEALTHY || (state?.Running !== true && state?.Status === EXITED)) return false;
      await this.sleep(CONTAINER_BACKUP.pollMilliseconds);
    }
    return false;
  }

  private async waitDatabaseReady(name: string, recipe: DumpRecipe) {
    const { docker } = this.dependencies;
    const giveUpAt = this.clock() + CONTAINER_BACKUP.startMilliseconds;
    while (this.clock() < giveUpAt) {
      const { exitCode } = await collect((output) =>
        docker.streamCommand(name, recipe.ready, { output, timeoutMilliseconds: CONTAINER_BACKUP.startMilliseconds }),
      ).catch(() => ({ exitCode: 1 }));
      if (exitCode === 0) return;
      await this.sleep(CONTAINER_BACKUP.pollMilliseconds);
    }
    throw new Error(BACKUP_TEXT.notReady(name));
  }

  /** Starts it empty with its own settings, as its image does, then feeds it the dump. */
  private async feedDump(
    helper: string,
    member: BackupMember,
    recipe: DumpRecipe,
    dump: { folder: string; identity: string; sha256: string; firstBlockSha256: string },
    indexes: number[],
  ) {
    const { docker } = this.dependencies;
    await this.ask(helper, COPY_COMMAND.empty, { indexes });
    await docker.start(member.name);
    await this.waitDatabaseReady(member.name, recipe);
    const between = new PassThrough();
    const revealing = docker.streamCommand(helper, this.command(COPY_COMMAND.reveal), {
      input: Readable.from([Buffer.from(JSON.stringify({ ...dump, file: member.dump!.file }))]),
      output: between,
      timeoutMilliseconds: CONTAINER_BACKUP.copyMilliseconds,
    });
    const fed = await collect((output) =>
      docker.streamCommand(member.name, recipe.feed, {
        input: between,
        output,
        timeoutMilliseconds: CONTAINER_BACKUP.copyMilliseconds,
      }),
    );
    revealedWhole(await revealing);
    const faults = fed.stderr.split("\n").filter((line) => /ERROR|FATAL/.test(line) && !recipe.harmless.test(line));
    if (fed.exitCode !== 0 || faults.length > 0) throw new Error(BACKUP_TEXT.feedFailed(faults[0] ?? fed.stderr));
    const now = await collect((output) =>
      docker.streamCommand(member.name, recipe.databases, {
        output,
        timeoutMilliseconds: CONTAINER_BACKUP.startMilliseconds,
      }),
    );
    const found = new Set(now.text.split("\n"));
    const missing = member.dump!.databases.filter((name) => !found.has(name));
    if (missing.length > 0) throw new Error(BACKUP_TEXT.feedMissing(missing.join(", ")));
  }

  /**
   * The Compose files, if they differ. Files changed since are kept beside them, as any save keeps them.
   *
   * A project's files are put back only where this restore covers every container the host has in that project: the
   * files say what each of its services is, and the stack is brought up from them afterwards, so applying them to a
   * stack whose other services are not part of this restore would recreate them from settings nobody reviewed, on
   * data this job never held. Where that is so the files are left alone and the others are named.
   */
  private async restoreSettings(
    helper: string,
    folder: string,
    identity: string,
    manifest: BackupManifest,
    checksums: Checksums,
    all: readonly Container[],
    restoring: ReadonlySet<string>,
  ) {
    const { stacks, docker } = this.dependencies;
    // Projects whose files are the backup's own now, saved here or already so: Compose brings them up, as what runs may
    // not be what those files say. A restore cut off before Compose ran left the files back and the newer container.
    const filesBack: string[] = [];
    // Projects whose files were to come back and did not: what they say of their containers is not what this data
    // belongs with.
    const refused: string[] = [];
    const refusals: string[] = [];
    if (!manifest.hasSettings || stacks === null) return { filesBack, refused, refusals, note: null };
    const file = CONTAINER_BACKUP.settingsFile;
    const settingsFile = { folder, file, ...checksums(file), identity };
    const opened = await collect((output) =>
      docker.streamCommand(helper, this.command(COPY_COMMAND.reveal), {
        input: Readable.from([Buffer.from(JSON.stringify(settingsFile))]),
        output,
        timeoutMilliseconds: CONTAINER_BACKUP.startMilliseconds,
      }),
    );
    revealedWhole(opened);
    const saved = savedSettingsSchema.parse(JSON.parse(opened.text));
    const wider: string[] = [];
    // Said rather than assumed: nothing here puts a container's own settings back, so its image is still the one it
    // ran before this restore, which may be newer than the data now under it.
    const ownSettings = saved.containers.map(({ name }) => name).filter((name) => restoring.has(name));
    if (ownSettings.length > 0) wider.push(BACKUP_TEXT.ownSettingsNotRestored(ownSettings.join(", ")));
    // Every project's files as they are now, read before any is written: a saved file is only known to be in place,
    // or put there, where it is found among them. One found nowhere cannot be said to be back, whichever project's
    // it was, and a project that cannot be read cannot be said to match.
    const now = new Map<string, StackFile[] | null>();
    for (const project of saved.projects) {
      const read = await stacks
        .answer({ kind: STACK_ASK.read, id: randomUUID(), project })
        .catch(() => ({ error: BACKUP_TEXT.settingsUnread, files: null }));
      now.set(project, read.error === null ? (read.files?.files ?? null) : null);
    }
    const found = new Set([...now.values()].flatMap((files) => (files ?? []).map(({ path }) => path)));
    const gone = saved.files.map(({ path }) => path).filter((path) => !found.has(path));
    const notBack = (project: string, reason: string) => {
      refused.push(project);
      refusals.push(BACKUP_TEXT.settingsNotRestored(reason));
    };
    for (const project of saved.projects) {
      const others = all
        .filter((container) => projectOf(container) === project && !restoring.has(container.name))
        .map(({ name }) => name);
      if (others.length > 0) {
        wider.push(BACKUP_TEXT.settingsWiderThanRestore(project, others.join(", ")));
        continue;
      }
      const current = now.get(project) ?? null;
      if (current === null) {
        notBack(project, BACKUP_TEXT.settingsUnread);
        continue;
      }
      if (gone.length > 0) {
        notBack(project, BACKUP_TEXT.settingsFileGone(gone.join(", ")));
        continue;
      }
      const edited = saved.files.flatMap(({ path, text }) => {
        const file = current.find((each) => each.path === path);
        if (file === undefined || file.text === text) return [];
        return [{ path, text, hash: file.hash }];
      });
      const error =
        edited.length === 0
          ? null
          : (await stacks.answer({ kind: STACK_ASK.save, id: randomUUID(), project, files: edited })).error;
      if (error !== null) {
        notBack(project, error);
        continue;
      }
      filesBack.push(project);
    }
    return { filesBack, refused, refusals, note: wider.length === 0 ? null : wider.join(" ") };
  }

  private async restore(
    jobId: string,
    details: BackupJobDetails,
    all: readonly Container[],
    held: ReadonlySet<string>,
    steps: StepLog,
  ) {
    const { dependencies } = this;
    const restoreId = details.restoreId!;
    const hostId = details.hostId ?? null;
    const folders = this.foldersFor(details.target, all, hostId);
    const found = await this.withHelper([], details, async (helper) => {
      for (const parent of folders) {
        const read = await this.ask<{ manifest: BackupManifest; key: string }>(helper, COPY_COMMAND.read, {
          folder: `${parent}/${restoreId}`,
        }).catch(() => null);
        if (read !== null) return { ...read, folder: `${parent}/${restoreId}` };
      }
      return null;
    });
    if (found === null) throw new Refused(BACKUP_TEXT.gone);
    const { manifest, folder } = found;
    if (manifest.format !== CONTAINER_BACKUP.format) throw new Refused(BACKUP_TEXT.notSealed);
    const identity = await dependencies.openKey(jobId, found.key, manifest);
    // A sound manifest moved from another backup is still not this one.
    const isThisBackup =
      manifest.id === restoreId &&
      foldersOf(manifest.target, hostId).some((parent) => folder === `${parent}/${restoreId}`);
    if (!manifestSealMatches(manifest, identity) || !isThisBackup) throw new Refused(BACKUP_TEXT.sealBroken);
    const wanted = wantedOf(manifest, details.target);
    const members = wanted.map((member) => {
      const current = all.find(({ name }) => name === member.name);
      if (current === undefined) throw new Refused(BACKUP_TEXT.notThere(member.name));
      return { member, current };
    });
    // What the backup names is only known now: a member that has left the stack is not what this job holds.
    const notHeld = members.find(({ current }) => !held.has(current.name));
    if (notHeld !== undefined) throw new Refused(BACKUP_TEXT.notHeld(notHeld.current.name));
    const refusal = this.refusalFor(members.map(({ current }) => current));
    if (refusal !== null) throw new Refused(refusal);
    for (const { member, current } of members) {
      const changed = member.mounts.find((mount) => !stillMounted(mount, current.details));
      if (changed !== undefined) throw new Refused(BACKUP_TEXT.mountChanged(member.name, changed.target));
    }
    const files = manifest.files.filter(
      ({ file }) =>
        file === CONTAINER_BACKUP.settingsFile ||
        wanted.some(({ mounts, dump }) => dump?.file === file || mounts.some((mount) => mount.file === file)),
    );
    this.progress(jobId, UPDATE_PHASE.verifyingCopy);
    const checksums = checksumsFor(
      manifest,
      await this.withHelper([], details, (helper) =>
        this.ask<CheckedFiles>(helper, COPY_COMMAND.verify, { folder, identity, files }),
      ),
    );
    steps.add(BACKUP_STEP.checked(files.length, sizeOfFiles(files)));

    // What it puts back, whatever else writes there, and what would find a database empty, all stop.
    const { mounts, stopping } = restoreWork(all, members);
    const refused = this.refusalFor(stopping);
    if (refused !== null) throw new Refused(refused);
    const outside = stopping.find(({ name }) => !held.has(name));
    if (outside !== undefined) throw new Refused(BACKUP_TEXT.notHeld(outside.name));

    return this.withHelper(mounts, { ...details, writable: true }, async (helper) => {
      const names = stopping.map(({ name }) => name);
      // A restore that stopped half-way left these stopped, on data that is not whole. This one takes over what to put
      // back, and the block with it: only a finished restore lifts it, not a new attempt that has yet to write. The new
      // record is durable before the old one goes.
      const earlier = [...new Set(names.flatMap((name) => this.blocked.get(name) ?? []))];
      const sources = mounts.map(({ source }) => source);
      const uncovered = notCoveredBy(earlier, names, sources);
      if (uncovered.length > 0) throw new Refused(BACKUP_TEXT.takesOverLess(uncovered.join(", ")));
      const halfWritten = earlier.length > 0;
      let record = await this.journal({
        id: jobId,
        kind: "restore",
        phase: halfWritten ? "writing" : "stopped",
        stopped: earlier.flatMap(({ stopped }) => stopped),
        held: [...new Set([...names, ...earlier.flatMap(heldBy)])],
        mounts: sources,
      });
      for (const old of earlier) await this.closeJournal(old);
      // `taken`: containers something else is responsible for starting, so this must not start them as they were.
      const startRest = async (taken: ReadonlySet<string> = new Set(), close = true) => {
        const failed = await this.settle(record, taken, close);
        this.release(names);
        return failed;
      };
      let written = halfWritten;
      const safetyId = backupId(this.clock() + 1000);
      const safetyFolder = unfinishedFolder(details.target, hostId, safetyId);
      // Set once there is one to go back to: this restore's own copy, for its result to name.
      let recovery: { recoveryBackupId?: string } = {};
      try {
        await this.stopAll(stopping, true, async (one) => {
          record = await this.journal({ ...record, stopped: [...record.stopped, one] });
        });
        const stoppedNow = runningNames(stopping);
        if (stoppedNow.length > 0) steps.add(BACKUP_STEP.stopped(stoppedNow.join(", ")));
        // The safety copy is of everything about to change, as files: its server is stopped, so that is exact.
        const takeSafetyCopy = async () => {
          const copy = await this.write(
            jobId,
            helper,
            safetyFolder,
            {
              target: details.target,
              members: members.map(({ current }) => current),
              dumps: [],
              mounts: mounts.map((mount) => ({
                ...mount,
                member:
                  members.find(({ current }) =>
                    dataMountsOf(current.details).some(
                      ({ source, target }) => source === mount.source && target === mount.target,
                    ),
                  )?.member.name ?? wanted[0]!.name,
                bytes: null,
                leftOut: null,
              })),
              stops: [],
              freeBytes: null,
            },
            details.key,
            BACKUP_WHY.safety,
            safetyId,
          );
          // The backup being restored is kept, however old: it is still needed.
          const sealed = await this.seal(jobId, helper, copy, safetyFolder, details.key, false, restoreId);
          return { manifest: copy, checksums: sealed.checksums };
        };
        // A copy of half-written data could only ever put half-written data back. The first attempt's copy stands.
        const safety = halfWritten ? null : await takeSafetyCopy();
        if (safety !== null) {
          recovery = { recoveryBackupId: safety.manifest.id };
          steps.add(BACKUP_STEP.safetyCopy(sizeOfFiles(safety.manifest.files)));
        }

        record = await this.journal({ ...record, phase: "writing" });
        written = true;
        this.progress(jobId, UPDATE_PHASE.restoring);
        for (const { member } of members) {
          for (const mount of member.mounts) {
            const index = mounts.findIndex(({ source, type }) => source === mount.source && type === mount.type);
            await this.ask(helper, COPY_COMMAND.restore, {
              folder,
              file: mount.file,
              ...checksums(mount.file),
              index,
              identity,
              singleFile: mount.singleFile,
            });
            steps.add(BACKUP_STEP.putBack(mount.source, sizeOfFile(manifest, mount.file)));
          }
        }
        const restoring = new Set(members.map(({ current }) => current.name));
        const settings = await this.restoreSettings(helper, folder, identity, manifest, checksums, all, restoring);
        if (settings.filesBack.length > 0) steps.add(BACKUP_STEP.filesBack(settings.filesBack.join(", ")));
        // Databases first, in what depends on them's place: their dumps go in before anything needs them.
        for (const { member, current } of members) {
          if (member.dump === null) continue;
          const recipe = recipeOf(current.details);
          if (recipe === null) throw new Error(BACKUP_TEXT.dumpFailed(member.image));
          const indexes = currentMounts(current).map(({ source, type }) =>
            mounts.findIndex((mount) => mount.source === source && mount.type === type),
          );
          try {
            const dump = { folder, identity, ...checksums(member.dump.file) };
            await this.feedDump(helper, member, recipe, dump, indexes);
            const databases = member.dump.databases.join(", ");
            steps.add(BACKUP_STEP.dumpLoaded(member.name, sizeOfFile(manifest, member.dump.file), databases));
          } catch (error) {
            // Nothing whole to go back to: the outer catch leaves it stopped.
            if (safety === null) throw error;
            const reason = describeError(error);
            steps.add(BACKUP_STEP.dumpNotLoaded(member.name, reason));
            // If this fails too, the outer catch leaves them stopped: nothing is known to be whole.
            await this.putBackSafety(helper, stopping, safety, safetyFolder, details.key, jobId, mounts);
            steps.add(BACKUP_STEP.safetyBack);
            record = await this.journal({ ...record, phase: "stopped" });
            const failed = await startRest();
            noteStarted(steps, record.stopped, failed);
            return {
              succeeded: false,
              outcome: failed.length === 0 ? reason : `${reason} ${BACKUP_TEXT.restoredNotUp(failed.join(", "))}`,
            };
          }
        }
        // Its data is whole again, but not yet under what it belongs with: a runner that stops here leaves it all
        // stopped, as half-written data is. A database already started is started again harmlessly, and gets its
        // policy back.
        record = await this.journal({ ...record, phase: "activating" });
        // The backup's own Compose files are back in place, so the stack comes up from them first and its containers
        // are made again at the settings this data belongs with. What those projects own is never started as it is:
        // the image running now may be newer than the data, and starting it on these bytes could change them for
        // good. One that Compose could not bring up is left stopped, and reported below as not back.
        const byCompose = new Set(
          stopping.filter((one) => settings.filesBack.includes(projectOf(one) ?? "")).map(({ name }) => name),
        );
        // Where the files could not come back, what they say now is not what this data belongs with: those stay
        // stopped. A database is the exception, as its own tool loaded its dump into the version that runs now.
        const dumped = new Set(members.filter(({ member }) => member.dump !== null).map(({ current }) => current.name));
        const heldBack = new Set(
          stopping
            .filter((one) => settings.refused.includes(projectOf(one) ?? "") && !dumped.has(one.name))
            .map(({ name }) => name),
        );
        // Every part that was asked for has to say it worked. A refusal is not a remark on the side: the data is
        // back, but what was wanted is not what is there, so this restore is not finished.
        const refusals: string[] = [...settings.refusals];
        for (const project of settings.filesBack) {
          const up = await dependencies.stacks?.run(JOB_ACTION.stackUp, { project, removeData: false });
          const broughtUp = up?.succeeded === true;
          const upNote = broughtUp
            ? BACKUP_STEP.broughtUp(project)
            : BACKUP_TEXT.stackNotUp(project, up?.outcome ?? "");
          steps.add(upNote);
          if (!broughtUp) refusals.push(upNote);
        }
        // Nothing is written off as done until what came back has been looked at.
        const leftToCompose = new Set([...byCompose, ...heldBack]);
        const failed = await startRest(leftToCompose, false);
        noteStarted(steps, record.stopped, failed, leftToCompose);
        const down: string[] = [...failed];
        for (const { member } of members) {
          if (heldBack.has(member.name)) continue;
          if (!(await this.waitUp(member.name)) && !down.includes(member.name)) down.push(member.name);
        }
        const looked = members.map(({ member }) => member.name).filter((name) => !heldBack.has(name));
        const membersUp = looked.filter((name) => !down.includes(name));
        const membersDown = looked.filter((name) => down.includes(name));
        if (membersUp.length > 0) steps.add(BACKUP_STEP.up(membersUp.join(", ")));
        if (membersDown.length > 0) steps.add(BACKUP_STEP.notUp(membersDown.join(", ")));
        const complete = down.length === 0 && refusals.length === 0;
        if (complete) {
          await this.closeJournal(record);
          for (const name of names) this.blocked.delete(name);
        } else {
          // It stays on record, and its containers stay Autoheal's to leave alone: a restart still finds this, and
          // a person or the next restore takes it up from here.
          record = await this.journal({ ...record, phase: "incomplete" }).catch(() => record);
          this.block(record);
        }
        const when = new Date(manifest.createdAt).toISOString().replace("T", " ").slice(0, 16);
        const notes = [
          complete ? BACKUP_TEXT.restored(when) : BACKUP_TEXT.restoredNotFinished(when),
          ...(down.length === 0 ? [] : [BACKUP_TEXT.restoredNotUp(down.join(", "))]),
          ...refusals,
          ...(heldBack.size === 0 ? [] : [BACKUP_TEXT.keptStoppedForSettings([...heldBack].join(", "))]),
          ...(settings.note === null ? [] : [settings.note]),
        ];
        return { succeeded: complete, outcome: notes.join(" "), ...recovery };
      } catch (error) {
        const reason = describeError(error);
        steps.add(BACKUP_STEP.stoppedThere(reason));
        if (!written) {
          await this.ask(helper, COPY_COMMAND.discard, { folder: safetyFolder }).catch(() => undefined);
          const failed = await startRest();
          noteStarted(steps, record.stopped, failed);
          const notes = [
            BACKUP_TEXT.restoreRefused(reason),
            ...(failed.length === 0 ? [] : [BACKUP_TEXT.notStarted(failed.join(", "))]),
          ];
          return { succeeded: false, outcome: notes.join(" ") };
        }
        // Some may have been started for their dumps: blocked, nothing should still be running on this data.
        const uncertain = await this.quiesce(stopping);
        this.release(names);
        this.block(record);
        const notes = [
          BACKUP_TEXT.restoreFailedStopped(reason, names.join(", ")),
          ...(uncertain.length === 0 ? [] : [BACKUP_TEXT.stillRunning(uncertain.join(", "))]),
        ];
        return { succeeded: false, outcome: notes.join(" "), ...recovery };
      }
    });
  }

  // Every writer stopped and seen to be: the very container the job holds, not running. Returns those it cannot say
  // that of. Stops only what runs, with each one's own grace. A gone container writes nothing.
  private async quiesce(writers: readonly Container[]) {
    const { docker } = this.dependencies;
    const uncertain: string[] = [];
    for (const { name, details } of startOrder(writers).toReversed()) {
      const before = await docker.inspect(name).catch(() => undefined);
      if (before?.State.Running === true && before.Id === details.Id) {
        await docker.stop(name, details.Config.StopTimeout ?? STOP_GRACE_SECONDS).catch(() => undefined);
      }
      const now = await docker.inspect(name).catch(() => undefined);
      const quiet = now === null || (now !== undefined && now.Id === details.Id && now.State.Running !== true);
      if (!quiet) uncertain.push(name);
    }
    return uncertain;
  }

  // A database whose dump would not load goes back to how it was: the copy taken a moment ago, as files. It writes to
  // what any of the writers uses, and some may have been started for their own dumps by now, so all of them stop first.
  private async putBackSafety(
    helper: string,
    writers: readonly Container[],
    safety: { manifest: BackupManifest; checksums: Checksums },
    safetyFolder: string,
    key: BackupJobDetails["key"],
    jobId: string,
    mounts: readonly DataMount[],
  ) {
    if ((await this.quiesce(writers)).length > 0) throw new Error(BACKUP_TEXT.notQuiet);
    const identity = await this.dependencies.openKey(jobId, key.sealedKey);
    const parent = posix.dirname(safetyFolder);
    for (const member of safety.manifest.members) {
      for (const mount of member.mounts) {
        const index = mounts.findIndex(({ source, type }) => source === mount.source && type === mount.type);
        await this.ask(helper, COPY_COMMAND.restore, {
          folder: `${parent}/${safety.manifest.id}`,
          file: mount.file,
          ...safety.checksums(mount.file),
          index,
          identity,
          singleFile: mount.singleFile,
        });
      }
    }
  }

  /** A job from the dashboard. One at a time on a host, and each holds what it stops from everything else. */
  async run(jobId: string, action: string, details: BackupJobDetails): Promise<BackupJobResult> {
    if (this.dependencies.settings.dryRun) return { succeeded: false, outcome: BACKUP_TEXT.dryRun };
    if (this.busy) return { succeeded: false, outcome: BACKUP_TEXT.otherRun };
    this.busy = true;
    const steps = stepLog(
      this.clock,
      (text) => void this.dependencies.reportOutput(jobId, text).catch(() => undefined),
    );
    try {
      const result = await this.dependencies.guard.operations.containers(
        async () => {
          const all = await this.containers();
          const scope = this.scopeOf(all, details.target, action === JOB_ACTION.restoreContainer);
          const resources = scope.flatMap(({ name, details: one }) => containerResources(name, one));
          return { all, held: new Set(scope.map(({ name }) => name)), resources: [...new Set(resources)] };
        },
        // What was seen with the lease held is the plan: the whole job runs from it, not from a later look.
        ({ all, held }) =>
          action === JOB_ACTION.restoreContainer
            ? this.restore(jobId, details, all, held, steps)
            : this.backUp(jobId, details, all, steps),
      );
      return { ...result, output: steps.text() };
    } catch (error) {
      const knownRefusal = error instanceof Refused || error instanceof HelperImageMissing;
      const outcome = knownRefusal ? error.message : BACKUP_TEXT.restoreRefused(describeError(error));
      // Where it got some way, its steps end with why it went no further.
      if (steps.text() !== undefined) steps.add(BACKUP_STEP.stoppedThere(describeError(error)));
      return { succeeded: false, outcome, output: steps.text() };
    } finally {
      this.busy = false;
    }
  }
}

type StoredFile = { bytes: number; sha256: string; sourceBytes: number };

/** The Compose project a container belongs to, or undefined where it is not part of one. */
const projectOf = (container: Container) => container.details.Config.Labels?.[COMPOSE_PROJECT_LABEL];

const savedSettingsSchema = z.object({
  projects: z.array(z.string()),
  files: z.array(z.object({ path: z.string(), text: z.string() })),
  // A container of no stack: its settings were saved, but there is no file of its own to put them back into.
  containers: z.array(z.object({ name: z.string() })).default([]),
});

function safeJson(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A short command's whole output, for when it is small enough to hold. */
async function collect(
  run: (output: Writable) => Promise<{ exitCode: number | null; stderr: string }>,
): Promise<{ exitCode: number | null; stderr: string; text: string }> {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  const { exitCode, stderr } = await run(output);
  return { exitCode, stderr, text: Buffer.concat(chunks).toString("utf8").trim() };
}
