import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, gt, gte, inArray, lt, lte, ne, or, type SQL } from "drizzle-orm";
import {
  API_ERRORS,
  type ApprovalView,
  type ContainerUsageView,
  type IncidentDetailView,
  type IncidentSummaryView,
  type TraceEventView,
} from "../../shared/api.js";
import {
  ACTOR_HOST,
  AUDIT_ACTIONS,
  DECIDED_BY,
  INCIDENT_CLEARED,
  INCIDENT_LIST_LIMIT,
  INCIDENT_SCAN_PAGE,
  INCIDENT_MEMORY,
  INCIDENT_OUTCOME_LOST,
  INCIDENT_STATUS,
  TARGET_INCIDENT,
  TRACE,
  VERDICT_ESCALATED,
  VERDICT_SKIPPED,
  type IncidentStatus,
  type TraceKind,
} from "../../shared/constants.js";
import type { HandledIncident, IncidentSubmission, Outcome } from "../../shared/protocol.js";
import type { IncidentReport } from "../../shared/report.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { DatabaseHandle } from "../database/connection.js";
import { approvals, hosts, incidentEvents, incidentReports, incidents, users } from "../database/schema.js";
import { describeError } from "../../shared/errors.js";
import { log } from "../../shared/log.js";
import { DomainError } from "../domain-error.js";
import type { HostRow } from "../hosts/hosts-service.js";

export type IncidentRow = typeof incidents.$inferSelect;
export type IncidentChange = Partial<Omit<IncidentRow, "id" | "hostId" | "createdAt">>;

export interface IncidentFilters {
  hostId?: string;
  containerName?: string;
  status?: IncidentStatus;
  // Only those changed at or after this moment.
  updatedSince?: number;
  limit?: number;
  // The newest by when each was detected, not by when its report arrived: reports can arrive late and out of order.
  byDetection?: boolean;
}

// Where a background pass stopped in its turn through the incidents in one status: the last one it was given.
export interface IncidentPlace {
  createdAt: number;
  id: string;
}

/** A background pass's turns through the incidents in each status: where each stopped, and the page after it. */
export class IncidentTurns {
  private readonly stoppedAt = new Map<IncidentStatus, IncidentPlace | null>();

  constructor(private readonly incidents: Pick<IncidentsService, "pageAfter">) {}

  next(status: IncidentStatus): IncidentSummaryView[] {
    const { page, last } = this.incidents.pageAfter(status, this.stoppedAt.get(status) ?? null);
    this.stoppedAt.set(status, last);
    return page;
  }
}

const SETTLED_STATUSES: ReadonlySet<string> = new Set([
  INCIDENT_STATUS.approved,
  INCIDENT_STATUS.dismissed,
  INCIDENT_STATUS.cancelled,
  INCIDENT_STATUS.resolved,
]);

// Which of two has waited longer: by when each last changed, then by age, then by id, so that one always has.
function waitedLonger(first: IncidentRow, second: IncidentRow): boolean {
  if (first.updatedAt !== second.updatedAt) return first.updatedAt < second.updatedAt;
  if (first.createdAt !== second.createdAt) return first.createdAt < second.createdAt;
  return first.id < second.id;
}

// The model's thinking is shown as reasoning of its own; its step in the trace keeps only the answer.
function withoutThinking(event: TraceEventView): TraceEventView {
  if (event.kind !== TRACE.modelAnswered) {
    return event;
  }
  const payload = { ...event.payload };
  delete payload.thinking;
  return { ...event, payload };
}

const summaryView = (incident: IncidentRow, hostLabel: string): IncidentSummaryView => ({
  id: incident.id,
  hostId: incident.hostId,
  hostLabel,
  containerName: incident.containerName,
  image: incident.image,
  trigger: incident.triggerEvent,
  status: incident.status,
  decidedBy: incident.decidedBy,
  action: incident.action,
  target: incident.target,
  verdict: incident.verdict,
  detectedAt: incident.detectedAt,
  updatedAt: incident.updatedAt,
});

/** Called with each new incident: its container's task opens or joins it. */
export type IncidentListener = (incident: IncidentRow, host: HostRow) => void;

