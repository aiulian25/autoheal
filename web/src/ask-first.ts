import { JOB_ACTION, type JobAction } from "../../src/shared/constants.js";
import { ASK_FIRST_ON, ASK_FIRST_STORAGE_KEY } from "./constants.js";

/** What can wait for a yes before it is done to a container. */
export const ASKED_ACTIONS = [
  JOB_ACTION.remove,
  JOB_ACTION.stop,
  JOB_ACTION.restart,
  JOB_ACTION.pause,
  JOB_ACTION.rollBack,
  JOB_ACTION.recreate,
] as const;
export type AskedAction = (typeof ASKED_ACTIONS)[number];

// Nothing brings a removed container or rolled-back data back, and a recreation takes the container away first: these
// ask in every browser, chosen or not.
const ALWAYS_ASKED: ReadonlySet<JobAction> = new Set([JOB_ACTION.remove, JOB_ACTION.rollBack, JOB_ACTION.recreate]);
// One click interrupts one container; the same click on several ticked ones asks first.
const ASKED_FOR_SEVERAL: ReadonlySet<JobAction> = new Set([JOB_ACTION.restart, JOB_ACTION.pause]);

/** Whether this browser asks before a stop: only once chosen here, and never while storage is off. */
export function asksFirst(): boolean {
  try {
    return window.localStorage.getItem(ASK_FIRST_STORAGE_KEY) === ASK_FIRST_ON;
  } catch {
    return false;
  }
}

/** Keeps the choice in this browser only, as the look is kept. */
export function chooseAskFirst(on: boolean) {
  try {
    if (on) {
      window.localStorage.setItem(ASK_FIRST_STORAGE_KEY, ASK_FIRST_ON);
    } else {
      window.localStorage.removeItem(ASK_FIRST_STORAGE_KEY);
    }
  } catch {
    // Storage can be off (a private window): nothing is kept, and a stop acts on one click as by default.
  }
}

/** Whether this action on that many containers waits for a yes; a stop only where this browser chose that. */
export function waitsForYes(action: JobAction, count: number): action is AskedAction {
  if (ALWAYS_ASKED.has(action)) return true;
  if (action === JOB_ACTION.stop) return asksFirst();
  return count > 1 && ASKED_FOR_SEVERAL.has(action);
}
