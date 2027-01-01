import { setTimeout as pause } from "node:timers/promises";
import {
  ACTOR_SYSTEM,
  AUDIT_ACTIONS,
  JOB_CANCELLED_BY_SELF_UPDATE_ROLLBACK,
  SELF_UPDATE,
  SELF_UPDATE_RECORD,
  SYSTEM_ACTOR_LABEL,
  TARGET_AUTOHEAL,
} from "../../shared/constants.js";
import { describeError } from "../../shared/errors.js";
import { log } from "../../shared/log.js";
import { and, eq, gte } from "drizzle-orm";
import type { AuditLog } from "../audit/audit-log.js";
import { settleDispatchedWork } from "../backups/settle-dispatched-work.js";
import type { DatabaseHandle } from "../database/connection.js";
import { auditEvents } from "../database/schema.js";
import {
  outcomeIn,
  type SelfUpdateOutcomeFile,
  type SelfUpdateRecord,
  type StoredOutcome,
} from "./self-update-outcome.js";

/** What the settlement closed; null where this database was not put back by an update, or was settled already. */
export type SelfUpdateSettlement =
  | { cancelledIncidents: number }
  // The record could not be read, however often it was read again: nothing may be handed out on a guess.
  | { heldFor: string }
  | null;

export interface SettlementReads {
  reads: number;
  pauseMilliseconds: number;
}
const SETTLEMENT_READS: SettlementReads = {
  reads: SELF_UPDATE.settlementReads,
  pauseMilliseconds: SELF_UPDATE.settlementReadPauseMilliseconds,
};

// The record, read again a few times while it cannot be: a read that fails once says nothing of what the file holds.
async function readSteadily(outcomes: SelfUpdateOutcomeFile, reads: SettlementReads): Promise<SelfUpdateRecord> {
  let record = outcomes.read();
  for (let again = 1; again < reads.reads && record.state === SELF_UPDATE_RECORD.unreadable; again += 1) {
    await pause(reads.pauseMilliseconds);
    record = outcomes.read();
  }
  return record;
}

/**
 * Whether this update was settled already, by its receipt in the audit log: written in the same transaction as the
 * closing, so one is never there without the other, and kept in the database the closing changed. An update is known
 * by its attempt id; one from before ids were kept, by its target and start, as before.
 */
function settledBefore(databaseHandle: DatabaseHandle, stored: StoredOutcome): boolean {
  const attempt = stored.attempt;
  const since = attempt === null ? gte(auditEvents.occurredAt, stored.startedAt) : undefined;
  return databaseHandle.database
    .select({ detailsJson: auditEvents.detailsJson })
    .from(auditEvents)
    .where(and(eq(auditEvents.action, AUDIT_ACTIONS.selfUpdateRollbackSettled), since))
    .all()
    .some(({ detailsJson }) => {
      const details = JSON.parse(detailsJson) as { to?: unknown; attempt?: unknown };
      return attempt === null ? details.to === stored.to && details.attempt === undefined : details.attempt === attempt;
    });
}

// The mark on the record, written where it can be: the receipt in the database is what keeps it from being settled
// twice, so a write that fails, or whose answer is lost, changes nothing but the next start's look at the log.
function markSettled(outcomes: SelfUpdateOutcomeFile, stored: StoredOutcome) {
  const { audited, settled: _settled, recovery, dataRestored, ...outcome } = stored;
  try {
    outcomes.write({ ...outcome, recovery, dataRestored }, { audited, settled: true });
  } catch (error) {
    log(describeError(error));
  }
}

/** Whether a record, as it reads now, has a database put back that is not settled yet. */
export function needsSettling(databaseHandle: DatabaseHandle, record: SelfUpdateRecord): boolean {
  const stored = outcomeIn(record);
  return stored !== null && stored.dataRestored && !stored.settled && !settledBefore(databaseHandle, stored);
}

/**
 * An update of Autoheal that could not hold puts the database back to before it began. The version that ran in the
 * meantime had runners, the API and its workers going: it may have dispatched actions the hosts carried out, and
 * taken their answers, and all of that went back with the file. Nothing here can tell which, so every action still
 * open is closed rather than handed out again, and the audit log says so.
 *
 * Runs once, before anything can deliver work, and only for a record that says the file was put back. A record that
 * cannot be read is read again; one that still cannot be is not taken for no record at all: nothing is handed out.
 */
export async function settleSelfUpdateRollback(
  databaseHandle: DatabaseHandle,
  outcomes: SelfUpdateOutcomeFile,
  auditLog: AuditLog,
  now: number,
  reads: SettlementReads = SETTLEMENT_READS,
): Promise<SelfUpdateSettlement> {
  const record = await readSteadily(outcomes, reads);
  if (record.state === SELF_UPDATE_RECORD.unreadable) {
    return { heldFor: record.reason };
  }
  const stored = outcomeIn(record);
  if (stored === null || !stored.dataRestored || stored.settled) {
    return null;
  }
  // The closing and its receipt together, or neither.
  const cancelledIncidents = databaseHandle.database.transaction(() => {
    if (settledBefore(databaseHandle, stored)) return null;
    const cancelled = settleDispatchedWork(databaseHandle, now, JOB_CANCELLED_BY_SELF_UPDATE_ROLLBACK);
    auditLog.record({
      actorKind: ACTOR_SYSTEM,
      actorLabel: SYSTEM_ACTOR_LABEL,
      action: AUDIT_ACTIONS.selfUpdateRollbackSettled,
      targetKind: TARGET_AUTOHEAL,
      details: {
        status: stored.status,
        from: stored.from,
        to: stored.to,
        cancelledIncidents: cancelled,
        ...(stored.attempt === null ? {} : { attempt: stored.attempt }),
      },
    });
    return cancelled;
  });
  // Only once: a later start finds the work already settled, whatever else it does with the record.
  markSettled(outcomes, stored);
  return cancelledIncidents === null ? null : { cancelledIncidents };
}

/**
 * Whether work may be handed to hosts. Held while the record of the last update cannot be read: it may say the
 * database went back with work the hosts already did. Let go only once it reads again and leaves nothing to settle; if
 * it then says there is, that waits for a start of its own, which settles before anything is handed out, so nothing
 * asked for meanwhile is closed with it.
 */
export class DispatchHold {
  private reason: string | null = null;

  get held(): boolean {
    return this.reason !== null;
  }

  hold(reason: string) {
    this.reason = reason;
  }

  /** Looked at again: true once it is let go. */
  recheck(databaseHandle: DatabaseHandle, outcomes: SelfUpdateOutcomeFile): { released: boolean; restart: boolean } {
    if (this.reason === null) return { released: true, restart: false };
    const record = outcomes.read();
    if (record.state === SELF_UPDATE_RECORD.unreadable) return { released: false, restart: false };
    if (needsSettling(databaseHandle, record)) return { released: false, restart: true };
    this.reason = null;
    return { released: true, restart: false };
  }
}
