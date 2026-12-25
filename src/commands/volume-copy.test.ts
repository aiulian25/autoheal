import {
  chmodSync,
  lstatSync,
  linkSync,
  unlinkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHECKPOINT } from "../shared/constants.js";
import { runVolumeCopy, scanMount } from "./volume-copy.js";

const MODE_BITS = 0o7777;
const KEPT_AT = new Date(Date.UTC(2026, 9, 24, 3, 12));
const REAL_RSYNC = "/usr/bin/rsync";

describe("volume-copy", () => {
  let root: string;
  const at = (...parts: string[]) => join(root, ...parts);
  const modeOf = (path: string) => lstatSync(path).mode & MODE_BITS;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "autoheal-volume-copy-"));
    mkdirSync(at("from"));
    mkdirSync(at("to"));
  });

  // A folder made read-only by a test is opened up again, so it can be removed.
  afterEach(() => {
    const openUp = (path: string) => {
      if (lstatSync(path).isDirectory()) {
        chmodSync(path, 0o700);
        readdirSync(path).forEach((entry) => openUp(join(path, entry)));
      }
    };
    openUp(root);
    rmSync(root, { recursive: true, force: true });
  });

  async function run(commandArguments: string[], roots = { from: at("from"), to: at("to") }, program = REAL_RSYNC) {
    const printed: string[] = [];
    const output = { log: (line: string) => printed.push(line), error: (line: string) => printed.push(line) };
    const code = await runVolumeCopy(commandArguments, output, roots, program);
    return { code, printed: printed.at(-1) ?? "" };
  }

  it("keeps each mount: files with their mode and times, folders, links, a read-only folder, a single file", async () => {
    mkdirSync(at("from", "0", "config"), { recursive: true });
    writeFileSync(at("from", "0", "state.db"), "v1");
    chmodSync(at("from", "0", "state.db"), 0o640);
    utimesSync(at("from", "0", "state.db"), KEPT_AT, KEPT_AT);
    writeFileSync(at("from", "0", "config", "app.yml"), "port: 8080\n");
    chmodSync(at("from", "0", "config"), 0o750);
    symlinkSync("state.db", at("from", "0", "latest"));
    mkdirSync(at("from", "0", "locked"));
    writeFileSync(at("from", "0", "locked", "inside"), "sealed");
    chmodSync(at("from", "0", "locked"), 0o500);
    // A mount of one file: Traefik's acme.json, say.
    writeFileSync(at("from", "1"), '{"certificates":[]}');
    chmodSync(at("from", "1"), 0o600);
    mkdirSync(at("to", "0"));
    mkdirSync(at("to", "1"));

    const { code, printed } = await run(["keep", "1000000"]);
    expect(code).toBe(0);
    expect(JSON.parse(printed)).toMatchObject({ outcome: "kept", bytes: 2 + 11 + 6 + 19, reason: null });
    expect(lstatSync(at("to", "0", "state.db")).atime).toEqual(KEPT_AT);
    expect(readFileSync(at("to", "0", "state.db"), "utf8")).toBe("v1");
    expect(modeOf(at("to", "0", "state.db"))).toBe(0o640);
    expect(lstatSync(at("to", "0", "state.db")).mtime).toEqual(KEPT_AT);
    expect(readFileSync(at("to", "0", "config", "app.yml"), "utf8")).toBe("port: 8080\n");
    expect(modeOf(at("to", "0", "config"))).toBe(0o750);
    expect(readlinkSync(at("to", "0", "latest"))).toBe("state.db");
    expect(readFileSync(at("to", "0", "locked", "inside"), "utf8")).toBe("sealed");
    expect(modeOf(at("to", "0", "locked"))).toBe(0o500);
    expect(readFileSync(at("to", "1", "file"), "utf8")).toBe('{"certificates":[]}');
    expect(modeOf(at("to", "1", "file"))).toBe(0o600);
  });

  it("preserves hard links and the mount root mode through keep and restore", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "first"), "original");
    linkSync(at("from", "0", "first"), at("from", "0", "second"));
    writeFileSync(at("from", "0", "third"), "original");
    chmodSync(at("from", "0"), 0o750);
    expect((await run(["keep", "10000"])).code).toBe(0);
    expect(lstatSync(at("to", "0", "first")).ino).toBe(lstatSync(at("to", "0", "second")).ino);
    expect(modeOf(at("to", "0"))).toBe(0o750);
    const keptRoot = lstatSync(at("to", "0"));
    unlinkSync(at("from", "0", "second"));
    writeFileSync(at("from", "0", "second"), "separate new schema");
    writeFileSync(at("from", "0", "extra"), "new");
    unlinkSync(at("from", "0", "third"));
    linkSync(at("from", "0", "first"), at("from", "0", "third"));
    chmodSync(at("from", "0"), 0o700);
    expect((await run(["restore"], { from: at("to"), to: at("from") })).code).toBe(0);
    expect(lstatSync(at("from", "0", "first")).ino).toBe(lstatSync(at("from", "0", "second")).ino);
    expect(readFileSync(at("from", "0", "second"), "utf8")).toBe("original");
    expect(readdirSync(at("from", "0"))).toEqual(["first", "second", "third"]);
    expect(lstatSync(at("from", "0", "third")).ino).not.toBe(lstatSync(at("from", "0", "first")).ino);
    expect(modeOf(at("from", "0"))).toBe(0o750);
    expect(lstatSync(at("from", "0")).uid).toBe(keptRoot.uid);
    expect(lstatSync(at("from", "0")).gid).toBe(keptRoot.gid);
    expect(lstatSync(at("from", "0")).mtimeMs).toBeCloseTo(keptRoot.mtimeMs, 2);
  });

  it("copies nothing past its limit", async () => {
    mkdirSync(at("from", "0"));
    writeFileSync(at("from", "0", "photos.tar"), "x".repeat(100));
    mkdirSync(at("to", "0"));
    const { code, printed } = await run(["keep", "10"]);
    expect(code).toBe(0);
    expect(JSON.parse(printed)).toMatchObject({ outcome: "too_big" });
    expect(readdirSync(at("to", "0"))).toEqual([]);
  });

  it("puts the kept data back in place of what is there, and a single file back where it is", async () => {
    mkdirSync(at("from", "0", "db"), { recursive: true });
    writeFileSync(at("from", "0", "db", "state"), "v1");
    mkdirSync(at("from", "1"));
    writeFileSync(at("from", "1", "file"), "acme v1");
    mkdirSync(at("to", "0", "db"), { recursive: true });
    writeFileSync(at("to", "0", "db", "state"), "migrated");
    writeFileSync(at("to", "0", "written-by-the-new-version"), "new");
    writeFileSync(at("to", "1"), "acme migrated");
    const inode = lstatSync(at("to", "1")).ino;

    const { code, printed } = await run(["restore"]);
    expect(code).toBe(0);
    expect(JSON.parse(printed)).toMatchObject({ outcome: "restored", reason: null });
    expect(readdirSync(at("to", "0"))).toEqual(["db"]);
    expect(readFileSync(at("to", "0", "db", "state"), "utf8")).toBe("v1");
    // Written over where it is: the container's mount of that one file still sees it.
    expect(readFileSync(at("to", "1"), "utf8")).toBe("acme v1");
    expect(lstatSync(at("to", "1")).ino).toBe(inode);
  });

  it("refuses an unavailable tool before touching restore data", async () => {
    mkdirSync(at("from", "0"));
    writeFileSync(at("from", "0", "state"), "old");
    mkdirSync(at("to", "0"));
    writeFileSync(at("to", "0", "state"), "current");
    const result = await run(["restore"], undefined, at("missing-rsync"));
    expect(result.code).toBe(1);
    expect(JSON.parse(result.printed).fidelity).toBeUndefined();
    expect(readFileSync(at("to", "0", "state"), "utf8")).toBe("current");
  });

  it("refuses external hard links, including single-file mounts, before copying", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "inside"), "original");
    linkSync(at("from", "0", "inside"), at("outside"));
    const result = await run(["keep", "10000"]);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.printed).reason).toContain("hard-link group extends outside");
    expect(readdirSync(at("to", "0"))).toEqual([]);
    rmSync(at("from", "0"), { recursive: true });
    linkSync(at("outside"), at("from", "0"));
    expect((await run(["keep", "10000"])).code).toBe(1);
  });

  it("refuses restore into an external hard-link group before overwriting shared data", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "state"), "old");
    writeFileSync(at("to", "0", "state"), "current");
    linkSync(at("to", "0", "state"), at("outside"));
    expect((await run(["restore"])).code).toBe(1);
    expect(readFileSync(at("outside"), "utf8")).toBe("current");
    expect(readFileSync(at("to", "0", "state"), "utf8")).toBe("current");
  });

  it("refuses special files before copying any mount", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "state"), "old");
    mkdirSync(at("from", "1"));
    mkdirSync(at("to", "1"));
    execFileSync("mkfifo", [at("from", "1", "pipe")]);
    expect((await run(["keep", "10000"])).code).toBe(1);
    expect(readdirSync(at("to", "0"))).toEqual([]);
  });

  describe("a look at what a copy would read, while its service still runs", () => {
    const survey = async () => JSON.parse((await run(["survey"])).printed) as Record<string, unknown>;
    // Everything under what would be read, as it is: a look changes none of it.
    const everything = () =>
      execFileSync("find", [at("from"), "-printf", "%y %p %s %T@\n"])
        .toString()
        .split("\n")
        .toSorted();

    it("finds nothing in the way of ordinary files, folders and links, and passes over plumbing mounted on its own", async () => {
      mkdirSync(at("from", "0", "config"), { recursive: true });
      writeFileSync(at("from", "0", "state.db"), "v1");
      symlinkSync("state.db", at("from", "0", "current"));
      execFileSync("mkfifo", [at("from", "1")]);
      const before = everything();

      expect(await survey()).toMatchObject({ outcome: "clear", reason: null });
      // Nothing to write to was even given, and nothing was changed.
      expect(readdirSync(at("to"))).toEqual([]);
      expect(everything()).toEqual(before);
    });

    it("names the mount that holds a socket, pipe or device among its files, in fixed words and no file's name", async () => {
      for (const place of ["0", "1", "2", "10"]) mkdirSync(at("from", place));
      writeFileSync(at("from", "0", "state"), "old");
      mkdirSync(at("from", "10", "private-app", "run"), { recursive: true });
      execFileSync("mkfifo", [at("from", "10", "private-app", "run", "secret-name.sock")]);

      const found = await run(["survey"]);

      // A finding is an answer, not a failure of the helper; the tenth mount is told from the first by its number.
      expect(found.code).toBe(0);
      expect(JSON.parse(found.printed)).toEqual({
        outcome: "blocked",
        bytes: 0,
        availableBytes: 0,
        reason: "it holds a socket or a named pipe among its files, which a copy leaves out only once reviewed",
        mount: 10,
      });
      expect(found.printed).not.toContain("secret-name");
      expect(found.printed).not.toContain("private-app");

      // With two in the way, the one mounted first is the one named.
      execFileSync("mkfifo", [at("from", "2", "pipe")]);
      expect(await survey()).toMatchObject({ outcome: "blocked", mount: 2 });
    });

    it("names the mount with more entries than a copy takes, and none with exactly as many", async () => {
      mkdirSync(at("from", "0"));
      mkdirSync(at("from", "1"));
      // The mount's own folder counts as one: one short of the limit in files fills it exactly.
      for (let index = 1; index < CHECKPOINT.entryLimit; index += 1) writeFileSync(at("from", "1", `f${index}`), "");
      expect(await survey()).toMatchObject({ outcome: "clear" });

      writeFileSync(at("from", "1", "one-too-many"), "");
      expect(await survey()).toEqual({
        outcome: "blocked",
        bytes: 0,
        availableBytes: 0,
        reason: "it holds more than 100,000 files and folders in one mount: the copy's limit on entries",
        mount: 1,
      });
    }, 120_000);

    it("does not judge hard links that reach outside a mount: a copy settles those once the service is stopped", async () => {
      mkdirSync(at("from", "0"));
      writeFileSync(at("from", "0", "state"), "old");
      linkSync(at("from", "0", "state"), at("outside"));
      expect(await survey()).toMatchObject({ outcome: "clear" });
      // The copy itself still refuses them.
      mkdirSync(at("to", "0"));
      expect((await run(["keep", "10000"])).code).toBe(1);
    });
  });

  describe("the bounds a look at a mount keeps to", () => {
    const SMALL = { entryLimit: 50, linkLimit: 2, pendingFolderCharacters: 10_000, folderBatch: 4 };
    const tree = () => at("from", "0");
    beforeEach(() => mkdirSync(tree()));

    it("reads a folder a few names at a time and still finds every file in it, however deep", async () => {
      // More names in one folder than it holds at once, and a chain of folders deeper than it would keep open.
      for (let index = 0; index < 20; index += 1) writeFileSync(join(tree(), `f${index}`), "12345");
      // Their paths add up to far more than it keeps track of at once: only those still waiting count.
      const deep = join(
        tree(),
        ...Array.from({ length: 40 }, (_unused, level) => `a-folder-some-way-down-level-${level}`),
      );
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, "bottom"), "1234567");
      expect(await scanMount(tree(), Infinity, { limits: { ...SMALL, entryLimit: 100 } })).toBe(20 * 5 + 7);
    });

    it("stops at its entry limit without reading the rest of the folder, and says that bound", async () => {
      for (let index = 0; index < 60; index += 1) writeFileSync(join(tree(), `f${index}`), "");
      await expect(scanMount(tree(), Infinity, { limits: SMALL })).rejects.toThrow(/the copy's limit on entries$/);
      // The mount's own folder and forty-nine files fill it exactly.
      for (let index = 49; index < 60; index += 1) rmSync(join(tree(), `f${index}`));
      expect(await scanMount(tree(), Infinity, { limits: SMALL })).toBe(0);
    });

    it("stops at its limit on files with several names, and says that bound", async () => {
      for (const name of ["a", "b", "c"]) {
        writeFileSync(join(tree(), name), "x");
        linkSync(join(tree(), name), join(tree(), `${name}-again`));
      }
      await expect(scanMount(tree(), Infinity, { limits: SMALL })).rejects.toThrow(/the copy's limit on hard links$/);
      expect(await scanMount(tree(), Infinity, { limits: { ...SMALL, linkLimit: 3 } })).toBe(3);
    });

    it("stops when the folders waiting to be read are more than it keeps track of, and says that bound", async () => {
      for (let index = 0; index < 30; index += 1) mkdirSync(join(tree(), `a-folder-with-a-long-enough-name-${index}`));
      const limits = { ...SMALL, pendingFolderCharacters: 600 };
      await expect(scanMount(tree(), Infinity, { limits })).rejects.toThrow(
        /the copy's limit on memory while reading$/,
      );
      expect(await scanMount(tree(), Infinity, { limits: SMALL })).toBe(0);
    });

    it("says the storage bound through its own outcome, with how much there is and how much room", async () => {
      mkdirSync(at("to", "0"));
      writeFileSync(join(tree(), "big"), "x".repeat(2000));
      const tooBig = JSON.parse((await run(["keep", "1000"])).printed);
      expect(tooBig).toMatchObject({ outcome: "too_big", bytes: 2000 });
      expect(tooBig.availableBytes).toBeGreaterThan(0);
    });
  });

  describe("sockets and named pipes among an app's files", () => {
    const REVIEWED = "leave-runtime-objects=0";
    beforeEach(() => {
      for (const side of ["from", "to"]) for (const place of ["0", "1"]) mkdirSync(at(side, place));
      mkdirSync(at("from", "0", "run"));
      writeFileSync(at("from", "0", "state.db"), "v1");
      execFileSync("mkfifo", [at("from", "0", "run", "health.sock")]);
      writeFileSync(at("from", "1", "other"), "kept whole");
    });

    it("stop a copy of a mount nobody reviewed, with nothing copied", async () => {
      const kept = await run(["keep", "10000"]);
      expect(kept.code).toBe(1);
      expect(JSON.parse(kept.printed).reason).toBe(
        "it holds a socket or a named pipe among its files, which a copy leaves out only once reviewed",
      );
      expect(readdirSync(at("to", "0"))).toEqual([]);
    });

    it("are left out of a reviewed mount alone, counted, with every file, folder and link beside them copied", async () => {
      symlinkSync("state.db", at("from", "0", "current"));
      const kept = await run(["keep", "10000", REVIEWED]);

      expect(kept.code).toBe(0);
      expect(JSON.parse(kept.printed)).toMatchObject({ outcome: "kept", runtimeObjects: 1 });
      expect(readFileSync(at("to", "0", "state.db"), "utf8")).toBe("v1");
      expect(readdirSync(at("to", "0")).toSorted()).toEqual(["current", "run", "state.db"]);
      expect(readdirSync(at("to", "0", "run"))).toEqual([]);
      expect(readFileSync(at("to", "1", "other"), "utf8")).toBe("kept whole");
      // A look at it while it runs finds nothing in the way either.
      expect(JSON.parse((await run(["survey", REVIEWED])).printed)).toMatchObject({ outcome: "clear" });

      // The review is for that mount alone: the same in another still stops the copy.
      execFileSync("mkfifo", [at("from", "1", "pipe")]);
      expect((await run(["keep", "10000", REVIEWED])).code).toBe(1);
      expect(JSON.parse((await run(["survey", REVIEWED])).printed)).toMatchObject({ outcome: "blocked", mount: 1 });
    });

    it("are passed over when the copy goes back: the files return, and a socket the stopped app left is gone", async () => {
      await run(["keep", "10000", REVIEWED]);
      // The new version changed its data, and left its own socket behind when it was stopped.
      writeFileSync(at("from", "0", "state.db"), "v2 migrated");
      const roots = { from: at("to"), to: at("from") };

      // Unreviewed, a put-back refuses rather than guess, and changes nothing.
      expect((await run(["restore"], roots)).code).toBe(1);
      expect(readFileSync(at("from", "0", "state.db"), "utf8")).toBe("v2 migrated");

      const back = await run(["restore", REVIEWED], roots);
      expect(back.code).toBe(0);
      expect(readFileSync(at("from", "0", "state.db"), "utf8")).toBe("v1");
      expect(readdirSync(at("from", "0", "run"))).toEqual([]);
      expect(readFileSync(at("from", "1", "other"), "utf8")).toBe("kept whole");
    });
  });

  it("leaves out a mount that is itself a socket, pipe or link, the host's plumbing, keeping the rest", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "state"), "old");
    execFileSync("mkfifo", [at("from", "1")]);
    mkdirSync(at("to", "1"));
    symlinkSync(at("from", "0", "state"), at("from", "2"));
    mkdirSync(at("to", "2"));

    const kept = await run(["keep", "10000"]);

    expect(kept.code).toBe(0);
    expect(JSON.parse(kept.printed).outcome).toBe("kept");
    expect(readFileSync(at("to", "0", "state"), "utf8")).toBe("old");
    expect(readdirSync(at("to", "1"))).toEqual([]);

    // Put back the other way round: the plumbing is passed over again, and the data comes back.
    writeFileSync(at("from", "0", "state"), "new");
    const back = await run(["restore"], { from: at("to"), to: at("from") });
    expect(back.code).toBe(0);
    expect(readFileSync(at("from", "0", "state"), "utf8")).toBe("old");
  });

  it("reads contents only to compare them on a restore, never to fill an empty checkpoint", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "state"), "old");
    writeFileSync(at("to", "0", "state"), "new");
    const tool = at("fake-recording");
    const calls = at("calls");
    writeFileSync(
      tool,
      `#!/bin/sh
case "$1" in
--version) printf 'rsync  version 3.4.1\nCapabilities: ACLs xattrs hardlinks hardlink-symlinks symtimes atimes\n';;
*) echo "$*" >> "${calls}";;
esac
`,
    );
    chmodSync(tool, 0o700);

    expect((await run(["keep", "10000"], undefined, tool)).code).toBe(0);
    const kept = readFileSync(calls, "utf8").trim().split("\n");
    expect(kept).toHaveLength(2);
    expect(kept.every((call) => !call.includes("--checksum"))).toBe(true);

    rmSync(calls);
    expect((await run(["restore"], undefined, tool)).code).toBe(0);
    expect(
      readFileSync(calls, "utf8")
        .trim()
        .split("\n")
        .every((call) => call.includes("--checksum")),
    ).toBe(true);
  });

  // An rsync that reads a file for its checksum without O_NOATIME (3.4.1 does so, 3.5.0 does not) moves the access time
  // of every file the check after a restore compares: the second name of a hard-linked file is looked at after the
  // first was read. The helper mounts what was kept read-only; here nothing is, so the copy's own reading moves the
  // kept access times as well.
  it("counts hard-linked data last read long ago as put back", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "first"), "original");
    linkSync(at("from", "0", "first"), at("from", "0", "second"));
    utimesSync(at("from", "0", "first"), KEPT_AT, KEPT_AT);
    expect((await run(["keep", "10000"])).code).toBe(0);
    expect(lstatSync(at("to", "0", "second")).atime).toEqual(KEPT_AT);

    const back = await run(["restore"], { from: at("to"), to: at("from") });

    expect(JSON.parse(back.printed)).toMatchObject({ outcome: "restored", reason: null });
    expect(lstatSync(at("from", "0", "first")).ino).toBe(lstatSync(at("from", "0", "second")).ino);
    expect(lstatSync(at("from", "0", "second")).mtime).toEqual(KEPT_AT);
    expect(readFileSync(at("from", "0", "second"), "utf8")).toBe("original");
  });

  it("sets access times with the copy and leaves them out of the check after it", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "state"), "old");
    const tool = at("fake-recording");
    const calls = at("calls");
    writeFileSync(
      tool,
      `#!/bin/sh
case "$1" in
--version) printf 'rsync  version 3.4.1\nCapabilities: ACLs xattrs hardlinks hardlink-symlinks symtimes atimes\n';;
*) echo "$*" >> "${calls}";;
esac
`,
    );
    chmodSync(tool, 0o700);

    expect((await run(["keep", "10000"], undefined, tool)).code).toBe(0);
    expect((await run(["restore"], undefined, tool)).code).toBe(0);

    const made = readFileSync(calls, "utf8").trim().split("\n");
    const checks = made.filter((call) => call.includes("--dry-run"));
    const copies = made.filter((call) => !call.includes("--dry-run"));
    expect(checks).toHaveLength(2);
    expect(copies).toHaveLength(2);
    expect(copies.every((call) => call.includes("--atimes"))).toBe(true);
    expect(checks.some((call) => call.includes("--atimes"))).toBe(false);
  });

  it("treats tool warnings and verification differences as failures without printing their private diagnostics", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "state"), "old");
    for (const mode of ["warning", "difference"]) {
      const tool = at(`fake-${mode}`);
      writeFileSync(
        tool,
        `#!/bin/sh
case "$1" in
--version) printf 'rsync  version 3.4.1\nCapabilities: ACLs xattrs hardlinks hardlink-symlinks symtimes atimes\n';;
*) ${mode === "warning" ? "printf 'private-file-secret' >&2" : "printf 'different'"};;
esac
`,
      );
      chmodSync(tool, 0o700);
      const result = await run(["keep", "10000"], undefined, tool);
      expect(result.code).toBe(1);
      expect(result.printed).not.toContain("private-file-secret");
      expect(JSON.parse(result.printed).fidelity).toBeUndefined();
    }
  });

  // A stand-in rsync: it answers --version as rsync does, then runs `copying` for the copy and `checking` for the check.
  function fakeCopier(name: string, copying: string, checking = "") {
    const tool = at(name);
    writeFileSync(
      tool,
      `#!/bin/sh
case "$1" in
--version) printf 'rsync  version 3.4.1\nCapabilities: ACLs xattrs hardlinks hardlink-symlinks symtimes atimes\n';;
esac
for word in "$@"; do [ "$word" = "--dry-run" ] && { ${checking || ":"}; exit 0; }; done
[ "$1" = "--version" ] || { ${copying || ":"}; }
`,
    );
    chmodSync(tool, 0o700);
    return tool;
  }

  async function keptWith(tool: string) {
    mkdirSync(at("from", "0"), { recursive: true });
    mkdirSync(at("to", "0"), { recursive: true });
    writeFileSync(at("from", "0", "state"), "old");
    const result = await run(["keep", "10000"], undefined, tool);
    expect(result.code).toBe(1);
    expect(result.printed).not.toContain("private-file-secret");
    return JSON.parse(result.printed).reason as string;
  }

  it("says how the copy stopped and what its errors were, in its own words, never in rsync's", async () => {
    const failing = fakeCopier(
      "fake-partial",
      `printf 'rsync: [receiver] set_acl: sys_acl_set_file(private-file-secret, ACL_TYPE_ACCESS): Operation not supported (95)\\n' >&2
printf 'rsync: [sender] send_files failed to open "/from/0/private-file-secret (28)": Permission denied (13)\\n' >&2
printf 'rsync: [receiver] write failed on "/to/0/private-file-secret": Some made-up error (199)\\n' >&2
printf 'rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1338) [sender=3.4.1]\\n' >&2
exit 23`,
    );
    expect(await keptWith(failing)).toBe(
      "the copy failed: some files or their attributes could not be copied (rsync code 23), its errors saying operation not supported, permission denied",
    );

    expect(await keptWith(fakeCopier("fake-vanished", "exit 24"))).toBe(
      "the copy failed: files vanished while it copied (rsync code 24)",
    );
    expect(await keptWith(fakeCopier("fake-odd-exit", "exit 99"))).toBe(
      "the copy failed: rsync stopped (rsync code 99)",
    );
    expect(
      await keptWith(
        fakeCopier(
          "fake-talkative",
          "i=0; while [ $i -lt 1100 ]; do printf '%064d\\n' 0 >&2; i=$((i+1)); done; exit 23",
        ),
      ),
    ).toBe("the copy failed: it printed more than 64 KB");
    expect(await keptWith(fakeCopier("fake-killed", "kill -KILL $$"))).toBe(
      "the copy failed: it was killed by SIGKILL, as running out of memory does",
    );
    expect(
      await keptWith(fakeCopier("fake-warning", "printf 'private-file-secret: No space left on device (28)\\n' >&2")),
    ).toBe("the copy failed: it printed warnings, its errors saying no space left on device");
  });

  it("names a real rsync's failure by its code and error, never by the file", async (context) => {
    if (process.getuid?.() === 0) context.skip("Root reads any file, so none here is unreadable to it.");
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "private-file-secret"), "kept from everyone");
    chmodSync(at("from", "0", "private-file-secret"), 0o000);
    const result = await run(["keep", "10000"]);
    expect(result.code).toBe(1);
    expect(result.printed).not.toContain("private-file-secret");
    expect(JSON.parse(result.printed).reason).toBe(
      "the copy failed: some files or their attributes could not be copied (rsync code 23), its errors saying permission denied",
    );
  });

  it("says a folder the file system will not open by its code, never by its path", async (context) => {
    if (process.getuid?.() === 0) context.skip("Root opens any folder, so none here is closed to it.");
    mkdirSync(at("from", "0", "private-folder-secret"), { recursive: true });
    mkdirSync(at("to", "0"));
    chmodSync(at("from", "0", "private-folder-secret"), 0o000);

    const looked = await run(["survey"]);
    expect(JSON.parse(looked.printed)).toMatchObject({
      outcome: "blocked",
      reason: "the file system would not let some of it be read (EACCES)",
      mount: 0,
    });
    const kept = await run(["keep", "10000"]);
    expect(JSON.parse(kept.printed).reason).toBe("the file system would not let some of it be read (EACCES)");
    for (const said of [looked.printed, kept.printed]) {
      expect(said).not.toContain("private-folder-secret");
      expect(said).not.toContain(root);
    }
  });

  it("says what the check after the copy found still different, by kind and count, without a name", async () => {
    const differing = fakeCopier(
      "fake-differs",
      "",
      `printf '.f......u..\\n.d..t...u..\\n>f+++++++++\\n*deleting  \\n.f....og...\\nprivate-file-secret\\n'`,
    );
    expect(await keptWith(differing)).toBe(
      "the copy did not match its data: 4 entries differ in modification time, owner, group, access time; 1 entry is missing from the copy; 1 entry is only in the copy",
    );
    expect(await keptWith(fakeCopier("fake-one-difference", "", "printf '.f.......a.\\n'"))).toBe(
      "the copy did not match its data: 1 entry differs in ACLs",
    );
  });

  // Access times aside, the check is the one it was: a real rsync makes both runs, and a file appears between them.
  it("still calls hard-linked data different when a file appeared after the copy put it back", async () => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "first"), "original");
    linkSync(at("from", "0", "first"), at("from", "0", "second"));
    expect((await run(["keep", "10000"])).code).toBe(0);
    const meddling = fakeCopier(
      "meddling-rsync",
      `${REAL_RSYNC} "$@" || exit $?; for last; do :; done; : > "$last"appeared`,
      `${REAL_RSYNC} "$@"`,
    );

    const back = await run(["restore"], { from: at("to"), to: at("from") }, meddling);

    expect(back.code).toBe(1);
    expect(JSON.parse(back.printed)).toMatchObject({
      outcome: "failed",
      reason: "the copy did not match its data: 1 entry differs in modification time; 1 entry is only in the copy",
    });
  });

  it("round-trips file/root xattrs and ACLs and removes metadata added by the replacement", async (context) => {
    mkdirSync(at("from", "0"));
    mkdirSync(at("to", "0"));
    writeFileSync(at("from", "0", "state"), "old");
    const py = (code: string, ...args: string[]) =>
      execFileSync("python3", ["-c", code, ...args], { encoding: "utf8" }).trim();
    const attributes = (path: string) =>
      JSON.parse(
        py(
          "import os,sys,json; print(json.dumps({k:os.getxattr(sys.argv[1],k).hex() for k in os.listxattr(sys.argv[1])}))",
          path,
        ),
      );
    const acl = (path: string) =>
      execFileSync("getfacl", ["--omit-header", "--numeric", "--absolute-names", path], { encoding: "utf8" });
    try {
      py("import os,sys; os.setxattr(sys.argv[1],'user.autoheal',b'old')", at("from", "0"));
      py("import os,sys; os.setxattr(sys.argv[1],'user.binary',bytes([0,255,10]))", at("from", "0", "state"));
      execFileSync("setfacl", ["-m", "u:12345:r-x,d:u:12345:r-x", at("from", "0")]);
      execFileSync("setfacl", ["-m", "u::r--,u:12345:r--,g::---,m::r--,o::---", at("from", "0", "state")]);
    } catch (error) {
      context.skip(`xattr/ACL fixture unavailable on this filesystem or test host: ${String(error)}`);
    }
    const rootAttrs = attributes(at("from", "0"));
    const fileAttrs = attributes(at("from", "0", "state"));
    const rootACL = acl(at("from", "0"));
    const fileACL = acl(at("from", "0", "state"));
    expect((await run(["keep", "10000"])).code).toBe(0);
    expect(attributes(at("to", "0"))).toEqual(rootAttrs);
    expect(attributes(at("to", "0", "state"))).toEqual(fileAttrs);
    chmodSync(at("from", "0", "state"), 0o600);
    for (const path of [at("from", "0"), at("from", "0", "state")])
      py("import os,sys; os.setxattr(sys.argv[1],'user.added',b'new')", path);
    execFileSync("setfacl", ["-b", at("from", "0", "state")]);
    execFileSync("setfacl", ["-k", at("from", "0")]);
    chmodSync(at("from", "0", "state"), 0o600);
    writeFileSync(at("from", "0", "state"), "new");
    expect((await run(["restore"], { from: at("to"), to: at("from") })).code).toBe(0);
    expect(attributes(at("from", "0"))).toEqual(rootAttrs);
    expect(attributes(at("from", "0", "state"))).toEqual(fileAttrs);
    expect(acl(at("from", "0"))).toBe(rootACL);
    expect(acl(at("from", "0", "state"))).toBe(fileACL);
    expect(readFileSync(at("from", "0", "state"), "utf8")).toBe("old");
    if (process.getuid?.() !== 0) {
      expect(() => writeFileSync(at("from", "0", "state"), "denied")).toThrow(
        expect.objectContaining({ code: "EACCES" }),
      );
    } else {
      execFileSync(
        "python3",
        [
          "-c",
          "import os; os.setgroups([]); os.setgid(12345); os.setuid(12345); assert open('state').read() == 'old';\ntry: open('state','w'); raise AssertionError('write was allowed')\nexcept PermissionError: pass",
        ],
        { cwd: at("from", "0") },
      );
    }
  });

  it("removes extra xattrs on a single-file mount without replacing its inode", async (context) => {
    writeFileSync(at("from", "0"), "old");
    mkdirSync(at("to", "0"));
    const py = (code: string, path: string) => execFileSync("python3", ["-c", code, path], { encoding: "utf8" }).trim();
    try {
      py("import os,sys; os.setxattr(sys.argv[1],'user.old',b'original')", at("from", "0"));
    } catch (error) {
      context.skip(`xattr fixture unavailable: ${String(error)}`);
    }
    expect((await run(["keep", "10000"])).code).toBe(0);
    const inode = lstatSync(at("from", "0")).ino;
    py("import os,sys; os.setxattr(sys.argv[1],'user.added',b'new')", at("from", "0"));
    writeFileSync(at("from", "0"), "new");
    expect((await run(["restore"], { from: at("to"), to: at("from") })).code).toBe(0);
    expect(lstatSync(at("from", "0")).ino).toBe(inode);
    expect(readFileSync(at("from", "0"), "utf8")).toBe("old");
    expect(py("import os,sys,json; print(json.dumps(os.listxattr(sys.argv[1])))", at("from", "0"))).toBe(
      '["user.old"]',
    );
    expect(py("import os,sys; print(os.getxattr(sys.argv[1],'user.old').decode())", at("from", "0"))).toBe("original");
  });

  it("says how to use it, and fails when the mounts do not pair up", async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(["keep", "lots"])).printed).toContain(
      "Usage: main.js volume-copy keep <limit in bytes> | restore",
    );
    mkdirSync(at("from", "0"));
    mkdirSync(at("from", "1"));
    mkdirSync(at("to", "0"));
    const { code, printed } = await run(["keep", "100"]);
    expect(code).toBe(1);
    expect(JSON.parse(printed)).toMatchObject({
      outcome: "failed",
      reason: "the mounts to copy from and to do not pair up",
    });
  });
});
