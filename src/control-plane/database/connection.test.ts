import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IN_MEMORY_DATABASE } from "../../shared/constants.js";
import { DatabaseHandle } from "./connection.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, rmSync: vi.fn(actual.rmSync) };
});

const STDOUT_CLOSED = "stdout is closed";
const CANNOT_CLEAR = "EIO: i/o error, unlink";
const LIVE = "live";
const RESTORED = "restored";

// Which database a handle has open: each is marked with its own word.
const mark = (handle: DatabaseHandle, word: string) => {
  handle.sqlite.exec("CREATE TABLE marker (word TEXT NOT NULL)");
  handle.sqlite.prepare("INSERT INTO marker (word) VALUES (?)").run(word);
};
const markOf = (handle: DatabaseHandle) =>
  (handle.sqlite.prepare("SELECT word FROM marker").get() as { word: string }).word;

describe("what waits for a transaction's writes to be kept", () => {
  it("all happens though one of it fails, and the failure is still told", () => {
    const handle = new DatabaseHandle(IN_MEMORY_DATABASE);
    const done: string[] = [];
    const work = () =>
      handle.atomically(() => {
        mark(handle, LIVE);
        handle.afterCommit(() => {
          throw new Error(STDOUT_CLOSED);
        });
        handle.afterCommit(() => done.push("second"));
        handle.afterCommit(() => done.push("third"));
      });

    expect(work).toThrow(STDOUT_CLOSED);

    expect(done).toEqual(["second", "third"]);
    expect(markOf(handle)).toBe(LIVE);
    // Nothing of it is left for the next transaction.
    handle.atomically(() => undefined);
    expect(done).toEqual(["second", "third"]);
    handle.close();
  });
});

describe("a database file swapped for another", () => {
  let directory: string;
  let handle: DatabaseHandle;
  let replacementPath: string;
  let rollbackPath: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "autoheal-connection-"));
    handle = new DatabaseHandle(join(directory, "live.db"));
    mark(handle, LIVE);
    replacementPath = join(directory, "replacement.db");
    const replacement = new DatabaseHandle(replacementPath);
    mark(replacement, RESTORED);
    replacement.close();
    rollbackPath = join(directory, "rollback.db");
    handle.sqlite.prepare("VACUUM INTO ?").run(rollbackPath);
  });

  afterEach(() => {
    handle.close();
    rmSync(directory, { recursive: true, force: true });
  });

  it("opens the replacement in its place", () => {
    handle.swapFile(replacementPath, rollbackPath);
    expect(markOf(handle)).toBe(RESTORED);
  });

  it("puts the previous one back when what the old file left beside it cannot be cleared away", () => {
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw new Error(CANNOT_CLEAR);
    });

    expect(() => handle.swapFile(replacementPath, rollbackPath)).toThrow(CANNOT_CLEAR);

    expect(markOf(handle)).toBe(LIVE);
    expect(handle.isOpen).toBe(true);
  });

  it("stays open on the one that was there when the replacement cannot be moved in", () => {
    rmSync(replacementPath);

    expect(() => handle.swapFile(replacementPath, rollbackPath)).toThrow();

    expect(handle.isOpen).toBe(true);
    expect(markOf(handle)).toBe(LIVE);
  });

  it("ends closed when the previous one cannot go back either, so nobody takes what is there for it", () => {
    rmSync(rollbackPath);
    vi.mocked(rmSync).mockImplementationOnce(() => {
      throw new Error(CANNOT_CLEAR);
    });

    expect(() => handle.swapFile(replacementPath, rollbackPath)).toThrow();

    expect(handle.isOpen).toBe(false);
  });
});
