import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import type { DockerClient } from "../../runner/docker-client.js";
import { provenanceRefusal } from "../../runner/image-provenance.js";
import type { ProvenanceSource } from "../../runner/image-updates.js";
import { containerNameOf, type ContainerDetails, type MountSpecification } from "../../runner/incident-report.js";
import { API_ERRORS, type SelfUpdateOutcome, type SelfUpdateView } from "../../shared/api.js";
import {
  ACTOR_SYSTEM,
  AUDIT_ACTIONS,
  COMMAND_SELF_UPDATE,
  DATABASE_FILE_NAME,
  DEFAULT_DATA_DIRECTORY,
  ENV_DATA_DIRECTORY,
  DEFAULT_DOCKER_SOCKET_PATH,
  IMAGE_ID_PREFIX,
  SELF_UPDATE,
  SELF_UPDATE_CLEARABLE_HELPER,
  SELF_UPDATE_FINAL,
  SELF_UPDATE_PHASE,
  SELF_UPDATE_STATUS,
  SELF_UPDATE_TEXT,
  SQLITE_SIDE_FILES,
  SYSTEM_ACTOR_LABEL,
  TARGET_AUTOHEAL,
  HOST_HELPER,
} from "../../shared/constants.js";
import type { Actor, AuditLog } from "../audit/audit-log.js";
import { describeError } from "../../shared/errors.js";
import { log } from "../../shared/log.js";
import { DomainError } from "../domain-error.js";
import {
  outcomeIn,
  unfinishedRecovery,
  unreadableReason,
  type JournalledOutcome,
  type SelfUpdateOutcomeFile,
  type SelfUpdateRecord,
} from "./self-update-outcome.js";

type SelfUpdateDocker = Pick<DockerClient, "inspect" | "inspectImage" | "pull" | "create" | "start" | "remove">;

export interface SelfUpdateDependencies {
  // Null where the control plane's container has no Docker socket.
  docker: SelfUpdateDocker | null;
  // AUTOHEAL_IMAGE: the image an update runs where its own container does not say, pulled first where it comes from a
  // registry.
  reference: string;
  outcomes: SelfUpdateOutcomeFile;
  auditLog: AuditLog;
  clock: () => number;
  // Docker names a container's hostname after its id: how the control plane finds its own container.
  ownContainer?: string;
  // Where the Docker socket is inside its container: DOCKER_SOCKET_PATH, or the default.
  socketPath?: string;
  // DATA_DIRECTORY: where this control plane keeps its database and the record of its updates. The helper is given
  // the mount that holds it, at the same place, and told the same directory, so both mean the same files.
  dataDirectory?: string;
  // The socket's group, which the helper is given as the control plane was.
  socketGroup?: () => number;
  // Where the admin asks for a signed image: the helper holds the Docker socket, so it is held to that like any update.
  provenance?: ProvenanceSource | null;
}

// Where a mount of its own container comes from, as Docker needs it for the helper's: a volume's name or a path.
function sourceOf(container: ContainerDetails, destination: string): string | null {
  const mount = container.Mounts?.find((candidate) => candidate.Destination === destination);
  return mount?.Name ?? mount?.Source ?? null;
}

/** The mount of a container that holds a directory, the nearest where one lies in another: null where none does. */
function mountHolding(container: ContainerDetails, directory: string) {
  const holding = (container.Mounts ?? [])
    .filter(({ Destination }) => directory === Destination || directory.startsWith(`${Destination}/`))
    .toSorted((one, other) => other.Destination.length - one.Destination.length)[0];
  const source = holding?.Name ?? holding?.Source;
  if (holding === undefined || source === undefined) return null;
  return { source, destination: holding.Destination, type: holding.Type ?? null };
}

// The files the helper replaces by moving a new one over the old: the database and its side files, the copy it keeps of
// it, and the update's own record. All are in the data directory itself.
const HELPER_FILES = [
  DATABASE_FILE_NAME,
  ...SQLITE_SIDE_FILES.map((suffix) => `${DATABASE_FILE_NAME}${suffix}`),
  SELF_UPDATE.snapshotFile,
  SELF_UPDATE.outcomeFile,
];
const MOUNT_TYPE_TMPFS = "tmpfs";

type HelperData = { bind: string } | { mount: MountSpecification };
// The folder inside a volume that a mount is of, where it is of less than the whole volume.
const subpathOf = (mount: MountSpecification | undefined): string | null => {
  const options = mount?.VolumeOptions as { Subpath?: unknown } | undefined;
  return typeof options?.Subpath === "string" && options.Subpath !== "" ? options.Subpath : null;
};

