import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { API_ERRORS, type ApprovalView } from "../../shared/api.js";
import {
  ACTION_RESTART,
  APPROVAL_DISMISS,
  APPROVAL_EXPIRY_MILLISECONDS,
  AUDIT_ACTIONS,
  HOST_STATUS_ACTIVE,
  INCIDENT_STATUS,
  TARGET_INCIDENT,
  TRACE,
  VERDICT_ESCALATED,
  WORK_ITEM_STATUS,
  type ApprovalChoice,
} from "../../shared/constants.js";
import type { Outcome, WorkItem } from "../../shared/protocol.js";
import type { Actor, AuditLog } from "../audit/audit-log.js";
import type { DatabaseHandle } from "../database/connection.js";
import { approvals, hosts, incidents, users, workItems } from "../database/schema.js";
import { DomainError } from "../domain-error.js";
import type { HostRow } from "../hosts/hosts-service.js";
import type { IncidentsService } from "../incidents/incidents-service.js";

export interface ApprovalRequest {
  choice: ApprovalChoice;
  target?: string | undefined;
  note?: string | undefined;
}

const OPEN_WORK = [WORK_ITEM_STATUS.pending, WORK_ITEM_STATUS.delivered];

/**
 * A person settles an escalation with a choice from the same menu the model has. Approved
 * actions become work for the host, which re-checks them and runs them once, or not at all
 * if they expire first.
 */
export class ApprovalsService {
  constructor(
    private readonly databaseHandle: DatabaseHandle,
    private readonly incidents: IncidentsService,
    private readonly auditLog: AuditLog,
    private readonly clock: () => number = Date.now,
  ) {}

  decide(actor: Actor, incidentId: string, request: ApprovalRequest): ApprovalView {
    const incident = this.incidents.find(incidentId);
    this.requireActiveHost(incident.hostId);
    const target = this.targetFor(incidentId, incident.containerName, request);
    const now = this.clock();
    const approval = this.databaseHandle.database.transaction((transaction) => {
      const current = transaction
        .select({ status: incidents.status })
        .from(incidents)
        .where(eq(incidents.id, incidentId))
        .get();
      if (current?.status !== INCIDENT_STATUS.awaitingApproval) {
        throw new DomainError(API_ERRORS.notAwaitingApproval);
      }
      const inserted = transaction
        .insert(approvals)
        .values({
          id: randomUUID(),
          incidentId,
          decidedBy: actor.userId,
          choice: request.choice,
          target,
          note: request.note ?? null,
          decidedAt: now,
        })
        .returning()
        .get();
      if (request.choice !== APPROVAL_DISMISS) {
        transaction
          .insert(workItems)
          .values({
            id: randomUUID(),
            hostId: incident.hostId,
            incidentId,
            approvalId: inserted.id,
            action: request.choice,
            target: target!,
            status: WORK_ITEM_STATUS.pending,
            createdAt: now,
            expiresAt: now + APPROVAL_EXPIRY_MILLISECONDS,
          })
          .run();
      }
      const status = request.choice === APPROVAL_DISMISS ? INCIDENT_STATUS.dismissed : INCIDENT_STATUS.approved;
      transaction.update(incidents).set({ status, updatedAt: now }).where(eq(incidents.id, incidentId)).run();
      return inserted;
    });
    this.incidents.addEvent(incidentId, TRACE.approvalDecided, { choice: request.choice, target, by: actor.username });
    this.auditLog.recordUserAction(
      actor,
      AUDIT_ACTIONS.approvalDecided,
      { kind: TARGET_INCIDENT, id: incidentId },
      {
        choice: request.choice,
        target,
      },
    );
    return {
      id: approval.id,
      choice: approval.choice,
      target: approval.target,
      note: approval.note,
      decidedBy: actor.username,
      decidedAt: approval.decidedAt,
    };
  }

  /** Approved actions for this host, each delivered once; stale ones expire instead. */
  takeWork(host: HostRow): WorkItem[] {
    this.expireStaleWork();
    const now = this.clock();
    const database = this.databaseHandle.database;
    const pending = database
      .select({ item: workItems, containerName: incidents.containerName, approvedBy: users.username })
      .from(workItems)
      .innerJoin(incidents, eq(incidents.id, workItems.incidentId))
      .innerJoin(approvals, eq(approvals.id, workItems.approvalId))
      .innerJoin(users, eq(users.id, approvals.decidedBy))
      .where(and(eq(workItems.hostId, host.id), eq(workItems.status, WORK_ITEM_STATUS.pending)))
      .all();
    for (const { item } of pending) {
      database
        .update(workItems)
        .set({ status: WORK_ITEM_STATUS.delivered, deliveredAt: now })
        .where(eq(workItems.id, item.id))
        .run();
      this.incidents.addEvent(item.incidentId, TRACE.workDelivered, { workItemId: item.id });
    }
    return pending.map(({ item, containerName, approvedBy }) => ({
      id: item.id,
      incidentId: item.incidentId,
      containerName,
      action: item.action,
      target: item.target,
      approvedBy,
      expiresAt: item.expiresAt,
    }));
  }

  /**
   * Asked by the host just before it acts: whether this approved action is still to be carried out. A yes is kept, in
   * the same transaction, as the action having started: from then on it cannot expire or be decided again until its
   * result is in, so a person never dismisses something that is running. No, for one that expired, was cancelled or
   * is not this host's: its host then does nothing. Asked again of one already started, the answer is the same yes.
   */
  startWork(host: HostRow, workItemId: string): boolean {
    return this.databaseHandle.atomically(() => {
      this.expireStaleWork();
      const database = this.databaseHandle.database;
      const item = database.select().from(workItems).where(eq(workItems.id, workItemId)).get();
      if (item === undefined || item.hostId !== host.id) return false;
      if (item.status !== WORK_ITEM_STATUS.delivered) return false;
      if (item.startedAt !== null) return true;
      database.update(workItems).set({ startedAt: this.clock() }).where(eq(workItems.id, workItemId)).run();
      this.incidents.addEvent(item.incidentId, TRACE.workStarted, { workItemId });
      return true;
    });
  }

