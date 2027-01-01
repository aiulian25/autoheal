import {
  TASK_FILTERS,
  type BoardCardView,
  type BoardColumnPageView,
  type BoardView,
  type IncidentSummaryView,
  type TaskSummaryView,
} from "../../shared/api.js";
import {
  BOARD_CARD,
  BOARD_COLUMN_LIMIT,
  BOARD_DONE_WINDOW_MILLISECONDS,
  INCIDENT_SETTLED_STATUSES,
  INCIDENT_STATUS,
  INCIDENT_WORKING_STATUSES,
  PRESSING_TASK_PRIORITIES,
  TASK_ABOUT,
  TASK_LABEL,
  TASK_STATUS,
  type IncidentStatus,
} from "../../shared/constants.js";
import type { HostPackagesService } from "../host-packages/host-packages-service.js";
import type { IncidentsService } from "../incidents/incidents-service.js";
import type { InventoryService } from "../inventory/inventory-service.js";
import type { TasksService } from "../tasks/tasks-service.js";
import { ANOMALY_TASK_LABEL } from "../../shared/metric-trends.js";
import type { BoardColumnKey } from "../../shared/view-preferences.js";

const incidentCard = (incident: IncidentSummaryView): BoardCardView => ({ kind: BOARD_CARD.incident, incident });
const taskCard = (task: TaskSummaryView): BoardCardView => ({ kind: BOARD_CARD.task, task });

const timeOf = (card: BoardCardView) =>
  card.kind === BOARD_CARD.incident ? card.incident.updatedAt : (card.task.closedAt ?? card.task.updatedAt);
const idOf = (card: BoardCardView) => (card.kind === BOARD_CARD.incident ? card.incident.id : card.task.id);
// Two that changed in the same moment keep one order, by id, so no card moves between one page and the next.
const newestFirst = (first: BoardCardView, second: BoardCardView) =>
  timeOf(second) - timeOf(first) || idOf(first).localeCompare(idOf(second));

const autohealHas = (task: TaskSummaryView) => task.assignee?.kind === "agent";
const idsOf = (incidents: readonly IncidentSummaryView[]) => new Set(incidents.map((incident) => incident.id));
const isReboot = (task: TaskSummaryView) => task.about === TASK_ABOUT.reboot;
const linkedTo = (task: TaskSummaryView, incidentIds: ReadonlySet<string>) =>
  task.incidentId !== null && incidentIds.has(task.incidentId);
const containerOf = (hostId: string | null, containerName: string) => `${hostId}/${containerName}`;

/**
 * The board: every open problem in the column of who has it now. Autoheal has what it is still
 * deciding or doing; a person has escalations, and their pressing tasks and updates waiting for a
 * click; the rest is noticed, and may still clear by itself. What was settled in the last day ends it.
 */