/**
 * How the helper is given the data directory so that it reads and replaces the very files this container does: the
 * mount that holds it, as it was made, with a volume's subpath where it has one. Null where that cannot be done, and
 * then nothing may be stopped for an update: where one of the files it replaces is itself a mount, laid over the
 * directory, the helper would copy and put back another file of the same name; where the directory is kept in memory,
 * the helper would get an empty one of its own.
 */
function helperDataOf(container: ContainerDetails, directory: string): HelperData | null {
  const holding = mountHolding(container, directory);
  if (holding === null || holding.type === MOUNT_TYPE_TMPFS) return null;
  const laidOver = (container.Mounts ?? []).some(({ Destination }) =>
    HELPER_FILES.some((file) => Destination === `${directory}/${file}`),
  );
  if (laidOver) return null;
  const asMade = (container.HostConfig?.Mounts ?? []).find(({ Target }) => Target === holding.destination);
  if (subpathOf(asMade) !== null) return { mount: asMade! };
  return { bind: `${holding.source}:${holding.destination}` };
}

const isClearable = (helper: ContainerDetails | null) =>
  helper === null || SELF_UPDATE_CLEARABLE_HELPER.includes(helper.State.Status ?? "");

/**
 * Autoheal updating itself: the control plane cannot replace its own container from inside it, so it
 * starts a one-shot helper of the new image which does (see self-update-helper.ts), with the Docker socket and the data
 * volume mounted and nothing else. The helper writes how it goes into the data volume; whichever control plane runs
 * reads it there.
 */
export class SelfUpdateService {
  private readonly ownContainer: string;
  private readonly socketPath: string;
  private readonly dataDirectory: string;
  private readonly socketGroup: () => number;
  // One update at a time, from before the first wait until its helper runs or it has failed: seeing no helper running
  // cannot be the lock, as a pull can take minutes and another request would see the same.
  private admitting = false;

  constructor(private readonly dependencies: SelfUpdateDependencies) {
    this.ownContainer = dependencies.ownContainer ?? hostname();
    this.socketPath = dependencies.socketPath ?? DEFAULT_DOCKER_SOCKET_PATH;
    this.dataDirectory = resolve(dependencies.dataDirectory ?? DEFAULT_DATA_DIRECTORY);
    this.socketGroup = dependencies.socketGroup ?? (() => statSync(this.socketPath).gid);
  }

  async view(): Promise<SelfUpdateView> {
    const { docker } = this.dependencies;
    const own = docker === null ? null : await docker.inspect(this.ownContainer);
    const record = this.dependencies.outcomes.read();
    const blocked = unreadableReason(record);
    const last = await this.lastSeen(docker, record);
    // An update from here that went well, to an image replaced since by hand, is history: it is not the last update.
    const replacedSince =
      last?.status === SELF_UPDATE_STATUS.succeeded && own?.Image !== undefined && last.to !== own.Image;
    const created = own?.Created === undefined ? Number.NaN : Date.parse(own.Created);
    return {
      unavailable: this.unavailable(docker, own),
      runningImage: own?.Image ?? null,
      runningSince: Number.isNaN(created) ? null : created,
      reference: this.referenceOf(own),
      recoveryBlocked: blocked === null ? null : SELF_UPDATE_TEXT.recoveryBlocked(blocked),
      last: replacedSince ? null : last,
    };
  }

  async start(actor: Actor): Promise<SelfUpdateView> {
    if (this.admitting) {
      throw new DomainError(API_ERRORS.selfUpdateRunning);
    }
    this.admitting = true;
    try {
      return await this.admit(actor);
    } finally {
      this.admitting = false;
    }
  }

