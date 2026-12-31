import {
  hasUpdate,
  type BoardCardView,
  type BoardView,
  type ContainerView,
  type TaskSummaryView,
} from "../../src/shared/api.js";
import type { BoardColumnKey } from "../../src/shared/view-preferences.js";
import { BOARD_CARD, TASK_ABOUT, TASK_LABEL, TASK_RESOURCE, TASK_SOURCE } from "../../src/shared/constants.js";

export type IncidentCard = Extract<BoardCardView, { kind: typeof BOARD_CARD.incident }>;

// How many a board column holds in all: the dashboard's count, or what it sent where it gives none.
export const totalOf = (board: BoardView, column: BoardColumnKey) => board.totals?.[column] ?? board[column].length;
export type TaskCard = Extract<BoardCardView, { kind: typeof BOARD_CARD.task }>;

export const isIncident = (card: BoardCardView): card is IncidentCard => card.kind === BOARD_CARD.incident;
export const isTask = (card: BoardCardView): card is TaskCard => card.kind === BOARD_CARD.task;
// Image updates and a host's own packages, as Autoheal's checks open them, go under Updates; every other task is a
// problem to fix, one a person labelled update among them.
const fromCheck = (task: TaskSummaryView) => task.source === TASK_SOURCE.detector;
export const isUpdateTask = (task: TaskSummaryView) =>
  fromCheck(task) && (task.labels.includes(TASK_LABEL.update) || task.labels.includes(TASK_LABEL.packages));

// A host's package tasks its group under Updates draws; the one about its updates stands behind its package list.
const HOST_PACKAGE_TASKS: ReadonlySet<string | null> = new Set([
  TASK_ABOUT.osUpdates,
  TASK_ABOUT.reboot,
  TASK_ABOUT.lifecycle,
]);
export const isHostPackageTask = (task: TaskSummaryView) =>
  task.labels.includes(TASK_LABEL.packages) && HOST_PACKAGE_TASKS.has(task.about);
export const drawnUnderUpdates = (task: TaskSummaryView) =>
  (fromCheck(task) && task.labels.includes(TASK_LABEL.update)) || isHostPackageTask(task);

/**
 * What needs a person, sorted the way the Attention page shows it: decisions to take, and problems to fix, which are
 * every task the Updates card does not draw, so all that is counted is somewhere to see.
 */
export function whatNeedsYou(needsYou: readonly BoardCardView[]) {
  return {
    decisions: needsYou.filter(isIncident),
    problems: needsYou.filter(isTask).filter((card) => !drawnUnderUpdates(card.task)),
  };
}

// The container an update task is about: the one a run updates.
export const containerOf = (task: TaskSummaryView) =>
  task.resource?.kind === TASK_RESOURCE.container ? task.resource.id : null;

// As its host last reported it, the container still has its new image waiting: its task is no history. With the
// containers not known (null), nothing says it is history: it still waits.
export const stillWaits = (task: TaskSummaryView, containers: readonly ContainerView[] | null) =>
  containers === null ||
  containers.some(
    (container) => container.hostId === task.hostId && container.name === containerOf(task) && hasUpdate(container),
  );
