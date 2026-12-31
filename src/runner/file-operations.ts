import {
  DELEGATED_WORK_REFUSAL,
  FILE_COMMANDS,
  FILE_CONTENT_LIMIT_BYTES,
  FILE_ENTRIES_LIMIT,
  FILE_ERRORS,
  FILE_FIELD_CHARACTERS,
  FILE_KIND,
  FILE_LISTING_LIMIT_BYTES,
  FILE_LISTINGS,
  FILE_NAME_HIDDEN_CHARACTER,
  FILE_OPERATION,
  GO_FILE_MODE,
  NEW_FILE_MODE,
  NEW_FOLDER_MODE,
  RUNNER_MESSAGES,
  TAR,
  type FileKind,
  type FileListing,
  type FileOperation,
} from "../shared/constants.js";
import { describeError } from "../shared/errors.js";
import { log } from "../shared/log.js";
import type { FileAnswer, FileEntry, FileRequest } from "../shared/protocol.js";
import { containerAccessRefusal, type ContainerAccessSettings } from "./container-access-guard.js";
import type { CommandResult, DockerClient } from "./docker-client.js";
import { hasReadableOwner, singleEntryArchive } from "./tar.js";

export interface FileOperationsDependencies {
  docker: Pick<DockerClient, "inspect" | "runCommand" | "pathStat" | "readEntry" | "putArchive">;
  settings: ContainerAccessSettings;
}

// One line of `ls -la` in C's words: kind and permissions, links, owner, group, size (or a device's numbers),
// the date as ls prints it (a time this year, a year before), and the name, with "-> target" for a link.
const LISTING_LINE =
  /^([-dlcbpsD?])([-rwxsStT]{9})\S*\s+\d+\s+(\S+)\s+(\S+)\s+(?:(\d+)|\d+,\s*\d+)\s+([A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{1,2}:\d{2}|\d{4}))\s(.*)$/u;
