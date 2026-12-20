import { inspect } from "node:util";
import {
  COMMAND_MESSAGES,
  EXIT_FAILURE,
  EXIT_SUCCESS,
  SHUTDOWN_SIGNALS,
  SHUTDOWN_DEADLINE_MILLISECONDS,
  UNCAUGHT_ERRORS,
  UNCAUGHT_ERROR_EVENTS,
} from "./constants.js";
import { describeError } from "./errors.js";
import { log } from "./log.js";

/**
 * Daemon entrypoints exit with this result, including on a stuck cleanup. Repeated signals never reenter it.
 *
 * An error that nothing handled ends the daemon too, through the same cleanup and always as a failure. Left to Node,
 * it ended the process on the spot: said in no words of the log's own, and with the records of whatever was half done
 * left to refuse the next start. The process is not trusted to carry on after one, only to stop in order.
 */
export function untilShutdown(
  stop: () => Promise<void>,
  deadlineMilliseconds = SHUTDOWN_DEADLINE_MILLISECONDS,
): Promise<number> {
  return new Promise((resolve) => {
    let started = false;
    let failed = false;
    const uncaught = UNCAUGHT_ERROR_EVENTS.map((event) => ({
      event,
      note: (error: unknown) => {
        failed = true;
        // As Node itself would print it: where it was raised, and the cause that one like "fetch failed" hides. It copes
        // with whatever was thrown: String() may throw over it, and an error raised in here ends the process on the spot.
        begin(COMMAND_MESSAGES.uncaught(UNCAUGHT_ERRORS[event], inspect(error)));
      },
    }));
    const finish = (code: number) => {
      for (const signal of SHUTDOWN_SIGNALS) process.removeListener(signal, handle);
      for (const { event, note } of uncaught) process.removeListener(event, note);
      clearTimeout(timer);
      resolve(failed ? EXIT_FAILURE : code);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const begin = (why: string) => {
      log(why);
      if (started) return;
      started = true;
      timer = setTimeout(() => {
        log("Shutdown deadline exceeded; unfinished operations require recovery before further writes.");
        finish(EXIT_FAILURE);
      }, deadlineMilliseconds);
      void Promise.resolve()
        .then(stop)
        .then(
          () => finish(EXIT_SUCCESS),
          (error: unknown) => {
            log(`Shutdown failed: ${describeError(error)}`);
            finish(EXIT_FAILURE);
          },
        );
    };
    const handle = (signal: NodeJS.Signals) => {
      if (started) return;
      begin(COMMAND_MESSAGES.stopping(signal));
    };
    for (const signal of SHUTDOWN_SIGNALS) process.on(signal, handle);
    for (const { event, note } of uncaught) process.on(event, note);
  });
}