export class BoardService {
  constructor(
    private readonly incidents: Pick<IncidentsService, "list">,
    private readonly tasks: Pick<TasksService, "listEvery">,
    private readonly inventory: Pick<InventoryService, "hosts">,
    private readonly packages: Pick<HostPackagesService, "rebootNeeded">,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Each column's first cards, and how many each holds in all: the rest are a page each away. */
  board(viewerId: string): BoardView {
    const columns = this.columns(viewerId);
    const first = (column: BoardColumnKey) => columns[column].slice(0, BOARD_COLUMN_LIMIT);
    return {
      needsYou: first("needsYou"),
      autoheal: first("autoheal"),
      noticed: first("noticed"),
      done: first("done"),
      totals: {
        needsYou: columns.needsYou.length,
        autoheal: columns.autoheal.length,
        noticed: columns.noticed.length,
        done: columns.done.length,
      },
    };
  }

  /** A column's cards from an offset, a page of them, in the order the board gives the first. */
  column(viewerId: string, column: BoardColumnKey, offset: number): BoardColumnPageView {
    const cards = this.columns(viewerId)[column];
    return { cards: cards.slice(offset, offset + BOARD_COLUMN_LIMIT), total: cards.length };
  }

  private columns(viewerId: string): Record<BoardColumnKey, BoardCardView[]> {
    const since = this.clock() - BOARD_DONE_WINDOW_MILLISECONDS;
    const waiting = this.incidentsIn([INCIDENT_STATUS.awaitingApproval]);
    const working = this.incidentsIn(INCIDENT_WORKING_STATUSES);
    const settled = this.incidentsIn(INCIDENT_SETTLED_STATUSES, since);
    // An incident's own task would only say it twice while an incident about its container is on the board: the
    // task links the newest one, which may be a repeat of the one that waits. Once none is, a task still open is
    // somebody's work and shows on its own.
    const onBoard = [...waiting, ...working];
    const failing = new Set(onBoard.map((incident) => containerOf(incident.hostId, incident.containerName)));
    const saidTwice = (task: TaskSummaryView) =>
      task.incidentId !== null && task.resource !== null && failing.has(containerOf(task.hostId, task.resource.id));
    const active = idsOf(onBoard);
    const shown = idsOf([...onBoard, ...settled]);
    const open = this.asTheirHostsSay(
      this.tasks
        .listEvery({ status: TASK_FILTERS.open }, viewerId)
        .filter((task) => !linkedTo(task, active) && !saidTwice(task)),
    );
    const closed = this.tasks
      .listEvery({ status: TASK_STATUS.done, closedSince: since }, viewerId)
      .filter((task) => !linkedTo(task, shown));
    const needsPerson = (task: TaskSummaryView) => this.needsPerson(task, viewerId);
    const noticed = (task: TaskSummaryView) => !autohealHas(task) && !needsPerson(task);
    return {
      needsYou: [...waiting.map(incidentCard), ...open.filter(needsPerson).map(taskCard)],
      autoheal: [...working.map(incidentCard), ...open.filter(autohealHas).map(taskCard)],
      noticed: open.filter(noticed).map(taskCard),
      done: [...settled.map(incidentCard), ...closed.map(taskCard)].sort(newestFirst),
    };
  }

  // A reboot its host does not say now that it needs waits for the host: it is on its way down, quiet, not read
  // lately, or back and no longer in need of one, which the detectors are about to see.
  private asTheirHostsSay(open: TaskSummaryView[]): TaskSummaryView[] {
    const asked = new Set(open.filter(isReboot).map(({ hostId }) => hostId));
    if (asked.size === 0) {
      return open;
    }
    const needing = new Set(
      this.inventory
        .hosts()
        .filter((host) => asked.has(host.id) && this.packages.rebootNeeded(host) === true)
        .map(({ id }) => id),
    );
    return open.map((task) =>
      isReboot(task) && !needing.has(task.hostId ?? "") ? { ...task, awaitingHost: true } : task,
    );
  }

  // Someone else's task stays theirs; the viewer's own and nobody's come to them when they press, unless
  // they put it off for now, or it waits for its host.
  private needsPerson(task: TaskSummaryView, viewerId: string): boolean {
    const someoneElses = task.assignee !== null && task.assignee.id !== viewerId;
    if (autohealHas(task) || someoneElses || task.snoozedUntil !== null || task.awaitingHost === true) {
      return false;
    }
    // Updates, packages and anomaly observations need a person's review regardless of severity.
    const waitsForDecision =
      task.labels.includes(TASK_LABEL.update) ||
      task.labels.includes(TASK_LABEL.packages) ||
      task.labels.includes(ANOMALY_TASK_LABEL);
    return PRESSING_TASK_PRIORITIES.includes(task.priority) || waitsForDecision;
  }

  // Every one in those statuses, however many: a column's total is of all of them, and a list cut at the size of a
  // page of the incidents view would count only its first hundred. `since`: only those changed from then on.
  private incidentsIn(statuses: readonly IncidentStatus[], since?: number): IncidentSummaryView[] {
    return statuses
      .flatMap((status) =>
        this.incidents.list(
          { status, ...(since === undefined ? {} : { updatedSince: since }) },
          Number.MAX_SAFE_INTEGER,
        ),
      )
      .sort((first, second) => second.updatedAt - first.updatedAt || first.id.localeCompare(second.id));
  }
}
