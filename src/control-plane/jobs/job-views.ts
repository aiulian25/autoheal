import { desc, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import type { JobView } from "../../shared/api.js";
import { AGENT_NAMES, FORMER_USER_LABEL, HOST_PACKAGE_LIMIT, JOB_ACTION } from "../../shared/constants.js";
import { packageNameSchema } from "../../shared/protocol.js";
import type { DatabaseHandle } from "../database/connection.js";
import { hosts, jobs, users } from "../database/schema.js";

export type JobRow = typeof jobs.$inferSelect;

const storedPackages = z.array(packageNameSchema).max(HOST_PACKAGE_LIMIT);
const storedStack = z.object({ project: z.string() });

// A stored text as JSON, or nothing where it does not read: one damaged job does not keep the rest from being shown.
const readOrNothing = (json: string): unknown => {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
};

/** The packages a job names, to show and to note; none for a job that names none, or whose list does not read. */
export const packagesOf = (json: string | null): string[] =>
  json === null ? [] : (storedPackages.safeParse(readOrNothing(json)).data ?? []);

/**
 * The packages a job asks for, exactly as stored with it: what its runner is sent. Throws where the list does not
 * read, so a damaged job fails alone rather than go out asking for other packages, or for none.
 */
export const requestedPackagesOf = (json: string | null): string[] =>
  json === null ? [] : storedPackages.parse(JSON.parse(json));

/** A job's place in time where it is shown by when it ended: that, or when it was asked while it has not. */
export const JOB_ENDED_OR_ASKED = sql<number>`coalesce(${jobs.completedAt}, ${jobs.createdAt})`;

/**
 * Jobs as the dashboard shows them, newest first; shared by the jobs and the tasks they belong to. Newest by when
 * each was asked, unless `newestBy` names another time: the limit then keeps the newest by that time.
 */
export function jobViews(
  databaseHandle: DatabaseHandle,
  condition: SQL | undefined,
  limit: number,
  newestBy: SQL = sql`${jobs.createdAt}`,
): JobView[] {
  return databaseHandle.database
    .select({ job: jobs, hostLabel: hosts.label, username: users.username })
    .from(jobs)
    .innerJoin(hosts, eq(hosts.id, jobs.hostId))
    .leftJoin(users, eq(users.id, jobs.requestedByUserId))
    .where(condition)
    .orderBy(desc(newestBy), desc(jobs.createdAt))
    .limit(limit)
    .all()
    .map(({ job, hostLabel, username }) => ({
      id: job.id,
      hostId: job.hostId,
      hostLabel,
      containerName: job.containerName,
      action: job.action,
      status: job.status,
      requestedBy: job.requestedByAgent === null ? (username ?? FORMER_USER_LABEL) : AGENT_NAMES[job.requestedByAgent],
      taskId: job.taskId,
      createdAt: job.createdAt,
      deliveredAt: job.deliveredAt,
      completedAt: job.completedAt,
      outcome: job.outcome,
      output: job.output,
      checkCause: job.packageCheckCause,
      packages: packagesOf(job.packagesJson),
      recoveryBackupId: job.recoveryBackupId,
      tagChange:
        job.action === JOB_ACTION.changeTag && job.targetTag !== null
          ? { tag: job.targetTag, ending: job.tagEnding }
          : null,
      // Kept in memory while it runs: the jobs service adds it.
      progress: null,
      stack:
        job.stackJson === null ? null : (storedStack.safeParse(readOrNothing(job.stackJson)).data?.project ?? null),
    }));
}