/** Incidents and their trace: every step from the Docker event to the outcome, in order. */
export class IncidentsService {
  constructor(
    private readonly databaseHandle: DatabaseHandle,
    private readonly clock: () => number = Date.now,
    private readonly onCreated: IncidentListener = () => undefined,
    private readonly auditLog: Pick<AuditLog, "record">,
  ) {}

  create(host: HostRow, submission: IncidentSubmission, status: IncidentStatus): IncidentRow {
    const { report, detectedAt } = submission;
    const now = this.clock();
    const created = this.databaseHandle.database.transaction((transaction) => {
      const incident = transaction
        .insert(incidents)
        .values({
          id: randomUUID(),
          hostId: host.id,
          containerName: report.containerName,
          image: report.image,
          triggerEvent: report.trigger,
          detectedAt,
          status,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
      transaction
        .insert(incidentReports)
        .values({ incidentId: incident.id, reportJson: JSON.stringify(report) })
        .run();
      transaction
        .insert(incidentEvents)
        .values({
          incidentId: incident.id,
          kind: TRACE.reported,
          payloadJson: JSON.stringify({ host: host.label, trigger: report.trigger, detectedAt }),
          createdAt: now,
        })
        .run();
      return incident;
    });
    // Healing must not depend on task bookkeeping: a failure there is logged, the incident goes on.
    try {
      this.onCreated(created, host);
    } catch (error) {
      log(describeError(error));
    }
    return created;
  }

  addEvent(incidentId: string, kind: TraceKind, payload: Record<string, unknown> = {}) {
    this.databaseHandle.database
      .insert(incidentEvents)
      .values({ incidentId, kind, payloadJson: JSON.stringify(payload), createdAt: this.clock() })
      .run();
  }

  update(incidentId: string, change: IncidentChange): IncidentRow {
    const updated = this.databaseHandle.database
      .update(incidents)
      .set({ ...change, updatedAt: this.clock() })
      .where(eq(incidents.id, incidentId))
      .returning()
      .get();
    if (updated === undefined) {
      throw new DomainError(API_ERRORS.incidentNotFound);
    }
    return updated;
  }

  /**
   * What the runner did; anything that still needs a person waits for approval. A late or repeated
   * report never moves an incident backwards: once a person decided, or it was resolved or
   * cancelled, only the outcome text and the trace are updated.
   */
  /**
   * A runner's outcome for one of its incidents. One for an incident this database does not have, as after a restore of
   * a copy older than it, is kept in the audit log instead: what was done on the host is not lost, and the runner stops
   * sending what could never be taken.
   */
  takeOutcome(host: HostRow, incidentId: string, result: Outcome) {
    const known = this.databaseHandle.database.select().from(incidents).where(eq(incidents.id, incidentId)).get();
    if (known !== undefined) {
      this.recordOutcome(host, incidentId, result);
      return;
    }
    this.auditLog.record({
      actorKind: ACTOR_HOST,
      actorId: host.id,
      actorLabel: host.label,
      action: AUDIT_ACTIONS.incidentOutcomeKept,
      targetKind: TARGET_INCIDENT,
      targetId: incidentId,
      details: { ...result },
    });
  }

  recordOutcome(host: HostRow, incidentId: string, result: Outcome): IncidentRow {
    const incident = this.find(incidentId);
    if (incident.hostId !== host.id) {
      throw new DomainError(API_ERRORS.incidentNotFound);
    }
    this.addEvent(incidentId, TRACE.outcomeReported, { ...result });
    // Cancelled as a repeat of the one already waiting: what it ended with stays.
    if (this.isRepeat(incidentId)) return incident;
    const settled = SETTLED_STATUSES.has(incident.status);
    const fromOutcome =
      result.verdict === VERDICT_ESCALATED ? INCIDENT_STATUS.awaitingApproval : INCIDENT_STATUS.resolved;
    const recorded = this.update(incidentId, {
      status: settled ? incident.status : fromOutcome,
      verdict: result.verdict,
      outcome: result.outcome,
    });
    return this.foldRepeat(incidentId) ?? recorded;
  }

  /**
   * Nothing is left to decide: the container is gone, or fine again. Only while it still waits for a person, so a
   * decision made meanwhile stands; null when it no longer waited.
   */
  settleUnneeded(incidentId: string, outcome: string): IncidentRow | null {
    return this.endWaiting(incidentId, INCIDENT_STATUS.resolved, outcome);
  }

  private endWaiting(
    incidentId: string,
    status: IncidentStatus,
    outcome: string,
    about: Record<string, unknown> = {},
  ): IncidentRow | null {
    const ended = this.updateIf(incidentId, INCIDENT_STATUS.awaitingApproval, {
      status,
      verdict: VERDICT_SKIPPED,
      outcome,
    });
    if (ended === null) {
      return null;
    }
    this.addEvent(incidentId, TRACE.noLongerNeeded, about);
    return ended;
  }

  /**
   * One container asks a person one thing at a time. An incident that comes to wait while another for its container
   * already does is cancelled as that one's repeat: no second card, nothing among what was settled, and nobody told
   * again. Whatever healing it led to has run already. Null when it is not one: it does not wait, or it is the one
   * that has waited longest.
   */
  foldRepeat(incidentId: string): IncidentRow | null {
    const incident = this.find(incidentId);
    if (incident.status !== INCIDENT_STATUS.awaitingApproval) return null;
    const waiting = this.waitingBefore(incident);
    if (waiting === null) return null;
    return this.endWaiting(
      incidentId,
      INCIDENT_STATUS.cancelled,
      INCIDENT_CLEARED.sameAsWaiting(incident.containerName),
      { sameAs: waiting.id },
    );
  }

  /** Whether it was cancelled as a repeat of the one already waiting. */
  isRepeat(incidentId: string): boolean {
    return typeof this.latestEvent(incidentId, TRACE.noLongerNeeded)?.sameAs === "string";
  }

  /** A person stopped the container themselves: what waited for them about it is answered. */
  settleStopped(hostId: string, containerName: string) {
    const waiting = this.list({ hostId, containerName, status: INCIDENT_STATUS.awaitingApproval });
    for (const incident of waiting) this.settleUnneeded(incident.id, INCIDENT_CLEARED.stopped(containerName));
  }

  // The incident that has waited longest for the same container on the same host, if longer than this one.
  private waitingBefore(incident: IncidentRow): IncidentRow | null {
    const longest = this.databaseHandle.database
      .select()
      .from(incidents)
      .where(
        and(
          eq(incidents.hostId, incident.hostId),
          eq(incidents.containerName, incident.containerName),
          eq(incidents.status, INCIDENT_STATUS.awaitingApproval),
          ne(incidents.id, incident.id),
        ),
      )
      .orderBy(asc(incidents.updatedAt), asc(incidents.createdAt), asc(incidents.id))
      .get();
    return longest !== undefined && waitedLonger(longest, incident) ? longest : null;
  }

  /**
   * The change, made only while the incident is still as it was when it was looked at: whoever moved it meanwhile (a
   * person on the board, say) is not overruled. Null when it had moved on.
   */
  updateIf(incidentId: string, expected: IncidentStatus, change: IncidentChange): IncidentRow | null {
    return (
      this.databaseHandle.database
        .update(incidents)
        .set({ ...change, updatedAt: this.clock() })
        .where(and(eq(incidents.id, incidentId), eq(incidents.status, expected)))
        .returning()
        .get() ?? null
    );
  }

  /** What the latest step of this kind in the incident's trace carried; null when it has none. */
  latestEvent(incidentId: string, kind: TraceKind): Record<string, unknown> | null {
    const event = this.databaseHandle.database
      .select({ payloadJson: incidentEvents.payloadJson })
      .from(incidentEvents)
      .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, kind)))
      .orderBy(desc(incidentEvents.id))
      .get();
    return event === undefined ? null : (JSON.parse(event.payloadJson) as Record<string, unknown>);
  }

  /** Which of these kinds the incident's trace holds last; null when none. */
  latestKind(incidentId: string, kinds: readonly TraceKind[]): TraceKind | null {
    const event = this.databaseHandle.database
      .select({ kind: incidentEvents.kind })
      .from(incidentEvents)
      .where(and(eq(incidentEvents.incidentId, incidentId), inArray(incidentEvents.kind, [...kinds])))
      .orderBy(desc(incidentEvents.id))
      .get();
    return event === undefined ? null : (event.kind as TraceKind);
  }

  /** What each step of this kind carried since then, in any incident of the container on its host. */
  eventsSince(hostId: string, containerName: string, kind: TraceKind, since: number): Record<string, unknown>[] {
    return this.databaseHandle.database
      .select({ payloadJson: incidentEvents.payloadJson })
      .from(incidentEvents)
      .innerJoin(incidents, eq(incidents.id, incidentEvents.incidentId))
      .where(
        and(
          eq(incidents.hostId, hostId),
          eq(incidents.containerName, containerName),
          eq(incidentEvents.kind, kind),
          gte(incidentEvents.createdAt, since),
        ),
      )
      .all()
      .map((event) => JSON.parse(event.payloadJson) as Record<string, unknown>);
  }

  /** Incidents left mid-decision by a control-plane restart: the runner fell back on its own. */
  cancelInterrupted(): number {
    const stuck = this.databaseHandle.database
      .select({ id: incidents.id })
      .from(incidents)
      .where(eq(incidents.status, INCIDENT_STATUS.deciding))
      .all();
    for (const { id } of stuck) {
      this.addEvent(id, TRACE.controlPlaneRestarted);
      this.update(id, { status: INCIDENT_STATUS.cancelled });
    }
    return stuck.length;
  }

  /** Its decision failed here, saying why: its runner, refused, decides on its own and reports that. */
  cancelFailedDecision(incidentId: string, reason: string) {
    this.addEvent(incidentId, TRACE.decisionFailed, { reason });
    this.update(incidentId, { status: INCIDENT_STATUS.cancelled });
  }

  /** Those still deciding since before `before`: no runner waits so long, so each has decided alone by now. */
  cancelOverdueDecisions(before: number): number {
    const overdue = this.databaseHandle.database
      .select({ id: incidents.id })
      .from(incidents)
      .where(and(eq(incidents.status, INCIDENT_STATUS.deciding), lte(incidents.createdAt, before)))
      .all();
    for (const { id } of overdue) {
      this.addEvent(id, TRACE.decisionOverdue);
      this.update(id, { status: INCIDENT_STATUS.cancelled });
    }
    return overdue.length;
  }

  /** The runner stopped waiting for this decision and handled the failure itself. */
  cancelAbandoned(incidentId: string) {
    this.addEvent(incidentId, TRACE.runnerGaveUp);
    this.update(incidentId, { status: INCIDENT_STATUS.cancelled });
  }

  /** Its runner will never say how the repair ended: a person decides, unless it clears by itself first. */
  askAfterLostOutcome(incidentId: string) {
    this.addEvent(incidentId, TRACE.outcomeLost);
    this.update(incidentId, { status: INCIDENT_STATUS.awaitingApproval, outcome: INCIDENT_OUTCOME_LOST });
  }

  /** An incident the runner handled alone while this control plane was unreachable. */
  recordHandled(host: HostRow, handled: HandledIncident): IncidentRow {
    const incident = this.create(host, handled, INCIDENT_STATUS.decided);
    this.addEvent(incident.id, TRACE.handledLocally, { ...handled.decision });
    this.update(incident.id, {
      decidedBy: DECIDED_BY.agentFallback,
      action: handled.decision.action,
      target: handled.decision.target,
      diagnosis: handled.decision.diagnosis,
    });
    return this.recordOutcome(host, incident.id, handled.result);
  }

  find(incidentId: string): IncidentRow {
    const incident = this.databaseHandle.database.select().from(incidents).where(eq(incidents.id, incidentId)).get();
    if (incident === undefined) {
      throw new DomainError(API_ERRORS.incidentNotFound);
    }
    return incident;
  }

  /** The same container's incidents on the same host before that moment, from the last month, newest first. */
  earlierRows(hostId: string, containerName: string, before: number): IncidentRow[] {
    return this.databaseHandle.database
      .select()
      .from(incidents)
      .where(
        and(
          eq(incidents.hostId, hostId),
          eq(incidents.containerName, containerName),
          lt(incidents.createdAt, before),
          gte(incidents.createdAt, before - INCIDENT_MEMORY.windowMilliseconds),
          ne(incidents.status, INCIDENT_STATUS.deciding),
        ),
      )
      .orderBy(desc(incidents.createdAt))
      .limit(INCIDENT_MEMORY.count)
      .all();
  }

  approvalsOf(incidentId: string): ApprovalView[] {
    return this.databaseHandle.database
      .select({ approval: approvals, username: users.username })
      .from(approvals)
      .innerJoin(users, eq(users.id, approvals.decidedBy))
      .where(eq(approvals.incidentId, incidentId))
      .orderBy(asc(approvals.decidedAt))
      .all()
      .map(({ approval, username }) => ({
        id: approval.id,
        choice: approval.choice,
        target: approval.target,
        note: approval.note,
        decidedBy: username,
        decidedAt: approval.decidedAt,
      }));
  }

  /** What the prompt carried besides the report, kept so a replay asks with the same. */
  saveEvidence(incidentId: string, sections: readonly string[]) {
    this.databaseHandle.database
      .update(incidentReports)
      .set({ evidenceJson: JSON.stringify(sections) })
      .where(eq(incidentReports.incidentId, incidentId))
      .run();
  }

  evidenceOf(incidentId: string): string[] {
    const row = this.databaseHandle.database
      .select({ evidenceJson: incidentReports.evidenceJson })
      .from(incidentReports)
      .where(eq(incidentReports.incidentId, incidentId))
      .get();
    const evidenceJson = row?.evidenceJson ?? null;
    return evidenceJson === null ? [] : (JSON.parse(evidenceJson) as string[]);
  }

  /** The failed container's last half hour, kept with the incident: it outlives the metrics' own half hour. */
  saveUsage(incidentId: string, points: readonly ContainerUsageView[]) {
    this.databaseHandle.database
      .update(incidentReports)
      .set({ usageJson: JSON.stringify(points) })
      .where(eq(incidentReports.incidentId, incidentId))
      .run();
  }

  usageOf(incidentId: string): ContainerUsageView[] {
    const row = this.databaseHandle.database
      .select({ usageJson: incidentReports.usageJson })
      .from(incidentReports)
      .where(eq(incidentReports.incidentId, incidentId))
      .get();
    const usageJson = row?.usageJson ?? null;
    return usageJson === null ? [] : (JSON.parse(usageJson) as ContainerUsageView[]);
  }

  reportOf(incidentId: string): IncidentReport | null {
    const row = this.databaseHandle.database
      .select()
      .from(incidentReports)
      .where(eq(incidentReports.incidentId, incidentId))
      .get();
    return row === undefined ? null : (JSON.parse(row.reportJson) as IncidentReport);
  }

  /**
   * A background pass's next page of the incidents in one status, oldest first and by id among those that began
   * together: at most INCIDENT_SCAN_PAGE, from just after `after`, or from the oldest again once past the newest.
   * Taken in turn, the pages reach every one however many newer ones wait, a page at a time, while the API's
   * newest-first lists keep their limit. `last` is where this page stopped, for the next to start after.
   */
  pageAfter(
    status: IncidentStatus,
    after: IncidentPlace | null,
  ): { page: IncidentSummaryView[]; last: IncidentPlace | null } {
    const rows = this.oldestFirst(status, after);
    const page = rows.length > 0 || after === null ? rows : this.oldestFirst(status, null);
    const last = page.at(-1)?.incident;
    return {
      page: page.map(({ incident, hostLabel }) => summaryView(incident, hostLabel)),
      last: last === undefined ? null : { createdAt: last.createdAt, id: last.id },
    };
  }

  /** The ids of every incident in one status: for a pass to let go of what it keeps about ones no longer in it. */
  idsWith(status: IncidentStatus): Set<string> {
    const rows = this.databaseHandle.database
      .select({ id: incidents.id })
      .from(incidents)
      .where(eq(incidents.status, status))
      .all();
    return new Set(rows.map(({ id }) => id));
  }

  private oldestFirst(status: IncidentStatus, after: IncidentPlace | null) {
    const later =
      after === null
        ? undefined
        : or(
            gt(incidents.createdAt, after.createdAt),
            and(eq(incidents.createdAt, after.createdAt), gt(incidents.id, after.id)),
          );
    return this.databaseHandle.database
      .select({ incident: incidents, hostLabel: hosts.label })
      .from(incidents)
      .innerJoin(hosts, eq(hosts.id, incidents.hostId))
      .where(and(eq(incidents.status, status), later))
      .orderBy(asc(incidents.createdAt), asc(incidents.id))
      .limit(INCIDENT_SCAN_PAGE)
      .all();
  }

  // The API's lists stop at INCIDENT_LIST_LIMIT; a container's timeline asks for more.
  /** How many incidents are in a status, however many, as the list would show them: none of them is read. */
  countIn(status: IncidentStatus): number {
    const [counted] = this.databaseHandle.database
      .select({ total: count() })
      .from(incidents)
      .innerJoin(hosts, eq(hosts.id, incidents.hostId))
      .where(eq(incidents.status, status))
      .all();
    return counted?.total ?? 0;
  }

  list(filters: IncidentFilters = {}, most = INCIDENT_LIST_LIMIT): IncidentSummaryView[] {
    const conditions: SQL[] = [];
    if (filters.hostId !== undefined) {
      conditions.push(eq(incidents.hostId, filters.hostId));
    }
    if (filters.containerName !== undefined) {
      conditions.push(eq(incidents.containerName, filters.containerName));
    }
    if (filters.status !== undefined) {
      conditions.push(eq(incidents.status, filters.status));
    }
    if (filters.updatedSince !== undefined) {
      conditions.push(gte(incidents.updatedAt, filters.updatedSince));
    }
    return this.databaseHandle.database
      .select({ incident: incidents, hostLabel: hosts.label })
      .from(incidents)
      .innerJoin(hosts, eq(hosts.id, incidents.hostId))
      .where(and(...conditions))
      .orderBy(
        ...(filters.byDetection ? [desc(incidents.detectedAt), desc(incidents.id)] : [desc(incidents.createdAt)]),
      )
      .limit(Math.min(filters.limit ?? most, most))
      .all()
      .map(({ incident, hostLabel }) => summaryView(incident, hostLabel));
  }

  detail(incidentId: string): IncidentDetailView {
    const database = this.databaseHandle.database;
    const row = database
      .select({ incident: incidents, hostLabel: hosts.label })
      .from(incidents)
      .innerJoin(hosts, eq(hosts.id, incidents.hostId))
      .where(eq(incidents.id, incidentId))
      .get();
    if (row === undefined) {
      throw new DomainError(API_ERRORS.incidentNotFound);
    }
    const report = this.reportOf(incidentId);
    const trace = database
      .select()
      .from(incidentEvents)
      .where(eq(incidentEvents.incidentId, incidentId))
      .orderBy(asc(incidentEvents.id))
      .all()
      .map((event) => ({
        id: event.id,
        kind: event.kind,
        payload: JSON.parse(event.payloadJson) as Record<string, unknown>,
        createdAt: event.createdAt,
      }));
    const thinking = trace.findLast((event) => event.kind === TRACE.modelAnswered)?.payload.thinking;
    return {
      ...summaryView(row.incident, row.hostLabel),
      diagnosis: row.incident.diagnosis,
      outcome: row.incident.outcome,
      promptHash: row.incident.promptHash,
      modelName: row.incident.modelName,
      modelDigest: row.incident.modelDigest,
      reasoning: typeof thinking === "string" ? thinking : null,
      report:
        report === null
          ? null
          : {
              stateSummary: report.stateSummary,
              healthOutputs: report.healthOutputs,
              knownContainers: report.knownContainers,
              protectedContainers: report.protectedContainers,
              logs: report.logs,
              logsProblem: report.logsProblem ?? null,
              composeProject: report.composeProject ?? null,
              neighbours: report.neighbours ?? [],
            },
      trace: trace.map(withoutThinking),
      approvals: this.approvalsOf(incidentId),
      earlier: this.earlierRows(row.incident.hostId, row.incident.containerName, row.incident.createdAt).map(
        (earlier) => summaryView(earlier, row.hostLabel),
      ),
      evidence: this.evidenceOf(incidentId),
      usage: this.usageOf(incidentId),
    };
  }
}
