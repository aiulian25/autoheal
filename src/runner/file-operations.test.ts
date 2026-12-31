import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it } from "vitest";
import {
  FILE_CONTENT_LIMIT_BYTES,
  FILE_ERRORS,
  FILE_LISTINGS,
  FILE_OPERATION,
  GO_FILE_MODE,
  TAR,
  type FileOperation,
} from "../shared/constants.js";
import type { FileEntry, FileRequest } from "../shared/protocol.js";
import type { CommandResult, PathStat } from "./docker-client.js";
import { FileOperations, parseListing } from "./file-operations.js";
import type { ContainerDetails } from "./incident-report.js";
import { readFirstEntry } from "./tar.js";

// `ls -la /t/ /dev/null` in alpine:3.20 (BusyBox) and in Debian (GNU coreutils), as captured on 24 October.
const BUSYBOX = `crw-rw-rw-    1 root     root        1,   3 Oct 24 13:13 /dev/null

/t/:
total 16
drwxr-xr-x    3 root     root          4096 Oct 24 13:13 .
drwxr-xr-x    1 root     root          4096 Oct 24 13:13 ..
lrwxrwxrwx    1 root     root            13 Oct 24 13:13 link -> /etc/hostname
drwxr-xr-x    2 root     root          4096 Oct 24 13:13 sub
-rw-r--r--    1 root     root             3 Oct 24 13:13 with space.txt
`;
const GNU = `drwxr-xr-x 3 root root 4096 Oct 24 13:13 .
drwxr-xr-x 1 root root 4096 Oct 24 13:13 ..
lrwxrwxrwx 1 root root   13 Oct 24 13:13 link -> /etc/hostname
-rw-r--r-- 1 www-data www-data    0 Jan  2  2023 old
drwxr-xr-x 2 root root 4096 Oct 24 13:13 sub
`;

// What a name can hold after a line break to pass for an entry of its own.
const FORGED = "-rw-r--r-- 1 root root 5 Oct 24 13:13 forged";
// One folder of awkward names as GNU coreutils 9.4 prints it for `ls -lab`, and as BusyBox 1.36.1 does for `ls -la`,
// both captured on 12 December: a name ending in "->", one holding an arrow, a line break, a tab, a backslash.
const AWKWARD_ESCAPED = [
  "total 8",
  "drwx------ 2 alex alex 4096 Dec 12 06:30 .",
  "drwx------ 9 alex alex 4096 Dec 12 06:21 ..",
  String.raw`-rw-rw-r-- 1 alex alex    0 Dec 12 06:30 M\303\274ller\ \303\244.txt`,
  String.raw`lrwxrwxrwx 1 alex alex    1 Dec 12 06:30 a\ -> -> b`,
  String.raw`lrwxrwxrwx 1 alex alex   13 Dec 12 06:21 a\ ->\ b -> /etc/hostname`,
  String.raw`-rw-rw-r-- 1 alex alex    0 Dec 12 06:30 back\\slash`,
  String.raw`lrwxrwxrwx 1 alex alex   10 Dec 12 06:30 plain\ link -> with\ space`,
  String.raw`-rw-rw-r-- 1 alex alex    0 Dec 12 06:21 tab\there`,
  String.raw`-rw-rw-r-- 1 alex alex    0 Dec 12 06:33 trailing\ space\ `,
  String.raw`-rw-rw-r-- 1 alex alex    0 Dec 12 06:21 two\n-rw-r--r--\ 1\ root\ root\ 5\ Oct\ 24\ 13:13\ forged`,
  "",
].join("\n");
const AWKWARD_PLAIN = [
  "total 8",
  "drwx------    2 alex     alex          4096 Dec 12 06:30 .",
  "drwx------    9 alex     alex          4096 Dec 12 06:21 ..",
  "lrwxrwxrwx    1 alex     alex             1 Dec 12 06:30 a -> -> b",
  "lrwxrwxrwx    1 alex     alex            13 Dec 12 06:21 a -> b -> /etc/hostname",
  String.raw`-rw-rw-r--    1 alex     alex             0 Dec 12 06:30 back\slash`,
  "lrwxrwxrwx    1 alex     alex            10 Dec 12 06:30 plain link -> with space",
  "-rw-rw-r--    1 alex     alex             0 Dec 12 06:21 tab?here",
  "-rw-rw-r--    1 alex     alex             0 Dec 12 06:21 two?-rw-r--r-- 1 root root 5 Oct 24 13:13 forged",
  "",
].join("\n");
const kindNameAndTarget = (entry: FileEntry) => [entry.kind, entry.name, entry.linkTarget];
const GNU_LS = "GNU coreutils";
// A listing asked with -b, which GNU's ls takes and BusyBox's does not.
const asksForEscapes = (command: string[]) => command[1]!.endsWith("b");

