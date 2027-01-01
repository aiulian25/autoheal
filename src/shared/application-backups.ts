import { z } from "zod";

/** Conservative bound under the existing 128 MiB, privilege-restricted helper. */
export const APPLICATION_BACKUPS = {
  sourceBytes: 32 * 1024 * 1024,
  // Files and folders in one backup, counted across all its volumes together, each volume's own root included.
  entries: 100_000,
  payloadBytes: 34 * 1024 * 1024,
  storedBytes: 512 * 1024 * 1024,
  mounts: 16,
  writers: 64,
  plans: 32,
  // The newest runs the dashboard lists, across every host; one still open is listed however old.
  runsListed: 100,
  // As many of the newest backups as the page is given, beside every one kept for recovery.
  artifactsListed: 256,
  retained: 8,
  scheduleMinimumHours: 1,
  scheduleMaximumHours: 24 * 365,
  nameCharacters: 100,
  containerNameCharacters: 256,
  taskMilliseconds: 15 * 60 * 1000,
  transferMilliseconds: 120000,
  // A writer review stays good for this long: a restore must follow it at once.
  reviewMilliseconds: 60_000,
  format: "autoheal-application-rsync-v1",
  // A restored database is checked as a copy of this name in the helper's own work folder.
  integrityCopyName: "sqlite-check",
} as const;
// An artifact in transit is one tar entry of this name holding an age file, checked once this much of it has arrived.
export const APPLICATION_ARTIFACT = {
  entryName: "payload.age",
  ageHeader: "age-encryption.org/v1\n",
  minimumPayloadBytes: 32,
} as const;
// Application backups run in a helper of Autoheal's own image: a runner's own, or on an SSH host the image the control
// plane runs, found there by its reference once it is loaded or pulled.
export const APPLICATION_HELPER_ERRORS = {
  imageMissing: (reference: string, reason: string) =>
    `Autoheal's image, ${reference}, is not on this host and could not be pulled there (${reason}); data copies and backups run in it. Let the host reach the registry, or load it there once (docker save ${reference} | ssh <user>@<host> docker load), then ask again. Nothing was stopped.`,
  notKeptAfterPull: "Docker did not keep it after the pull",
  selfMissing: "Runner helper image is unavailable.",
} as const;
export const APPLICATION_ARTIFACT_ERRORS = {
  overQuota: "Application artifact exceeds quota.",
  notSinglePayload: "Application artifact is not a single encrypted payload.",
  extraEntries: "Application artifact contains additional entries.",
  incomplete: "Application artifact is incomplete.",
  notAStream: "Application upload requires an archive stream.",
  uploadTimedOut: "Application backup upload timed out.",
  downloadTimedOut: "Application backup download timed out.",
} as const;
export const APPLICATION_BACKUP_RUN_STATUS = {
  queued: "queued",
  running: "running",
  succeeded: "succeeded",
  failed: "failed",
  recoveryRequired: "recovery-required",
} as const;
export type ApplicationBackupRunStatus =
  (typeof APPLICATION_BACKUP_RUN_STATUS)[keyof typeof APPLICATION_BACKUP_RUN_STATUS];
// A run its host may still be acting on.
export const OPEN_APPLICATION_BACKUP_RUN_STATUSES = [
  APPLICATION_BACKUP_RUN_STATUS.queued,
  APPLICATION_BACKUP_RUN_STATUS.running,
  APPLICATION_BACKUP_RUN_STATUS.recoveryRequired,
] as const;
export const APPLICATION_BACKUP_OPERATION = {
  capture: "capture",
  drill: "drill",
  bootDrill: "boot-drill",
  restore: "restore",
  preview: "preview",
} as const;
export type ApplicationBackupOperation =
  (typeof APPLICATION_BACKUP_OPERATION)[keyof typeof APPLICATION_BACKUP_OPERATION];
// The ones a person or the schedule asks for by name; a preview and a restore come by their own routes.
export type RequestedApplicationBackupOperation =
  | typeof APPLICATION_BACKUP_OPERATION.capture
  | typeof APPLICATION_BACKUP_OPERATION.drill
  | typeof APPLICATION_BACKUP_OPERATION.bootDrill;
