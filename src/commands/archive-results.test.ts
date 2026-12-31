import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardStateFixture } from "../../test/support/guard-state.js";
import { ResultJournal } from "../runner/result-journal.js";
import { EXIT_FAILURE, EXIT_SUCCESS, RUNNER_MESSAGES } from "../shared/constants.js";
import { runArchiveResults } from "./archive-results.js";

const AT = Date.UTC(2027, 0, 2, 9);
const result = { succeeded: true, outcome: "Restarted app.", output: null };
const said = () => {
  const lines: string[] = [];
  return { lines, output: { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) } };
};

describe("archiving a standalone runner's results", () => {
  let folder: string;
  let store: ReturnType<typeof guardStateFixture>["store"];
  const file = () => join(folder, "results.json");
  // The journal as the runner left it: two finished jobs, and one cut short that still holds its container.
  const leftByRunner = async (capacity = 256) => {
    const journal = await ResultJournal.open(store, capacity);
    for (const id of ["one", "two"]) {
      await journal.reserve("job", id, `app-${id}`);
      await journal.complete({ kind: "job", id, result });
    }
    await journal.reserve("job", "cut-short", "db");
    return journal;
  };
  const source = (runnerRuns = false) => ({
    runnerRuns: async () => runnerRuns,
    journal: () => ResultJournal.open(store),
  });
  const archive = (words: string[] = [file()], from = source()) => {
    const { lines, output } = said();
    return runArchiveResults(words, output, from, () => AT).then((code) => ({ code, lines }));
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "autoheal-archive-"));
    store = guardStateFixture().store;
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("writes the finished results to the file, then frees their room, and leaves an unfinished action where it is", async () => {
    await leftByRunner();

    const { code, lines } = await archive();

    expect(code).toBe(EXIT_SUCCESS);
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({
      version: 1,
      archivedAt: new Date(AT).toISOString(),
      results: ["one", "two"].map((id) => ({ kind: "job", id, result })),
    });
    const after = await ResultJournal.open(store);
    expect(after.finished()).toEqual([]);
    expect(after.held()).toBe(1);
    expect(lines).toEqual([RUNNER_MESSAGES.archived(2, file(), 1)]);
  });

  it("lets a full journal take new actions again", async () => {
    const full = await leftByRunner(3);
    await expect(full.reserve("job", "next", "web")).rejects.toThrow("journal is full");

    await archive();

    expect(await (await ResultJournal.open(store, 3)).reserve("job", "next", "web")).toBe(true);
  });

  it.each([
    ["the runner is running", () => archive([file()], source(true)), RUNNER_MESSAGES.archiveRunnerRuns],
    ["no file is named", () => archive([]), RUNNER_MESSAGES.archiveUsage],
  ])("frees nothing and writes nothing when %s", async (_when, run, says) => {
    await leftByRunner();

    const { code, lines } = await run();

    expect(code).toBe(EXIT_FAILURE);
    expect(lines).toEqual([says]);
    expect(existsSync(file())).toBe(false);
    expect((await ResultJournal.open(store)).finished()).toHaveLength(2);
  });

  it("never writes over a file that is there, and frees nothing", async () => {
    await leftByRunner();
    writeFileSync(file(), "an earlier archive");

    const { code, lines } = await archive();

    expect(code).toBe(EXIT_FAILURE);
    expect(lines).toEqual([RUNNER_MESSAGES.archiveExists(file())]);
    expect(readFileSync(file(), "utf8")).toBe("an earlier archive");
    expect((await ResultJournal.open(store)).finished()).toHaveLength(2);
  });

  it("frees nothing when the file cannot be written", async () => {
    await leftByRunner();

    const { code } = await archive([join(folder, "no-such-folder", "results.json")]);

    expect(code).toBe(EXIT_FAILURE);
    expect((await ResultJournal.open(store)).finished()).toHaveLength(2);
  });

  it("says so when there is nothing finished to archive, and writes no file", async () => {
    const { code, lines } = await archive();

    expect(code).toBe(EXIT_SUCCESS);
    expect(lines).toEqual([RUNNER_MESSAGES.archiveNothing(0)]);
    expect(existsSync(file())).toBe(false);
  });
});