  private async admit(actor: Actor): Promise<SelfUpdateView> {
    const { docker, outcomes, auditLog, clock } = this.dependencies;
    const own = docker === null ? null : await docker.inspect(this.ownContainer);
    if (docker === null || own === null || this.unavailable(docker, own) !== null) {
      throw new DomainError(API_ERRORS.selfUpdateUnavailable);
    }
    const reference = this.referenceOf(own);
    await this.refuseActiveHelper(docker);
    const record = outcomes.read();
    // An update may be unfinished behind a record that cannot be read: nothing new starts until a person has seen it.
    if (unreadableReason(record) !== null) {
      throw new DomainError(API_ERRORS.selfUpdateRecoveryBlocked);
    }
    // The update before this one goes into the audit log now, if no reading of its status has put it there yet: a new
    // update writes over its record, and what it came to would otherwise be in no history at all.
    this.lastAudited(record);
    const unfinished = outcomeIn(record);
    const recovery = unfinishedRecovery(unfinished);
    if (unfinished !== null && recovery !== null) {
      return this.takeUp(docker, own, unfinished, recovery.original);
    }
    // A local image, built or loaded on this machine, is used as it is: there is nothing to pull it from. One that came
    // from a registry is only as new as the registry says: unanswered, nothing is claimed and nothing starts.
    const pullFailed = await docker.pull(reference).then(
      () => false,
      () => true,
    );
    const image = await docker.inspectImage(reference);
    if (image === null) {
      throw new DomainError(API_ERRORS.selfUpdateUnavailable);
    }
    const fromRegistry = (image.RepoDigests ?? []).length > 0;
    if (pullFailed && fromRegistry) {
      throw new DomainError(API_ERRORS.selfUpdateRegistryUnreachable);
    }
    if (image.Id === own.Image) {
      throw new DomainError(API_ERRORS.selfUpdateNewest);
    }
    if ((await provenanceRefusal(this.dependencies.provenance ?? null, reference, image)) !== null) {
      throw new DomainError(API_ERRORS.selfUpdateUnsigned);
    }
    // Looked at again: the pull may have taken minutes, and this is the one step that could end a running update.
    await this.refuseActiveHelper(docker);
    await docker.remove(SELF_UPDATE.helperName);
    await this.createHelper(docker, own, own.Id ?? this.ownContainer, image.Id, reference);
    const outcome: JournalledOutcome = {
      status: SELF_UPDATE_STATUS.updating,
      from: own.Image ?? "",
      to: image.Id,
      reference,
      startedAt: clock(),
      finishedAt: null,
      message: SELF_UPDATE_TEXT.started,
      attempt: randomUUID(),
      recovery: {
        version: SELF_UPDATE.recoveryVersion,
        phase: SELF_UPDATE_PHASE.preparing,
        original: own.Id ?? this.ownContainer,
        name: containerNameOf(own),
        snapshot: null,
      },
    };
    outcomes.write(outcome);
    await this.startHelper(docker, outcome);
    auditLog.recordUserAction(
      actor,
      AUDIT_ACTIONS.selfUpdateStarted,
      { kind: TARGET_AUTOHEAL, id: own.Id ?? this.ownContainer },
      { reference, from: own.Image, to: image.Id },
    );
    return this.view();
  }

  // The tag this install was asked to run, as its compose file named it, or the name the last update noted: anything
  // else would leave that tag behind on the old image, for the next "docker compose up" to go back to.
  private referenceOf(own: ContainerDetails | null): string {
    const configured = own?.Config.Image;
    if (configured !== undefined && !configured.startsWith(IMAGE_ID_PREFIX)) return configured;
    return own?.Config.Labels?.[SELF_UPDATE.referenceLabel] ?? this.dependencies.reference;
  }

  // An update that stopped partway: a new helper takes it up by what was recorded, whichever container this is now.
  private async takeUp(
    docker: SelfUpdateDocker,
    own: ContainerDetails,
    unfinished: JournalledOutcome,
    original: string,
  ) {
    const image = await docker.inspectImage(unfinished.to);
    if (image === null) {
      throw new DomainError(API_ERRORS.selfUpdateUnavailable);
    }
    await docker.remove(SELF_UPDATE.helperName);
    await this.createHelper(docker, own, original, unfinished.to, unfinished.reference);
    await docker.start(SELF_UPDATE.helperName);
    return this.view();
  }

  private createHelper(
    docker: SelfUpdateDocker,
    own: ContainerDetails,
    original: string,
    image: string,
    reference: string,
  ) {
    const data = helperDataOf(own, this.dataDirectory);
    // Looked at again as the helper is made: with no mount for its data it would copy and put back other files.
    if (data === null) throw new DomainError(API_ERRORS.selfUpdateUnavailable);
    return docker.create(SELF_UPDATE.helperName, {
      Image: image,
      Cmd: [COMMAND_SELF_UPDATE, original, image, reference],
      Env: [`${ENV_DATA_DIRECTORY}=${this.dataDirectory}`],
      User: SELF_UPDATE.user,
      Labels: { [SELF_UPDATE.label]: "1" },
      // The image's own check is the dashboard's, which the helper is not: with no network it would read unhealthy.
      Healthcheck: { Test: [HOST_HELPER.noHealthcheck] },
      HostConfig: {
        AutoRemove: true,
        Binds: [
          `${sourceOf(own, this.socketPath)}:${DEFAULT_DOCKER_SOCKET_PATH}`,
          ...("bind" in data ? [data.bind] : []),
        ],
        ...("mount" in data ? { Mounts: [data.mount] } : {}),
        GroupAdd: [String(this.socketGroup())],
        ReadonlyRootfs: true,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges:true"],
        NetworkMode: "none",
      },
    });
  }

