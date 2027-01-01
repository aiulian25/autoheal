import type { ContainerView, HostView, IncidentSummaryView } from "../../shared/api.js";
import {
  CONTAINER_STATE_RUNNING,
  HEALTH_STARTING,
  HEALTH_UNHEALTHY,
  HOST_STATE,
  INCIDENT_CLEAR_MILLISECONDS,
  INCIDENT_CLEARED,
  INCIDENT_OUTCOME_LOST_MILLISECONDS,
  INCIDENT_STATUS,
  DECISION_DEADLINE_MILLISECONDS,
} from "../../shared/constants.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import { logAlertNotQueued, type Notifier } from "../notifications/notifier.js";
import { IncidentTurns, type IncidentsService } from "./incidents-service.js";

export interface IncidentReconcilerDependencies {
  incidents: Pick<
    IncidentsService,
    "pageAfter" | "idsWith" | "settleUnneeded" | "askAfterLostOutcome" | "foldRepeat" | "cancelOverdueDecisions"
  >;
  inventory: Pick<InventoryService, "hosts" | "containers">;
  notifier: Pick<Notifier, "incidentCleared">;
  clock?: () => number;
}

// Running and not failing its health check: nothing a person would still have to decide about.
export const isFine = (container: ContainerView) =>
  container.state === CONTAINER_STATE_RUNNING &&
  container.health !== HEALTH_UNHEALTHY &&
  container.health !== HEALTH_STARTING;

// Only a host reporting now, and since the escalation, says how its containers are after it.
const reportedSince = (host: HostView | undefined, incident: IncidentSummaryView): host is HostView =>
  host?.state === HOST_STATE.online && (host.lastHeartbeatAt ?? 0) > incident.updatedAt;

/**
 * An escalation settles itself once nothing is left to decide: its container has been gone, or running and not
 * unhealthy, for INCIDENT_CLEAR_MILLISECONDS of its host's reports. When each was first seen so is kept in memory,
 * as the detectors keep theirs: after a restart the wait starts over.
 */
export class IncidentReconciler {
  private readonly fineSince = new Map<string, number>();

  // A page of each status a pass, the rest in turn: older ones come up however many newer ones wait.
  private readonly turns: IncidentTurns;

  constructor(private readonly dependencies: IncidentReconcilerDependencies) {
    this.turns = new IncidentTurns(dependencies.incidents);
  }

  reset() {
    this.fineSince.clear();
  }

  async run() {
    const { incidents, inventory } = this.dependencies;
    const now = (this.dependencies.clock ?? Date.now)();
    const hosts = new Map(inventory.hosts().map((host) => [host.id, host]));
    incidents.cancelOverdueDecisions(now - DECISION_DEADLINE_MILLISECONDS);
    // ponytail: only time tells a lost outcome from a slow repair; a runner's restart count would say it sooner.
    const lost = this.turns
      .next(INCIDENT_STATUS.decided)
      .filter(
        (incident) =>
          now - incident.updatedAt >= INCIDENT_OUTCOME_LOST_MILLISECONDS &&
          reportedSince(hosts.get(incident.hostId), incident),
      );
    for (const incident of lost) incidents.askAfterLostOutcome(incident.id);
    // Whatever way two came to wait for one container, the one that waited first stays the question.
    const waiting = this.turns
      .next(INCIDENT_STATUS.awaitingApproval)
      .filter((incident) => incidents.foldRepeat(incident.id) === null);
    for (const incident of waiting) {
      await this.reconcile(incident, hosts.get(incident.hostId), now);
    }
    // When each was first seen fine is kept for every one still waiting, in this pass's page or not.
    const stillWaiting = incidents.idsWith(INCIDENT_STATUS.awaitingApproval);
    for (const incidentId of [...this.fineSince.keys()].filter((candidate) => !stillWaiting.has(candidate))) {
      this.fineSince.delete(incidentId);
    }
  }

  private async reconcile(incident: IncidentSummaryView, host: HostView | undefined, now: number) {
    // A list its Docker could not give this time is no word on how the container is.
    if (!reportedSince(host, incident) || (host.containersStaleSince ?? null) !== null) {
      this.fineSince.delete(incident.id);
      return;
    }
    const container =
      this.dependencies.inventory
        .containers({ hostId: host.id })
        .find((candidate) => candidate.name === incident.containerName) ?? null;
    if (container !== null && !isFine(container)) {
      this.fineSince.delete(incident.id);
      return;
    }
    const firstSeen = this.fineSince.get(incident.id) ?? now;
    this.fineSince.set(incident.id, firstSeen);
    // Docker restarting it since starts the wait over.
    const since = Math.max(firstSeen, container?.startedAt ?? 0);
    if (now - since < INCIDENT_CLEAR_MILLISECONDS) {
      return;
    }
    this.fineSince.delete(incident.id);
    const outcome =
      container === null
        ? INCIDENT_CLEARED.gone(incident.containerName, host.label)
        : INCIDENT_CLEARED.running(incident.containerName);
    if (this.dependencies.incidents.settleUnneeded(incident.id, outcome) !== null) {
      await this.dependencies.notifier.incidentCleared(host.label, incident, outcome).catch(logAlertNotQueued);
    }
  }
}