  /**
   * What the host did with an approved action. A result for one that expired first is kept with that action and in
   * the trace, and decides the incident only while nothing came after: the approval it carried out is still the
   * latest decision, and the incident still waits for a person as the expiry left it. A dismissal, a newer approval or
   * a settlement since stands. Read and written in one transaction, so a decision made meanwhile is seen or comes after.
   */
  completeWork(host: HostRow, workItemId: string, result: Outcome) {
    this.databaseHandle.atomically(() => {
      const database = this.databaseHandle.database;
      const item = database.select().from(workItems).where(eq(workItems.id, workItemId)).get();
      const awaitingLateResult = item?.deliveredAt != null && item.status === WORK_ITEM_STATUS.expired;
      if (
        item === undefined ||
        item.hostId !== host.id ||
        (item.status !== WORK_ITEM_STATUS.delivered && !awaitingLateResult)
      ) {
        throw new DomainError(API_ERRORS.workItemNotFound);
      }
      database
        .update(workItems)
        .set({ status: WORK_ITEM_STATUS.done, completedAt: this.clock(), resultJson: JSON.stringify(result) })
        .where(eq(workItems.id, workItemId))
        .run();
      this.incidents.addEvent(item.incidentId, TRACE.workCompleted, { workItemId, ...result });
      if (awaitingLateResult && !this.stillTheDecision(item.incidentId, item.approvalId)) {
        // Only a host that never asked before acting gets here having acted: said plainly, as what a person decided
        // since stands and would otherwise read as if nothing had been done.
        if (result.executed) this.incidents.addEvent(item.incidentId, TRACE.workRanUnconfirmed, { workItemId });
        return;
      }
      this.incidents.update(item.incidentId, {
        status: result.verdict === VERDICT_ESCALATED ? INCIDENT_STATUS.awaitingApproval : INCIDENT_STATUS.resolved,
        verdict: result.verdict,
        outcome: result.outcome,
      });
    });
  }

  // Whether this approval is still the incident's latest decision, and the incident still waits for a person.
  private stillTheDecision(incidentId: string, approvalId: string): boolean {
    const database = this.databaseHandle.database;
    const latest = database
      .select({ id: approvals.id })
      .from(approvals)
      .where(eq(approvals.incidentId, incidentId))
      .orderBy(desc(approvals.decidedAt), desc(sql`rowid`))
      .get();
    const incident = database
      .select({ status: incidents.status })
      .from(incidents)
      .where(eq(incidents.id, incidentId))
      .get();
    return latest?.id === approvalId && incident?.status === INCIDENT_STATUS.awaitingApproval;
  }

  // Work for a revoked host would never be collected; a person would approve into the void.
  private requireActiveHost(hostId: string) {
    const host = this.databaseHandle.database
      .select({ status: hosts.status })
      .from(hosts)
      .where(eq(hosts.id, hostId))
      .get();
    if (host?.status !== HOST_STATUS_ACTIVE) {
      throw new DomainError(API_ERRORS.hostRevoked);
    }
  }

  private targetFor(incidentId: string, containerName: string, request: ApprovalRequest): string | null {
    if (request.choice === APPROVAL_DISMISS) {
      return null;
    }
    if (request.choice === ACTION_RESTART) {
      return containerName;
    }
    const report = this.incidents.reportOf(incidentId);
    const target = request.target ?? "";
    const isKnown = report?.knownContainers.includes(target) ?? false;
    const isProtected = report?.protectedContainers.includes(target) ?? true;
    if (!isKnown || isProtected) {
      throw new DomainError(API_ERRORS.invalidTarget);
    }
    return target;
  }

  /**
   * A revoked host's approved work it never began ends with it, each incident back with a person: should the host be let
   * back, none of it is handed over then.
   */
  endForRevokedHost(hostId: string) {
    const ended = this.databaseHandle.database
      .update(workItems)
      .set({ status: WORK_ITEM_STATUS.expired })
      .where(and(eq(workItems.hostId, hostId), inArray(workItems.status, OPEN_WORK), isNull(workItems.startedAt)))
      .returning()
      .all();
    for (const item of ended) {
      this.incidents.addEvent(item.incidentId, TRACE.hostRevoked, { workItemId: item.id });
      this.incidents.update(item.incidentId, { status: INCIDENT_STATUS.awaitingApproval });
    }
  }

  /** Expired approvals hand the incident back to a person: the moment they approved has passed. */
  private expireStaleWork() {
    const now = this.clock();
    const database = this.databaseHandle.database;
    const stale = database
      .select()
      .from(workItems)
      // One its host was told to go ahead with is being carried out: its result ends it, not the clock.
      .where(and(inArray(workItems.status, OPEN_WORK), lte(workItems.expiresAt, now), isNull(workItems.startedAt)))
      .all();
    for (const item of stale) {
      database.update(workItems).set({ status: WORK_ITEM_STATUS.expired }).where(eq(workItems.id, item.id)).run();
      this.incidents.addEvent(item.incidentId, TRACE.workExpired, { workItemId: item.id });
      this.incidents.update(item.incidentId, { status: INCIDENT_STATUS.awaitingApproval });
    }
  }
}
