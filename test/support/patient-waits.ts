import { vi } from "vitest";

/** How long a test waits for something that has yet to happen, where it names no limit of its own. */
export const WAIT_MILLISECONDS = 10_000;

/*
 * A wait checks for what it waits for until that is there. Its limit only ends a wait for something that never comes,
 * and by itself it is one second: over, on a machine busy with every other test file, before a page was drawn or an
 * answer arrived. Such tests failed now and then with nothing wrong, so the limit is long wherever a test names none.
 */
const waitFor = vi.waitFor.bind(vi);
vi.waitFor = ((callback, options) =>
  waitFor(
    callback,
    typeof options === "number" ? options : { timeout: WAIT_MILLISECONDS, ...options },
  )) as typeof vi.waitFor;
