import { randomUUID } from "node:crypto";
import { generateX25519Identity, identityToRecipient } from "age-encryption";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { API_ERRORS } from "../../shared/api.js";
import {
  ACTOR_HOST,
  AUDIT_ACTIONS,
  JOB_ACTION,
  JOB_STATUS,
  SETTING_KEYS,
  TARGET_CONTAINER,
  TARGET_HOST,
  TARGET_INTEGRATION,
} from "../../shared/constants.js";
import {
  BACKUP_SETTINGS_DEFAULT,
  CONTAINER_BACKUP,
  backupJobSchema,
  backupSettingsSchema,
  type BackupAnswer,
  type BackupFolders,
  type BackupJobDetails,
  type BackupManifest,
  type BackupRequest,
  type BackupSettings,
  type BackupTarget,
} from "../../shared/container-backups.js";
import { manifestSealMatches } from "../../runner/backup-manifest-seal.js";
import type { Actor, AuditLog } from "../audit/audit-log.js";
import { decryptBackup, encryptBackup } from "../backups/backup-crypto.js";
import type { DatabaseHandle } from "../database/connection.js";
import { hosts, jobs } from "../database/schema.js";
import { DomainError } from "../domain-error.js";
import type { HostRow } from "../hosts/hosts-service.js";
import type { JobRow } from "../jobs/job-views.js";
import type { JobsService } from "../jobs/jobs-service.js";
import type { SettingsStore } from "../settings/settings-store.js";
import type { ContainerAccessService } from "./container-access-service.js";
import { RunnerRelay } from "./runner-relay.js";
import type { WaitingRunners } from "./waiting-runners.js";

const BACKUP_ACTIONS: ReadonlySet<string> = new Set([JOB_ACTION.backupContainer, JOB_ACTION.restoreContainer]);
const ageIdentity = z.string().startsWith(CONTAINER_BACKUP.identityPrefix);
// What a key holds since keys name their host: backup folders may sit on storage several hosts share.
const hostBoundKey = z.object({ host: z.string(), identity: ageIdentity });

function hostBoundKeyIn(opened: string) {
  try {
    return hostBoundKey.safeParse(JSON.parse(opened)).data ?? null;
  } catch {
    return null;
  }
}

// What a backup job was about, as it was asked for: a container, or a stack.
function backupTargetOf(job: JobRow) {
  if (job.backupJson === null) return null;
  return backupJobSchema.safeParse(JSON.parse(job.backupJson)).data?.target ?? null;
}

// The identity in an opened key, where this host may have it: a key from before keys named their host names none.
function identityFor(opened: string, hostId: string): string | null {
  const bound = hostBoundKeyIn(opened);
  if (bound !== null) return bound.host === hostId ? bound.identity : null;
  return ageIdentity.safeParse(opened).success ? opened : null;
}

/**
 * A container's backups, which live in a plain folder on its own host. The dashboard holds no list of them, only the
 * passphrase: it seals a new key for each, and opens one for the job that needs it, keeping nothing of what it opened.
 */
export class ContainerBackupService {
  private readonly relay: RunnerRelay<BackupRequest, BackupAnswer>;

  constructor(
    private readonly handle: DatabaseHandle,
    private readonly access: Pick<ContainerAccessService, "requireHostAdmin">,
    runners: Pick<WaitingRunners, "wake">,
    private readonly jobsService: Pick<JobsService, "request">,
    private readonly store: SettingsStore,
    private readonly auditLog: Pick<AuditLog, "recordUserAction" | "record">,
    private readonly passphrase: string,
  ) {
    this.relay = new RunnerRelay(runners);
  }

  settings(): BackupSettings {
    return this.store.read(SETTING_KEYS.containerBackup, backupSettingsSchema) ?? BACKUP_SETTINGS_DEFAULT;
  }

  saveSettings(actor: Actor, settings: BackupSettings) {
    this.store.write(SETTING_KEYS.containerBackup, settings);
    this.auditLog.recordUserAction(
      actor,
      AUDIT_ACTIONS.containerBackupSettingsChanged,
      { kind: TARGET_INTEGRATION, id: "container-backup" },
      { ...settings },
    );
  }

  /** Where one host's backups go: its own folders where it has them, otherwise the ones every host uses. */
  private foldersOf(hostId: string): BackupFolders {
    const { hosts, ...shared } = this.settings();
    return hosts[hostId] ?? shared;
  }

  ask(actor: Actor, hostId: string, kind: BackupRequest["kind"], target: BackupTarget) {
    this.access.requireHostAdmin(hostId, actor.userId);
    const { directory } = this.foldersOf(hostId);
    return this.relay.ask(hostId, { id: randomUUID(), kind, target, directory, hostId });
  }

  private async newKey(hostId: string): Promise<BackupJobDetails["key"]> {
    const identity = await generateX25519Identity();
    const sealed = await encryptBackup(Buffer.from(JSON.stringify({ host: hostId, identity })), this.passphrase);
    return { recipient: await identityToRecipient(identity), sealedKey: Buffer.from(sealed).toString("base64") };
  }