// The ones that open a backup already made.
export const ARTIFACT_OPENING_OPERATIONS: readonly ApplicationBackupOperation[] = [
  APPLICATION_BACKUP_OPERATION.drill,
  APPLICATION_BACKUP_OPERATION.bootDrill,
  APPLICATION_BACKUP_OPERATION.restore,
];
export const APPLICATION_BACKUP_ARTIFACT_STATUS = { pending: "pending", ready: "ready", failed: "failed" } as const;
export type ApplicationBackupArtifactStatus =
  (typeof APPLICATION_BACKUP_ARTIFACT_STATUS)[keyof typeof APPLICATION_BACKUP_ARTIFACT_STATUS];
// The volumes a backup's copy passes through on its way out and back in: only ever the runner's own.
export const APPLICATION_BACKUP_VOLUME_LABEL = {
  artifact: "autoheal.application-backup.artifact",
  download: "autoheal.application-backup.download",
} as const;
// Starting a backed-up application on its restored copy, only for a plan that asks: fresh volumes, its own image, no
// network, nothing of the live container's settings but its user.
export const APPLICATION_BOOT_DRILL = {
  label: "autoheal.application-backup.boot-drill",
  volumeLabel: "autoheal.application-backup.drill",
  containerPrefix: "autoheal-helper-boot-drill-",
  readyMinimumSeconds: 5,
  readyMaximumSeconds: 300,
  environment: 32,
  memoryBytes: 1024 * 1024 * 1024,
  nanoCpus: 1_000_000_000,
  pidsLimit: 256,
  // What a program commonly needs to set up its own files as it starts; never more.
  capabilities: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "SETGID", "SETUID"],
  timeoutMilliseconds: 5 * 60 * 1000,
  pollMilliseconds: 2000,
  logLines: 40,
  logCharacters: 2000,
  problemCharacters: 500,
  leftListed: 64,
} as const;
export const APPLICATION_BOOT_READINESS = { healthy: "healthy", stayedRunning: "stayed-running" } as const;
export const APPLICATION_BOOT_TEXT = {
  passed: "The application started from its restored copy, isolated. Live data and containers were not touched.",
  notProven:
    "The application stayed up on its restored copy, but it has no health check, so that does not show it works, and Application boot verified was not set. Live data and containers were not touched.",
  failed: (problem: string) =>
    `The application did not start from its restored copy: ${problem}. The backup itself is unchanged. Live data and containers were not touched.`,
  imageGone: "the image it was backed up with is no longer on this host",
  noImage: "this backup did not record its image",
  gone: "the container disappeared",
  stopped: (exitCode: number | undefined) => `it stopped (exit ${exitCode ?? "unknown"})`,
  restarting: "it keeps restarting",
  unhealthy: "it reports unhealthy",
  slow: "it was not ready in time",
  // A path of the application whose data the backup holds no copy of, as one of an older layout may not.
  unmapped: (path: string) =>
    `the backup holds no copy of what the application mounts at ${path}, so it was not started`,
  sqliteUnmapped: (path: string) => `the application mounts nothing at ${path}, where its SQLite file is said to be`,
} as const;
const identifier = z.string().uuid();
const name = z
  .string()
  .min(1)
  .max(APPLICATION_BACKUPS.containerNameCharacters)
  .regex(/^[^\0\r\n/]+$/u);
const relativePath = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) =>
      !value.startsWith("/") &&
      !value.includes("\\") &&
      !value.includes("\0") &&
      value.split("/").every((part) => part !== "" && part !== "." && part !== ".."),
  );
const bootDrillRecipeSchema = z
  .object({
    readySeconds: z
      .number()
      .int()
      .min(APPLICATION_BOOT_DRILL.readyMinimumSeconds)
      .max(APPLICATION_BOOT_DRILL.readyMaximumSeconds),
    // Test values only: the live container's own are never used, and these are kept unsealed.
    environment: z
      .array(z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u), value: z.string().max(1024) }).strict())
      .max(APPLICATION_BOOT_DRILL.environment),
  })
  .strict();