interface FakeNode {
  kind: "file" | "folder" | "link";
  mode: number;
  uid: number;
  gid: number;
  content?: Buffer;
  target?: string;
}

// Past the seven octal digits a tar header's owner fields hold.
const FAR_OWNER = { uid: 1_000_650_000, gid: 3_000_000_000 };
const TYPES = { file: TAR.types.file, folder: TAR.types.folder, link: TAR.types.link } as const;
const KIND_BITS = { file: 0, folder: GO_FILE_MODE.folder, link: GO_FILE_MODE.link } as const;

/** A running container's files in memory, behind the Docker calls the operations make. */
class FakeContainer {
  readonly nodes = new Map<string, FakeNode>();
  readonly commands: string[][] = [];
  answer: (command: string[]) => CommandResult = () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false });

  readonly docker = {
    inspect: async () => ({ State: { Status: "running" } }) as ContainerDetails,
    runCommand: async (_reference: string, command: readonly string[]) => {
      this.commands.push([...command]);
      return this.answer([...command]);
    },
    pathStat: async (_reference: string, path: string): Promise<PathStat | null> => {
      const node = this.nodes.get(path);
      return node === undefined
        ? null
        : {
            name: path,
            size: node.content?.length ?? 0,
            mode: KIND_BITS[node.kind] + node.mode,
            linkTarget: node.target ?? "",
          };
    },
    readEntry: async (_reference: string, path: string, limitBytes: number) => {
      const node = this.nodes.get(path);
      if (node === undefined) {
        return null;
      }
      const size = node.content?.length ?? 0;
      const header = {
        name: path,
        type: TYPES[node.kind],
        mode: node.mode,
        uid: node.uid,
        gid: node.gid,
        size,
        linkName: "",
      };
      return { header, content: node.kind === "file" && size <= limitBytes ? node.content! : null };
    },
    putArchive: async (_reference: string, folder: string, archive: Buffer) => {
      const entry = (await readFirstEntry(Readable.from([archive]), archive.length))!;
      const kind = entry.header.type === TAR.types.folder ? "folder" : "file";
      const { mode, uid, gid } = entry.header;
      const path = `${folder === "/" ? "" : folder}/${entry.header.name}`;
      this.nodes.set(path, { kind, mode, uid, gid, ...(kind === "file" ? { content: entry.content! } : {}) });
    },
  };
}

const request = (operation: FileOperation, path: string, fields: Partial<FileRequest> = {}): FileRequest => ({
  id: "r1",
  containerName: "paperless",
  operation,
  path,
  to: null,
  content: null,
  requestedBy: "admin",
  ...fields,
});

const base64 = (text: string) => Buffer.from(text).toString("base64");

