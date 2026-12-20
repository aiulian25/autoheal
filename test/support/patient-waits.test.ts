import { describe, expect, it, vi } from "vitest";

// Nothing here loads the file that sets the limit: it holds for a test only if the run was told to load it first.
const LIBRARY_LIMIT_MILLISECONDS = 1_000;
const SHORT_LIMIT_MILLISECONDS = 50;
// Far above the short limit, however busy the machine, and far below the ten seconds of a wait that names none.
const ENDED_BY_ITS_OWN_LIMIT_MILLISECONDS = 5_000;

describe("a wait for something yet to happen", () => {
  it("goes on past the one second it would get by itself", async () => {
    const started = Date.now();
    const later = LIBRARY_LIMIT_MILLISECONDS + 2 * SHORT_LIMIT_MILLISECONDS;

    await vi.waitFor(() => expect(Date.now() - started).toBeGreaterThan(later));
  });

  it.each([
    ["among its options", { timeout: SHORT_LIMIT_MILLISECONDS }],
    ["as a number", SHORT_LIMIT_MILLISECONDS],
  ])("ends at a limit of its own, given %s", async (_, limit) => {
    const started = Date.now();

    await expect(vi.waitFor(() => Promise.reject(new Error("never")), limit)).rejects.toThrow("never");

    expect(Date.now() - started).toBeLessThan(ENDED_BY_ITS_OWN_LIMIT_MILLISECONDS);
  });
});
