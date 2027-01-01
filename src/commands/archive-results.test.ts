import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { guardStateFixture } from "../../test/support/guard-state.js";
import { ResultJournal, claimForArchive, releaseArchiveClaim } from "../runner/result-journal.js";
import { EXIT_FAILURE, EXIT_SUCCESS, RUNNER_MESSAGES } from "../shared/constants.js";
import { runArchiveResults, type ResultArchiveSource } from "./archive-results.js";

const AT = Date.UTC(2027, 0, 2, 9);
const result = { succeeded: true, outcome: "Restarted app.", output: null };
const said = () => {
  const lines: string[] = [];
  return { lines, output: { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) } };
};

describe("archiving a standalone runner's results", () => {
  let folder: string;
  let store: ReturnType<typeof guardStateFixture>["store"];
  // The engine's volumes themselves, for a test that writes one as a later version would.
  let engine: ReturnType<typeof guardStateFixture>["volumes"];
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
  const source = (runnerRuns = false): ResultArchiveSource => ({
    runnerRuns: async () => runnerRuns,
    journal: () => ResultJournal.open(store, undefined, true),
    claim: (at) => claimForArchive(store, at),
    release: () => releaseArchiveClaim(store),
  });
  const archive = (words: string[] = [file()], from = source()) => {
    const { lines, output } = said();
    return runArchiveResults(words, output, from, () => AT).then((code) => ({ code, lines }));
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "autoheal-archive-"));
    ({ store, volumes: engine } = guardStateFixture());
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

  // FIX-181: the journal has one writer from the moment the archive reads it to the moment it lets it go.
  describe("with one writer at a time", () => {
    const runnerOpens = () => ResultJournal.open(store);

    it("lets no runner open the journal while an archive has it, and lets one open it once the archive is done", async () => {
      await leftByRunner();
      let duringArchive: unknown = null;
      const watching: ResultArchiveSource = {
        ...source(),
        journal: async () => {
          duringArchive = await runnerOpens().then(
            () => "opened",
            (error: Error) => error.message,
          );
          return source().journal();
        },
      };

      const { code } = await archive([file()], watching);

      expect(code).toBe(EXIT_SUCCESS);
      expect(duringArchive).toBe(RUNNER_MESSAGES.resultJournalArchiving);
      expect((await runnerOpens()).held()).toBe(1);
    });

    it("frees nothing when a runner starts while the file is written, and keeps the file as a copy", async () => {
      await leftByRunner();
      let looks = 0;
      const starting: ResultArchiveSource = { ...source(), runnerRuns: async () => (looks += 1) > 1 };

      const { code, lines } = await archive([file()], starting);

      expect(code).toBe(EXIT_FAILURE);
      expect(lines).toEqual([RUNNER_MESSAGES.archiveRunnerStarted(file())]);
      expect(JSON.parse(readFileSync(file(), "utf8")).results).toHaveLength(2);
      expect((await runnerOpens()).finished()).toHaveLength(2);
    });

    it("lets go of the journal however it ended, and takes up a claim an archive cut short left", async () => {
      await leftByRunner();
      await claimForArchive(store, AT);
      await expect(runnerOpens()).rejects.toThrow(RUNNER_MESSAGES.resultJournalArchiving);

      expect((await archive([file()], source(true))).code).toBe(EXIT_FAILURE);
      expect((await runnerOpens()).finished()).toHaveLength(2);

      await claimForArchive(store, AT);
      expect((await archive()).code).toBe(EXIT_SUCCESS);
      expect((await runnerOpens()).finished()).toEqual([]);
    });

    it("never lets a copy opened before another wrote on it write over that", async () => {
      const runner = await leftByRunner();
      expect((await archive()).code).toBe(EXIT_SUCCESS);

      // The runner's copy is from before the archive freed the results: anything it writes now is refused.
      await expect(runner.reserve("job", "after", "web")).rejects.toThrow("persistence failed");
      const reopened = await runnerOpens();
      expect(reopened.finished()).toEqual([]);
      expect(reopened.held()).toBe(1);
      expect(await reopened.reserve("job", "after", "web")).toBe(true);
    });

    it("archives every one of a full journal's 256 results once, and a second archive finds none to replay", async () => {
      const full = await ResultJournal.open(store);
      for (let index = 0; index < 256; index += 1) {
        await full.reserve("job", `job-${index}`, `app-${index}`);
        await full.complete({ kind: "job", id: `job-${index}`, result });
      }

      expect((await archive()).code).toBe(EXIT_SUCCESS);
      const second = join(folder, "results-2.json");
      const again = await archive([second]);

      const results = (JSON.parse(readFileSync(file(), "utf8")) as { results: { id: string }[] }).results;
      expect(new Set(results.map(({ id }) => id)).size).toBe(256);
      expect(again).toEqual({ code: EXIT_SUCCESS, lines: [RUNNER_MESSAGES.archiveNothing(0)] });
      expect(existsSync(second)).toBe(false);
    });
  });

  // FIX-181: a freeing whose answer is lost is told from one that did not happen.
  describe("when freeing the results does not answer as expected", () => {
    const lostAnswer = (done: boolean): ResultArchiveSource => {
      const plain = source();
      return {
        ...plain,
        journal: async () => {
          const journal = await plain.journal();
          return {
            finished: () => journal.finished(),
            held: () => journal.held(),
            forget: async (archived) => {
              if (done) await journal.forget(archived);
              throw new Error("socket hang up");
            },
          };
        },
      };
    };

    it("says the results were freed where they were, and keeps the file", async () => {
      await leftByRunner();
      const { code, lines } = await archive([file()], lostAnswer(true));
      expect(code).toBe(EXIT_FAILURE);
      expect(lines).toEqual([RUNNER_MESSAGES.archiveUncertain(file(), 2, 0)]);
      expect(JSON.parse(readFileSync(file(), "utf8")).results).toHaveLength(2);
      expect((await ResultJournal.open(store)).finished()).toEqual([]);
    });

    it("says they are still there where they were not, so a new file may be written, and keeps this one", async () => {
      await leftByRunner();
      const { code, lines } = await archive([file()], lostAnswer(false));
      expect(code).toBe(EXIT_FAILURE);
      expect(lines).toEqual([RUNNER_MESSAGES.archiveUncertain(file(), 0, 2)]);
      expect(existsSync(file())).toBe(true);
      expect((await archive([join(folder, "results-2.json")])).code).toBe(EXIT_SUCCESS);
    });
  });

  // FIX-181: what a later version wrote is kept, in the journal and in the archive.
  describe("results this version does not wholly know", () => {
    it("keeps a later version's extra field on a known job, and a later kind's finished entry, through an archive", async () => {
      const journal = await ResultJournal.open(store);
      await journal.reserve("job", "tagged", "web");
      const later = { ...result, tagEnding: "moved", fromLaterVersion: { note: "kept" } } as never;
      await journal.complete({ kind: "job", id: "tagged", result: later });
      const [volume] = await store.volumes("autoheal.result.journal");
      const record = JSON.parse(volume!.Labels!["autoheal.result.record"]!) as { entries: unknown[] };
      record.entries.push({ id: "future", target: "db", kind: "snapshot", report: { kind: "snapshot", id: "future" } });
      const rewritten = { ...volume!, Labels: { ...volume!.Labels, "autoheal.result.record": JSON.stringify(record) } };
      engine.set(volume!.Name, rewritten);

      const { code } = await archive();

      expect(code).toBe(EXIT_SUCCESS);
      const results = (JSON.parse(readFileSync(file(), "utf8")) as { results: { result: object }[] }).results;
      expect(results).toEqual([{ kind: "job", id: "tagged", result: later }]);
    });
  });
});