describe("a container's files", () => {
  let container: FakeContainer;
  let files: FileOperations;

  beforeEach(() => {
    container = new FakeContainer();
    container.nodes.set("/srv", { kind: "folder", mode: 0o755, uid: 33, gid: 33 });
    container.nodes.set("/srv/app.env", { kind: "file", mode: 0o640, uid: 33, gid: 34, content: Buffer.from("A=1\n") });
    container.nodes.set("/srv/current", { kind: "link", mode: 0o777, uid: 0, gid: 0, target: "app.env" });
    const settings = {
      containerAccess: true,
      dryRun: false,
      protectedContainers: new Set<string>(),
      selfContainerName: "runner",
    };
    files = new FileOperations({ docker: container.docker, settings });
  });

  it("reads ls as BusyBox and GNU print it: kinds, links, names with spaces, dates as printed", () => {
    expect(parseListing(BUSYBOX, FILE_LISTINGS.plain)).toEqual([
      {
        name: "/dev/null",
        kind: "other",
        size: 0,
        mode: "crw-rw-rw-",
        owner: "root",
        group: "root",
        modified: "Oct 24 13:13",
        linkTarget: null,
      },
      {
        name: "link",
        kind: "link",
        size: 13,
        mode: "lrwxrwxrwx",
        owner: "root",
        group: "root",
        modified: "Oct 24 13:13",
        linkTarget: "/etc/hostname",
      },
      {
        name: "sub",
        kind: "folder",
        size: 4096,
        mode: "drwxr-xr-x",
        owner: "root",
        group: "root",
        modified: "Oct 24 13:13",
        linkTarget: null,
      },
      {
        name: "with space.txt",
        kind: "file",
        size: 3,
        mode: "-rw-r--r--",
        owner: "root",
        group: "root",
        modified: "Oct 24 13:13",
        linkTarget: null,
      },
    ]);
    expect(parseListing(GNU, FILE_LISTINGS.escaped).map((entry) => [entry.name, entry.owner, entry.modified])).toEqual([
      ["link", "root", "Oct 24 13:13"],
      ["old", "www-data", "Jan 2 2023"],
      ["sub", "root", "Oct 24 13:13"],
    ]);
  });

  it("reads back the names GNU's ls escapes: letters outside ASCII, a backslash, a link's arrow told from a name's", () => {
    expect(parseListing(AWKWARD_ESCAPED, FILE_LISTINGS.escaped).map(kindNameAndTarget)).toEqual([
      ["file", "Müller ä.txt", null],
      ["link", "a ->", "b"],
      ["link", "a -> b", "/etc/hostname"],
      ["file", "back\\slash", null],
      ["link", "plain link", "with space"],
      ["file", "tab?here", null],
      ["file", "trailing space ", null],
      ["file", `two?${FORGED}`, null],
    ]);
  });

  it("reads back, as they are, the names this machine's own ls writes for a folder of awkward ones", (context) => {
    const version = spawnSync("ls", ["--version"], { encoding: "utf8" }).stdout ?? "";
    if (!version.includes(GNU_LS)) context.skip("This machine's ls is not GNU's, whose escapes this reads back.");
    const folder = mkdtempSync(join(tmpdir(), "autoheal-listing-"));
    try {
      for (const name of ["Müller ä.txt", "back\\slash", "trailing space ", `two\n${FORGED}`]) {
        writeFileSync(join(folder, name), "");
      }
      symlinkSync("/etc/hostname", join(folder, "a -> b"));

      const [program, ...options] = FILE_LISTINGS.escaped.list;
      const printed = execFileSync(program, [...options, `${folder}/`], {
        encoding: "utf8",
        env: { PATH: process.env["PATH"], LC_ALL: "C" },
      });

      expect(parseListing(printed, FILE_LISTINGS.escaped).map(kindNameAndTarget)).toEqual([
        ["file", "Müller ä.txt", null],
        ["link", "a -> b", "/etc/hostname"],
        ["file", "back\\slash", null],
        ["file", "trailing space ", null],
        ["file", `two?${FORGED}`, null],
      ]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("lists a link whole, as nothing that opens, where its line printed plainly can be cut at more than one arrow", () => {
    expect(parseListing(AWKWARD_PLAIN, FILE_LISTINGS.plain).map(kindNameAndTarget)).toEqual([
      ["other", "a -> -> b", null],
      ["other", "a -> b -> /etc/hostname", null],
      ["file", "back\\slash", null],
      ["link", "plain link", "with space"],
      ["file", "tab?here", null],
      ["file", `two?${FORGED}`, null],
    ]);
  });

  it("lists a folder with ls, through a link to one, and says when the container has no ls", async () => {
    // Followed, the link turns out to lead to a file: it is shown as one, its target beside it.
    const followed = GNU.replace(
      "lrwxrwxrwx 1 root root   13 Oct 24 13:13 link -> /etc/hostname",
      "-rw-r--r-- 1 root root 6 Oct 24 13:13 link",
    );
    container.answer = (command) => ({
      exitCode: 0,
      stdout: command.includes("-laLb") ? followed : GNU,
      stderr: "",
      truncated: false,
    });
    const listed = await files.answer(request(FILE_OPERATION.list, "/srv"));
    expect(listed.entries!.map((entry) => [entry.name, entry.kind, entry.linkTarget])).toEqual([
      ["link", "file", "/etc/hostname"],
      ["old", "file", null],
      ["sub", "folder", null],
    ]);
    expect(container.commands).toEqual([
      ["ls", "-lab", "/srv/"],
      ["ls", "-laLb", "/srv/"],
    ]);

    container.answer = () => ({
      exitCode: 2,
      stdout: "",
      stderr: "ls: /nope/: No such file or directory\n",
      truncated: false,
    });
    expect((await files.answer(request(FILE_OPERATION.list, "/nope"))).error).toBe(
      "ls: /nope/: No such file or directory",
    );
    container.answer = () => ({ exitCode: 127, stdout: "", stderr: "exec: ls: not found", truncated: false });
    expect((await files.answer(request(FILE_OPERATION.list, "/"))).error).toBe(
      "This container has no ls, so its folders can't be listed here.",
    );
  });

  it("lists a name that holds a line break as one entry, never as a second one made of what follows the break", async () => {
    // GNU's ls prints such a name as it is unless told not to: the rest of it then reads as a line of its own.
    const asItIs = `${GNU}-rw-r--r-- 1 www-data www-data 0 Oct 24 13:13 two\n${FORGED}\n`;
    const escaped = `${GNU}-rw-r--r-- 1 www-data www-data 0 Oct 24 13:13 two\\n${FORGED.replaceAll(" ", "\\ ")}\n`;
    container.answer = (command) => ({
      exitCode: 0,
      stdout: asksForEscapes(command) ? escaped : asItIs,
      stderr: "",
      truncated: false,
    });

    const listed = await files.answer(request(FILE_OPERATION.list, "/srv"));

    expect(listed.entries!.map(({ name }) => name)).toEqual(["link", "old", "sub", `two?${FORGED}`]);
  });

  it("lists plainly where ls does not take that option, as BusyBox's, which hides such characters by itself", async () => {
    const refused = "ls: invalid option -- 'b'\nBusyBox v1.36.1 multi-call binary.\n";
    container.answer = (command) =>
      asksForEscapes(command)
        ? { exitCode: 1, stdout: "", stderr: refused, truncated: false }
        : { exitCode: 0, stdout: BUSYBOX, stderr: "", truncated: false };

    const listed = await files.answer(request(FILE_OPERATION.list, "/t"));

    expect(listed.entries!.map(({ name }) => name)).toEqual(["/dev/null", "link", "sub", "with space.txt"]);
    expect(container.commands).toEqual([
      ["ls", "-lab", "/t/"],
      ["ls", "-la", "/t/"],
      ["ls", "-laL", "/t/"],
    ]);
  });

  it("reads a file, through a link too, but not a folder, and nothing past the limit", async () => {
    expect((await files.answer(request(FILE_OPERATION.read, "/srv/app.env"))).content).toBe(base64("A=1\n"));
    expect((await files.answer(request(FILE_OPERATION.read, "/srv/current"))).content).toBe(base64("A=1\n"));
    expect((await files.answer(request(FILE_OPERATION.read, "/srv"))).error).toBe("/srv is a folder.");
    expect((await files.answer(request(FILE_OPERATION.read, "/srv/gone"))).error).toBe("/srv/gone is not there.");
    container.nodes.set("/srv/huge", {
      kind: "file",
      mode: 0o644,
      uid: 0,
      gid: 0,
      content: Buffer.alloc(FILE_CONTENT_LIMIT_BYTES + 1),
    });
    expect((await files.answer(request(FILE_OPERATION.read, "/srv/huge"))).error).toMatch(/bigger than 8 MB/u);
  });

  it("writes a file keeping its owner and mode, through a link where it leads, and a new one as its folder's", async () => {
    await files.answer(request(FILE_OPERATION.write, "/srv/current", { content: base64("A=2\n") }));
    expect(container.nodes.get("/srv/app.env")).toEqual({
      kind: "file",
      mode: 0o640,
      uid: 33,
      gid: 34,
      content: Buffer.from("A=2\n"),
    });
    expect(container.nodes.get("/srv/current")!.kind).toBe("link");

    await files.answer(request(FILE_OPERATION.write, "/srv/new.txt", { content: base64("hello") }));
    expect(container.nodes.get("/srv/new.txt")).toMatchObject({ mode: 0o644, uid: 33, gid: 33 });
    expect((await files.answer(request(FILE_OPERATION.write, "/srv", { content: base64("x") }))).error).toBe(
      "/srv is a folder.",
    );
    expect((await files.answer(request(FILE_OPERATION.write, "/gone/x", { content: base64("x") }))).error).toBe(
      "/gone is not there.",
    );
  });

  it("asked to replace nothing, writes a new file and leaves one that is there as it is", async () => {
    const before = container.nodes.get("/srv/app.env");
    const refused = await files.answer(request(FILE_OPERATION.create, "/srv/app.env", { content: base64("A=9\n") }));
    expect(refused.error).toBe("/srv/app.env is already there.");
    expect(container.nodes.get("/srv/app.env")).toEqual(before);
    // Through a link too: what it leads to is what would be replaced.
    expect((await files.answer(request(FILE_OPERATION.create, "/srv/current", { content: base64("x") }))).error).toBe(
      "/srv/current is already there.",
    );
    expect(container.nodes.get("/srv/app.env")).toEqual(before);

    expect(
      (await files.answer(request(FILE_OPERATION.create, "/srv/new.txt", { content: base64("hello") }))).error,
    ).toBeNull();
    expect(container.nodes.get("/srv/new.txt")).toMatchObject({ mode: 0o644, uid: 33, gid: 33 });
  });

  it("keeps an owner whose numbers are past what a plain tar header holds, for a file and for a folder", async () => {
    container.nodes.set("/srv", { kind: "folder", mode: 0o755, ...FAR_OWNER });
    container.nodes.set("/srv/app.env", { kind: "file", mode: 0o640, ...FAR_OWNER, content: Buffer.from("A=1\n") });

    await files.answer(request(FILE_OPERATION.write, "/srv/app.env", { content: base64("A=2\n") }));
    await files.answer(request(FILE_OPERATION.makeFolder, "/srv/cache"));

    expect(container.nodes.get("/srv/app.env")).toMatchObject({ ...FAR_OWNER, content: Buffer.from("A=2\n") });
    expect(container.nodes.get("/srv/cache")).toMatchObject({ kind: "folder", ...FAR_OWNER });
  });

  it("writes nothing where Docker did not say who owns it: the file would have changed hands", async () => {
    const unread = { uid: Number.NaN, gid: 33 };
    container.nodes.set("/srv/app.env", { kind: "file", mode: 0o640, ...unread, content: Buffer.from("A=1\n") });
    container.nodes.set("/data", { kind: "folder", mode: 0o755, ...unread });

    const written = await files.answer(request(FILE_OPERATION.write, "/srv/app.env", { content: base64("A=2\n") }));
    const added = await files.answer(request(FILE_OPERATION.write, "/data/new.txt", { content: base64("x") }));
    const made = await files.answer(request(FILE_OPERATION.makeFolder, "/data/cache"));

    expect(written.error).toBe(FILE_ERRORS.ownerUnread("/srv/app.env"));
    expect(added.error).toBe(FILE_ERRORS.ownerUnread("/data"));
    expect(made.error).toBe(FILE_ERRORS.ownerUnread("/data"));
    expect(container.nodes.get("/srv/app.env")!.content).toEqual(Buffer.from("A=1\n"));
    expect(container.nodes.has("/data/new.txt")).toBe(false);
    expect(container.nodes.has("/data/cache")).toBe(false);
  });

  it("makes a folder as its parent's, renames without replacing, and removes", async () => {
    await files.answer(request(FILE_OPERATION.makeFolder, "/srv/cache"));
    expect(container.nodes.get("/srv/cache")).toEqual({ kind: "folder", mode: 0o755, uid: 33, gid: 33 });
    expect((await files.answer(request(FILE_OPERATION.makeFolder, "/srv/cache"))).error).toBe(
      "/srv/cache is already there.",
    );

    expect((await files.answer(request(FILE_OPERATION.rename, "/srv/cache", { to: "/srv/app.env" }))).error).toBe(
      "/srv/app.env is already there.",
    );
    await files.answer(request(FILE_OPERATION.rename, "/srv/cache", { to: "/srv/store" }));
    container.answer = () => ({
      exitCode: 1,
      stdout: "",
      stderr: "rm: can't remove '/srv/x': Permission denied\n",
      truncated: false,
    });
    expect((await files.answer(request(FILE_OPERATION.remove, "/srv/x"))).error).toBe(
      "rm failed: rm: can't remove '/srv/x': Permission denied",
    );
    expect(container.commands).toEqual([
      ["mv", "/srv/cache", "/srv/store"],
      ["rm", "-rf", "/srv/x"],
    ]);
  });

  it("reaches nothing its host does not allow", async () => {
    const settings = {
      containerAccess: false,
      dryRun: false,
      protectedContainers: new Set<string>(),
      selfContainerName: "runner",
    };
    const refused = new FileOperations({ docker: container.docker, settings });
    expect((await refused.answer(request(FILE_OPERATION.read, "/srv/app.env"))).error).toBe(
      "Refused: this host's CONTAINER_ACCESS is not on.",
    );
    expect(container.commands).toEqual([]);
  });
});