const KINDS: Record<string, FileKind> = { "-": FILE_KIND.file, d: FILE_KIND.folder, l: FILE_KIND.link };
const LINK_ARROW = " -> ";
// A name as `ls -b` wrote it, up to the first arrow that stands bare: a space in the name itself has a backslash.
const ESCAPED_NAME_BEFORE_ARROW = /^((?:\\.|[^\\])*?) -> /su;
// What `ls -b` writes for a character it will not print: C's letters, up to three octal digits for any other byte,
// and a backslash before a space or a backslash, which then stand for themselves.
const ESCAPE = /\\(?:([0-7]{1,3})|(.))/gsu;
const ESCAPE_LETTERS: Record<string, string> = { a: "\u0007", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/gu;
const OWN_ENTRIES = new Set([".", ".."]);
// A command the container does not have: "not found" (127), or found but not runnable (126).
const MISSING_COMMAND_EXIT_CODES = new Set([126, 127]);
const ENOUGH_LINK_HOPS = 8;

const answered = (fields: Partial<FileAnswer>): FileAnswer => ({
  error: null,
  entries: null,
  truncated: false,
  content: null,
  ...fields,
});
const failed = (error: string) => answered({ error });
const done = () => answered({});
const field = (text: string) => text.slice(0, FILE_FIELD_CHARACTERS);
const folderOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const isFolder = (mode: number) => (mode & GO_FILE_MODE.folder) !== 0;
const isLink = (mode: number) => (mode & GO_FILE_MODE.link) !== 0;

type Named = Pick<FileEntry, "name" | "kind" | "linkTarget">;

function placesOf(sought: string, text: string): number[] {
  const places: number[] = [];
  for (let place = text.indexOf(sought); place >= 0; place = text.indexOf(sought, place + 1)) {
    places.push(place);
  }
  return places;
}

/** A name as `ls -b` wrote it, read back: its escapes are bytes, and the bytes UTF-8. */
function unescaped(written: string): string {
  const pieces: Buffer[] = [];
  let read = 0;
  for (const escape of written.matchAll(ESCAPE)) {
    const [whole, octal, letter] = escape;
    const stoodFor =
      octal === undefined
        ? Buffer.from(ESCAPE_LETTERS[letter!] ?? letter!)
        : Buffer.from([Number.parseInt(octal, TAR.octal)]);
    pieces.push(Buffer.from(written.slice(read, escape.index)), stoodFor);
    read = escape.index + whole.length;
  }
  pieces.push(Buffer.from(written.slice(read)));
  return Buffer.concat(pieces).toString("utf8");
}

// A name or a link's target as it is shown: read back where it was escaped, and never with a character nobody prints.
const shownText = (printed: string, listing: FileListing) =>
  (listing.namesEscaped ? unescaped(printed) : printed).replace(CONTROL_CHARACTERS, FILE_NAME_HIDDEN_CHARACTER);

// Where a link's line can be cut into its name and what it leads to. Escaped, that is the one arrow standing bare;
// printed plainly, an arrow in a name or in a target looks the same as the link's own.
function linkCuts(rest: string, listing: FileListing): number[] {
  if (!listing.namesEscaped) return placesOf(LINK_ARROW, rest);
  const name = ESCAPED_NAME_BEFORE_ARROW.exec(rest);
  return name === null ? [] : [name[1]!.length];
}

function namedLink(rest: string, listing: FileListing): Named {
  const cuts = linkCuts(rest, listing);
  const [cut] = cuts;
  if (cut === undefined) return { name: rest, kind: FILE_KIND.link, linkTarget: null };
  // Nobody can say which name is there: it is listed whole, as nothing that opens, never under a name that may be
  // another entry's.
  if (cuts.length > 1) return { name: rest, kind: FILE_KIND.other, linkTarget: null };
  return { name: rest.slice(0, cut), kind: FILE_KIND.link, linkTarget: rest.slice(cut + LINK_ARROW.length) };
}

/** A folder's entries as `ls` printed them, itself and its parent left out; lines it could not read too. */
export function parseListing(output: string, listing: FileListing): FileEntry[] {
  return output.split("\n").flatMap((line): FileEntry[] => {
    // Escaped, a name's last space has its backslash; printed plainly, it goes with the line's end, as it always did.
    const match = LISTING_LINE.exec(listing.namesEscaped ? line : line.trimEnd());
    if (match === null) {
      return [];
    }
    const [, kindLetter, permissions, owner, group, size, modified, rest] = match as unknown as string[];
    const kind = KINDS[kindLetter!] ?? FILE_KIND.other;
    const printed = kind === FILE_KIND.link ? namedLink(rest!, listing) : { name: rest!, kind, linkTarget: null };
    const name = shownText(printed.name, listing);
    if (OWN_ENTRIES.has(name)) {
      return [];
    }
    return [
      {
        name: field(name),
        kind: printed.kind,
        size: Number(size ?? 0),
        mode: `${kindLetter}${permissions}`,
        owner: field(owner!),
        group: field(group!),
        modified: field(modified!.replace(/\s+/gu, " ")),
        linkTarget: printed.linkTarget === null ? null : shownText(printed.linkTarget, listing),
      },
    ];
  });
}

const hasNoCommand = ({ exitCode }: CommandResult) => exitCode !== null && MISSING_COMMAND_EXIT_CODES.has(exitCode);
const listedNothing = (result: CommandResult, listing: FileListing) =>
  result.exitCode !== 0 && parseListing(result.stdout, listing).length === 0;

/**
 * A container's files, as people ask for them in the dashboard. Reading and writing go through Docker's
 * archive calls, which work in any container and keep a file's owner and mode; listing, renaming and removing
 * run `ls`, `mv` and `rm` in it, as its own user, given as arguments (never through a shell).
 */
export class FileOperations {
  private readonly handlers: Record<FileOperation, (request: FileRequest) => Promise<FileAnswer>> = {
    [FILE_OPERATION.list]: (request) => this.list(request),
    [FILE_OPERATION.read]: (request) => this.read(request),
    [FILE_OPERATION.write]: (request) => this.write(request),
    [FILE_OPERATION.create]: (request) => this.write(request, false),
    [FILE_OPERATION.makeFolder]: (request) => this.makeFolder(request),
    [FILE_OPERATION.rename]: (request) => this.rename(request),
    [FILE_OPERATION.remove]: (request) => this.remove(request),
  };

  constructor(private readonly dependencies: FileOperationsDependencies) {}

  async answer(request: FileRequest): Promise<FileAnswer> {
    const { settings, docker } = this.dependencies;
    if (request.operatorUserId !== undefined) return failed(DELEGATED_WORK_REFUSAL);
    try {
      const refusal = await containerAccessRefusal(request.containerName, settings, docker);
      if (refusal !== null) {
        return failed(refusal);
      }
      return await this.handlers[request.operation](request);
    } catch (error) {
      return failed(describeError(error));
    }
  }

  private async list(request: FileRequest): Promise<FileAnswer> {
    // A trailing slash lists what a link to a folder leads to, not the link.
    const folder = request.path === "/" ? "/" : `${request.path}/`;
    const { result, listing } = await this.listed(request.containerName, folder);
    if (hasNoCommand(result)) {
      return failed(FILE_ERRORS.noList);
    }
    if (listedNothing(result, listing)) {
      return failed(result.stderr.trim() || result.stdout.trim());
    }
    const entries = parseListing(result.stdout, listing);
    const followed = await this.followLinks(request.containerName, folder, entries, listing);
    return answered({
      entries: followed.slice(0, FILE_ENTRIES_LIMIT),
      truncated: result.truncated || entries.length > FILE_ENTRIES_LIMIT,
    });
  }

  // Asked for escaped names first; an `ls` that fails at that without listing anything is asked plainly, and what
  // it says then is the answer, a folder that is not there too.
  private async listed(
    containerName: string,
    folder: string,
  ): Promise<{ result: CommandResult; listing: FileListing }> {
    const { escaped, plain } = FILE_LISTINGS;
    const result = await this.runListing(containerName, escaped.list, folder);
    if (hasNoCommand(result) || !listedNothing(result, escaped)) {
      return { result, listing: escaped };
    }
    return { result: await this.runListing(containerName, plain.list, folder), listing: plain };
  }

  private runListing(containerName: string, command: readonly string[], folder: string): Promise<CommandResult> {
    return this.dependencies.docker.runCommand(containerName, [...command, folder], FILE_LISTING_LIMIT_BYTES);
  }

  // A link is shown as what it leads to, a folder or a file, its target beside it; one that leads nowhere stays
  // a link. Asked only of a folder that has links.
  private async followLinks(
    containerName: string,
    folder: string,
    entries: FileEntry[],
    listing: FileListing,
  ): Promise<FileEntry[]> {
    if (!entries.some((entry) => entry.kind === FILE_KIND.link)) {
      return entries;
    }
    const result = await this.runListing(containerName, listing.listFollowingLinks, folder);
    const kinds = new Map(parseListing(result.stdout, listing).map((entry) => [entry.name, entry.kind]));
    return entries.map((entry) =>
      entry.kind === FILE_KIND.link ? { ...entry, kind: kinds.get(entry.name) ?? FILE_KIND.link } : entry,
    );
  }

  private async read(request: FileRequest): Promise<FileAnswer> {
    const path = await this.resolveLinks(request.containerName, request.path);
    const stat = await this.dependencies.docker.pathStat(request.containerName, path);
    if (stat === null) {
      return failed(FILE_ERRORS.notFound(request.path));
    }
    if (isFolder(stat.mode)) {
      return failed(FILE_ERRORS.folder(request.path));
    }
    if (stat.size > FILE_CONTENT_LIMIT_BYTES) {
      return failed(FILE_ERRORS.tooBig(request.path));
    }
    const entry = await this.dependencies.docker.readEntry(request.containerName, path, FILE_CONTENT_LIMIT_BYTES);
    if (entry === null || entry.content === null) {
      return failed(FILE_ERRORS.notFound(request.path));
    }
    return answered({ content: entry.content.toString("base64") });
  }

  // A file keeps its owner and mode, and one reached through a link is written where it leads; a new one takes
  // its folder's owner.
  // Asked not to replace, it writes only where nothing is there: whoever asked did not see what is, as with a file
  // past the end of a long listing, and has not agreed to lose it.
  private async write(request: FileRequest, mayReplace = true): Promise<FileAnswer> {
    const { docker } = this.dependencies;
    const content = Buffer.from(request.content ?? "", "base64");
    const path = await this.resolveLinks(request.containerName, request.path);
    const existing = await docker.readEntry(request.containerName, path, 0);
    if (existing !== null && existing.header.type === TAR.types.folder) {
      return failed(FILE_ERRORS.folder(request.path));
    }
    if (existing !== null && !mayReplace) {
      return failed(FILE_ERRORS.exists(request.path));
    }
    const owner = existing ?? (await docker.readEntry(request.containerName, folderOf(path), 0));
    if (owner === null) {
      return failed(FILE_ERRORS.notFound(folderOf(path)));
    }
    if (!hasReadableOwner(owner.header)) {
      return failed(FILE_ERRORS.ownerUnread(existing === null ? folderOf(path) : path));
    }
    const mode = existing === null ? NEW_FILE_MODE : existing.header.mode;
    const archive = singleEntryArchive(
      { name: nameOf(path), type: TAR.types.file, mode, uid: owner.header.uid, gid: owner.header.gid },
      content,
    );
    await docker.putArchive(request.containerName, folderOf(path), archive);
    this.logChange(request);
    return done();
  }

  private async makeFolder(request: FileRequest): Promise<FileAnswer> {
    const { docker } = this.dependencies;
    if ((await docker.pathStat(request.containerName, request.path)) !== null) {
      return failed(FILE_ERRORS.exists(request.path));
    }
    const parent = await docker.readEntry(request.containerName, folderOf(request.path), 0);
    if (parent === null) {
      return failed(FILE_ERRORS.notFound(folderOf(request.path)));
    }
    if (!hasReadableOwner(parent.header)) {
      return failed(FILE_ERRORS.ownerUnread(folderOf(request.path)));
    }
    const { uid, gid } = parent.header;
    const folder = { name: nameOf(request.path), type: TAR.types.folder, mode: NEW_FOLDER_MODE, uid, gid };
    await docker.putArchive(request.containerName, folderOf(request.path), singleEntryArchive(folder, Buffer.alloc(0)));
    this.logChange(request);
    return done();
  }

  // Never over what is there: mv would replace it without asking.
  private async rename(request: FileRequest): Promise<FileAnswer> {
    const to = request.to ?? request.path;
    if ((await this.dependencies.docker.pathStat(request.containerName, to)) !== null) {
      return failed(FILE_ERRORS.exists(to));
    }
    return this.runChange(request, [...FILE_COMMANDS.move, request.path, to]);
  }

  private remove(request: FileRequest): Promise<FileAnswer> {
    return this.runChange(request, [...FILE_COMMANDS.remove, request.path]);
  }

  private async runChange(request: FileRequest, command: string[]): Promise<FileAnswer> {
    const result = await this.dependencies.docker.runCommand(request.containerName, command, FILE_LISTING_LIMIT_BYTES);
    if (result.exitCode !== 0) {
      return failed(FILE_ERRORS.failed(command[0]!, (result.stderr || result.stdout).trim()));
    }
    this.logChange(request);
    return done();
  }

  // Docker's archive of a link is the link itself: a file read through one is read where it leads.
  private async resolveLinks(containerName: string, path: string): Promise<string> {
    let current = path;
    for (let hop = 0; hop < ENOUGH_LINK_HOPS; hop += 1) {
      const stat = await this.dependencies.docker.pathStat(containerName, current);
      if (stat === null || !isLink(stat.mode)) {
        return current;
      }
      current = stat.linkTarget.startsWith("/") ? stat.linkTarget : `${folderOf(current)}/${stat.linkTarget}`;
    }
    return current;
  }

  private logChange(request: FileRequest) {
    log(RUNNER_MESSAGES.fileChanged(request.operation, request.containerName, request.path, request.requestedBy));
  }
}