  // An unfinished update with no helper running is not going on, whatever it last wrote.
  private async lastSeen(docker: SelfUpdateDocker | null, record: SelfUpdateRecord) {
    const last = this.lastAudited(record);
    if (docker === null || last === null || unfinishedRecovery(outcomeIn(record)) === null) return last;
    if (last.status === SELF_UPDATE_STATUS.blocked) return last;
    const helper = await docker.inspect(SELF_UPDATE.helperName);
    if (helper?.State.Running === true) return last;
    return { ...last, status: SELF_UPDATE_STATUS.blocked, message: SELF_UPDATE_TEXT.interrupted };
  }

  private async refuseActiveHelper(docker: SelfUpdateDocker) {
    if (!isClearable(await docker.inspect(SELF_UPDATE.helperName))) {
      throw new DomainError(API_ERRORS.selfUpdateRunning);
    }
  }

  // A refused start has nothing replacing the control plane, so it is recorded as failed and cleared. If the answer was
  // only lost, the helper is running and has the update; if its state cannot be read, the next request looks again.
  private async startHelper(docker: SelfUpdateDocker, outcome: SelfUpdateOutcome) {
    const refusal = await docker.start(SELF_UPDATE.helperName).then(
      () => null,
      (error: unknown) => error,
    );
    if (refusal === null) return;
    const helper = await docker.inspect(SELF_UPDATE.helperName).catch(() => undefined);
    if (helper?.State.Running === true) return;
    if (helper === undefined || !isClearable(helper)) throw refusal;
    this.dependencies.outcomes.write({
      ...outcome,
      status: SELF_UPDATE_STATUS.failed,
      finishedAt: this.dependencies.clock(),
      message: SELF_UPDATE_TEXT.helperFailed(refusal instanceof Error ? refusal.message : String(refusal)),
    });
    await docker.remove(SELF_UPDATE.helperName).catch(() => undefined);
    throw refusal;
  }

  // Why it cannot update itself here, or null when it can: the socket, and its own container, both mounted as it needs.
  private unavailable(docker: SelfUpdateDocker | null, own: ContainerDetails | null): string | null {
    if (docker === null) {
      return SELF_UPDATE_TEXT.noSocket;
    }
    if (own === null || mountHolding(own, this.dataDirectory) === null || sourceOf(own, this.socketPath) === null) {
      return SELF_UPDATE_TEXT.noOwnContainer;
    }
    return helperDataOf(own, this.dataDirectory) === null ? SELF_UPDATE_TEXT.dataNotShareable : null;
  }

  // The last update, put in the audit log once it has finished, by whichever control plane sees it finished first.
  private lastAudited(record: SelfUpdateRecord) {
    const { outcomes, auditLog } = this.dependencies;
    const stored = outcomeIn(record);
    if (stored === null) {
      return null;
    }
    const { audited, settled, recovery, dataRestored, ...outcome } = stored;
    if (!audited && SELF_UPDATE_FINAL.includes(outcome.status)) {
      // Once for each update, whoever reads it finished first and however often the mark below is lost: its receipt is
      // its attempt, or, for a record from before attempts were kept, its target and start.
      auditLog.recordOnce(
        {
          actorKind: ACTOR_SYSTEM,
          actorLabel: SYSTEM_ACTOR_LABEL,
          action: AUDIT_ACTIONS.selfUpdateFinished,
          targetKind: TARGET_AUTOHEAL,
          details: { status: outcome.status, reference: outcome.reference, from: outcome.from, to: outcome.to },
        },
        outcome.attempt ?? `${outcome.to}@${outcome.startedAt}`,
      );
      // The mark spares the next reader a look at the log; a write that fails changes nothing but that.
      try {
        outcomes.write({ ...outcome, recovery, dataRestored }, { audited: true, settled });
      } catch (error) {
        log(describeError(error));
      }
    }
    return outcome;
  }
}