export type BootDrillRecipe = z.infer<typeof bootDrillRecipeSchema>;
export const applicationPlanDefinitionSchema = z
  .object({
    version: z.literal(1),
    name: z.string().trim().min(1).max(APPLICATION_BACKUPS.nameCharacters),
    containerName: name,
    consistency: z.literal("coordinated-clean-stop"),
    exclusiveDockerWriters: z.literal(true),
    // Only a fixed, read-only SQLite integrity_check is permitted. No commands or SQL are accepted.
    sqlite: z.object({ mountTarget: z.string().startsWith("/").max(512), path: relativePath }).nullable(),
    intervalHours: z
      .number()
      .int()
      .min(APPLICATION_BACKUPS.scheduleMinimumHours)
      .max(APPLICATION_BACKUPS.scheduleMaximumHours)
      .nullable(),
    retain: z.number().int().min(1).max(APPLICATION_BACKUPS.retained),
    // Absent or null: this plan's application is never started.
    bootDrill: bootDrillRecipeSchema.nullable().optional(),
  })
  .strict();
export type ApplicationPlanDefinition = z.infer<typeof applicationPlanDefinitionSchema>;

/**
 * What the runner hands an application-copy helper on its stdin for a restore or a drill: the identity that opens the
 * artifact, where its SQLite file is, and which copy holds it. One contract for both ends, with a limit that holds
 * every request an accepted plan can make: its paths at their longest, each character escaped at its widest (six
 * bytes, as a control character is), a full identity and the last copy's index.
 */
export const APPLICATION_COPY_REQUEST = {
  bytes: 8 * 1024,
  identityCharacters: { least: 40, most: 128 },
} as const;
export const APPLICATION_COPY_REQUEST_TEXT = {
  notValid: "The restore's request to its helper is not one the helper takes: nothing was stopped.",
  tooLarge: (bytes: number) =>
    `The restore's request to its helper would be ${bytes} bytes, past the ${APPLICATION_COPY_REQUEST.bytes} it takes: nothing was stopped.`,
} as const;
export const applicationCopyRequestSchema = z
  .object({
    identity: z
      .string()
      .min(APPLICATION_COPY_REQUEST.identityCharacters.least)
      .max(APPLICATION_COPY_REQUEST.identityCharacters.most),
    sqlite: applicationPlanDefinitionSchema.shape.sqlite,
    index: z
      .number()
      .int()
      .min(-1)
      .max(APPLICATION_BACKUPS.mounts - 1),
  })
  .strict();