  private async request(
    actor: Actor,
    hostId: string,
    action: string,
    target: BackupTarget,
    {
      include = [],
      restoreId = null,
      withoutComposeFiles = false,
    }: { include?: readonly string[]; restoreId?: string | null; withoutComposeFiles?: boolean },
  ) {
    this.access.requireHostAdmin(hostId, actor.userId);
    const { directory, copyDirectory } = this.foldersOf(hostId);
    const backup: BackupJobDetails = {
      target,
      directory,
      copyDirectory,
      include: [...include],
      key: await this.newKey(hostId),
      restoreId,
      hostId,
      ...(withoutComposeFiles ? { withoutComposeFiles: true } : {}),
    };
    return this.jobsService.request(
      { kind: "user", actor },
      hostId,
      target.container ?? "",
      action as typeof JOB_ACTION.backupContainer,
      null,
      { backup, ...(target.stack === null ? {} : { stack: { project: target.stack, removeData: false } }) },
    );
  }

  backUp(actor: Actor, hostId: string, target: BackupTarget, include: readonly string[], withoutComposeFiles = false) {
    return this.request(actor, hostId, JOB_ACTION.backupContainer, target, { include, withoutComposeFiles });
  }

  restore(actor: Actor, hostId: string, target: BackupTarget, restoreId: string) {
    return this.request(actor, hostId, JOB_ACTION.restoreContainer, target, { restoreId });
  }

  /**
   * Only for a backup job this host is running now: the key made for that job, or, for a restore, the key of the very
   * backup it was asked to put back. The runner proves which backup that is with its manifest, sealed with the key
   * asked for: only that key's own backup can name itself so. What opens goes to that runner and is not kept.
   */
  async openKey(host: Pick<HostRow, "id">, jobId: string, sealedKey: string, manifest?: BackupManifest) {
    const refused = () => new DomainError(API_ERRORS.backupKeyRefused);
    const job = this.handle.database.select().from(jobs).where(eq(jobs.id, jobId)).get();
    const running =
      job !== undefined &&
      job.hostId === host.id &&
      job.status === JOB_STATUS.delivered &&
      BACKUP_ACTIONS.has(job.action);
    if (!running) throw refused();
    const details = job.backupJson === null ? null : backupJobSchema.parse(JSON.parse(job.backupJson));
    const isIssued = sealedKey === details?.key.sealedKey;
    // A backup only ever needs its own key; a restore also needs the one stored with the backup it puts back.
    if (!isIssued && job.action !== JOB_ACTION.restoreContainer) throw refused();
    const sealed = await decryptBackup(Buffer.from(sealedKey, "base64"), this.passphrase).catch(() => {
      throw refused();
    });
    const identity = identityFor(Buffer.from(sealed).toString("utf8"), host.id);
    if (identity === null) throw refused();
    if (isIssued) return { identity };
    // Any other key this host's backups hold, or one from before keys named their host, which could be any host's, is
    // not this restore's to open.
    const ofThisRestore =
      manifest !== undefined && manifest.id === details?.restoreId && manifestSealMatches(manifest, identity);
    if (!ofThisRestore) throw refused();
    return { identity };
  }

  /**
   * A backup or a restore as it ended, into the audit log as its host's word: what it did to a container's data, each
   * step after the time since it began, and how it went. Its key is no part of it.
   */
  recordEnd(job: JobRow) {
    if (!BACKUP_ACTIONS.has(job.action)) return;
    const host = this.handle.database.select({ label: hosts.label }).from(hosts).where(eq(hosts.id, job.hostId)).get();
    const restored = job.action === JOB_ACTION.restoreContainer;
    const aboutHost = job.containerName === "";
    this.auditLog.record({
      actorKind: ACTOR_HOST,
      actorId: job.hostId,
      actorLabel: host?.label ?? job.hostId,
      action: restored ? AUDIT_ACTIONS.containerRestoreFinished : AUDIT_ACTIONS.containerBackupFinished,
      targetKind: aboutHost ? TARGET_HOST : TARGET_CONTAINER,
      targetId: aboutHost ? job.hostId : `${job.hostId}/${job.containerName}`,
      details: {
        target: backupTargetOf(job),
        status: job.status,
        outcome: job.outcome,
        steps: job.output === null ? [] : job.output.split("\n"),
        // The safety copy Undo goes back to, by name.
        ...(restored ? { safetyCopy: job.recoveryBackupId } : {}),
      },
    });
  }

  take(host: Pick<HostRow, "id">) {
    return this.relay.take(host.id);
  }

  answer(host: Pick<HostRow, "id">, requestId: string, answer: BackupAnswer) {
    this.relay.answer(host.id, requestId, answer);
  }

  reset() {
    this.relay.reset();
  }

  resetHost(hostId: string) {
    this.relay.resetHost(hostId);
  }
}
