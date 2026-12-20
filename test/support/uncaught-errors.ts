import type { EventEmitter } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { UNCAUGHT_ERROR_EVENTS } from "../../src/shared/constants.js";

type Listener = (...heard: unknown[]) => void;

// The process as the plain emitter it is: its own typings name each event apart, and here they are taken by turns.
const emitter: EventEmitter = process;

// Long enough for an error raised a few turns of the event loop after the work has settled to arrive.
const SETTLE_MILLISECONDS = 300;

/**
 * Runs the work with the test runner's own listeners for errors nobody caught taken away, and puts them back after.
 * The runner counts whatever it hears as a failure of the whole run, so a test that makes such an error on purpose, or
 * that counts them itself, stands in for it meanwhile.
 */
export async function withoutTheRunnersListeners<Result>(work: () => Promise<Result>): Promise<Result> {
  const others = UNCAUGHT_ERROR_EVENTS.map((event) => ({ event, listeners: emitter.listeners(event) as Listener[] }));
  for (const { event } of others) emitter.removeAllListeners(event);
  try {
    return await work();
  } finally {
    for (const { event, listeners } of others) {
      for (const listener of listeners) emitter.on(event, listener);
    }
  }
}

/** What reached the process as an error nobody caught while the work ran, and for a moment after it settled. */
export function uncaughtDuring(work: () => Promise<unknown>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const note: Listener = (error) => seen.push(error);
  return withoutTheRunnersListeners(async () => {
    for (const event of UNCAUGHT_ERROR_EVENTS) emitter.on(event, note);
    try {
      await work();
      await pause(SETTLE_MILLISECONDS);
    } finally {
      for (const event of UNCAUGHT_ERROR_EVENTS) emitter.off(event, note);
    }
    return seen;
  });
}