export type ApplicationCopyRequest = z.infer<typeof applicationCopyRequestSchema>;
/** The request as it is sent, or why it cannot be: never one the helper would turn away after writers stopped. */
export function applicationCopyRequestText(request: ApplicationCopyRequest): { text: string } | { refused: string } {
  const parsed = applicationCopyRequestSchema.safeParse(request);
  if (!parsed.success) return { refused: APPLICATION_COPY_REQUEST_TEXT.notValid };
  const text = JSON.stringify(parsed.data);
  const bytes = Buffer.byteLength(text);
  return bytes <= APPLICATION_COPY_REQUEST.bytes
    ? { text }
    : { refused: APPLICATION_COPY_REQUEST_TEXT.tooLarge(bytes) };
}
export interface ApplicationBackupPlan {
  id: string;
  hostId: string;
  revision: number;
  definition: ApplicationPlanDefinition;
  enabled: boolean;
  nextDueAt: number | null;
}
export const applicationBackupTaskSchema = z
  .object({
    id: identifier,
    attempt: z.number().int().nonnegative().default(0),
    planId: identifier,
    hostId: identifier,
    operation: z.enum(APPLICATION_BACKUP_OPERATION),
    artifactId: identifier,
    definition: applicationPlanDefinitionSchema,
    // The image the backup was made with, for a boot drill.
    imageId: z.string().min(1).max(256).optional(),
    recipient: z.string().min(40).max(128),
    identity: z.string().min(40).max(128).optional(),
    expectedFingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    safetyArtifactId: identifier.optional(),
    safetyRecipient: z.string().min(40).max(128).optional(),
    automatic: z.boolean().optional(),
    resume: z.boolean().optional(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type ApplicationBackupTask = z.input<typeof applicationBackupTaskSchema>;
export const applicationBootEvidenceSchema = z
  .object({
    imageId: z.string().max(256).nullable(),
    readySeconds: z.number().int().min(0),
    readiness: z.enum([APPLICATION_BOOT_READINESS.healthy, APPLICATION_BOOT_READINESS.stayedRunning]).nullable(),
    problem: z.string().max(APPLICATION_BOOT_DRILL.problemCharacters).nullable(),
    // Its last lines, masked; only when it failed.
    logs: z.string().max(APPLICATION_BOOT_DRILL.logCharacters).nullable(),
    // What could not be removed afterwards, for a person to remove: empty when all of it went.
    left: z.array(z.string().max(256)).max(APPLICATION_BOOT_DRILL.leftListed),
  })
  .strict();
export type ApplicationBootEvidence = z.infer<typeof applicationBootEvidenceSchema>;
const sha256Text = z.string().regex(/^[a-f0-9]{64}$/u);
// What a restore's runner says of the safety copy it took first: what it copied and from which writers. Without it
// the dashboard holds a file it cannot review a restore of.
export const applicationSafetyReceiptSchema = z
  .object({
    fingerprint: sha256Text,
    payloadBytes: z.number().int().min(0).max(APPLICATION_BACKUPS.payloadBytes),
    payloadSha256: sha256Text,
    imageId: z.string().min(1).max(256).optional(),
  })
  .strict();
export type ApplicationSafetyReceipt = z.infer<typeof applicationSafetyReceiptSchema>;
export const applicationBackupResultSchema = z
  .object({
    id: identifier,
    attempt: z.number().int().nonnegative().default(0),
    artifactId: identifier,
    ok: z.boolean(),
    message: z.string().max(2000),
    fingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    payloadBytes: z.number().int().min(0).max(APPLICATION_BACKUPS.payloadBytes).optional(),
    payloadSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    writers: z.array(name).max(APPLICATION_BACKUPS.writers),
    stopped: z.array(name).max(APPLICATION_BACKUPS.writers),
    recoveryRequired: z.boolean().optional(),
    restored: z.boolean().optional(),
    integrity: z.enum(["metadata-verified", "sqlite-integrity-ok"]).optional(),
    imageId: z.string().min(1).max(256).optional(),
    boot: applicationBootEvidenceSchema.optional(),
    safety: applicationSafetyReceiptSchema.optional(),
  })
  .strict();
export type ApplicationBackupResult = z.input<typeof applicationBackupResultSchema>;
// A run that ended either way; the others may still act on the host.
export const FINISHED_APPLICATION_BACKUP_RUN_STATUSES = [
  APPLICATION_BACKUP_RUN_STATUS.succeeded,
  APPLICATION_BACKUP_RUN_STATUS.failed,
] as const;
// Clean-up marks an artifact this way once its files and key are gone.
export const SPENT_APPLICATION_BACKUP_ARTIFACT_STATUS = APPLICATION_BACKUP_ARTIFACT_STATUS.failed;
// Why the dashboard ended a run itself, where no report from its runner says why.
export const APPLICATION_BACKUP_FAILURE = {
  requesterLostAccess: "requester_lost_access",
  planChanged: "plan_changed",
  expired: "expired",
  notPrepared: "not_prepared",
  databaseRestored: "database_restored",
  interrupted: "interrupted",
  reviewUnanswered: "review_unanswered",
} as const;
export type ApplicationBackupFailure = (typeof APPLICATION_BACKUP_FAILURE)[keyof typeof APPLICATION_BACKUP_FAILURE];
export interface ApplicationBackupRun {
  id: string;
  planId: string;
  hostId: string;
  operation: ApplicationBackupOperation;
  status: ApplicationBackupRunStatus;
  artifactId: string;
  createdAt: number;
  finishedAt: number | null;
  result: ApplicationBackupResult | null;
  failure: ApplicationBackupFailure | null;
}
export interface ApplicationBackupArtifact {
  id: string;
  planId: string;
  hostId: string;
  status: ApplicationBackupArtifactStatus;
  createdAt: number;
  payloadBytes: number | null;
  verifiedAt: number | null;
  lastDrillAt: number | null;
  // Separate from the integrity drill's: this one started the application itself.
  bootVerifiedAt: number | null;
  imageId: string | null;
  retained: boolean;
  // A retained copy a person may let go of: the run it was kept for is over, and no other still needs it.
  releasable: boolean;
  // Whether what it was copied from is on record, which a live restore is reviewed against.
  restorable: boolean;
}
export interface ApplicationBackupsView {
  plans: ApplicationBackupPlan[];
  runs: ApplicationBackupRun[];
  artifacts: ApplicationBackupArtifact[];
  available: boolean;
  sourceBytes: number;
  payloadBytes: number;
}
