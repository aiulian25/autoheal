import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { TAR } from "../shared/constants.js";
import { readFirstEntry, singleEntryArchive } from "./tar.js";
import { END_OF_ARCHIVE, content, paxHeader, ustarHeader } from "../../test/support/tar-blocks.js";

// Read back in small pieces, as a socket hands them over.
const streamOf = (archive: Buffer, pieceBytes = 100) =>
  Readable.from(
    Array.from({ length: Math.ceil(archive.length / pieceBytes) }, (_, index) =>
      archive.subarray(index * pieceBytes, (index + 1) * pieceBytes),
    ),
  );

const OWNER = { uid: 1000, gid: 1001 };
// Past the seven octal digits a header's owner fields hold: what a directory service or a user namespace hands out.
const FAR_OWNER = { uid: 1_000_650_000, gid: 3_000_000_000 };

describe("the tar archives Docker's archive calls speak", () => {
  it("writes one file that tar itself unpacks, with its owner and mode, and reads it back", async () => {
    const content = Buffer.from("PAPERLESS_URL=https://docs.example.org\n");
    const archive = singleEntryArchive({ name: "paperless.env", type: TAR.types.file, mode: 0o640, ...OWNER }, content);

    expect(execFileSync("tar", ["-xOf", "-"], { input: archive }).toString()).toBe(content.toString());
    expect(execFileSync("tar", ["-tvf", "-", "--numeric-owner"], { input: archive }).toString()).toMatch(
      /^-rw-r----- 1000\/1001\s+39 .* paperless\.env\n$/u,
    );
    const entry = await readFirstEntry(streamOf(archive), 1024);
    expect(entry!.header).toMatchObject({ name: "paperless.env", type: "0", mode: 0o640, ...OWNER, size: 39 });
    expect(entry!.content!.toString()).toBe(content.toString());
  });

  it("names a long or non-ASCII entry in a PAX record, which a reader passes over", async () => {
    const name = `${"ä".repeat(60)}.txt`;
    const archive = singleEntryArchive({ name, type: TAR.types.file, mode: 0o644, ...OWNER }, Buffer.from("x"));

    expect(execFileSync("tar", ["-tf", "-"], { input: archive }).toString()).toBe(`${name}\n`);
    const entry = await readFirstEntry(streamOf(archive, 7), 1024);
    expect(entry!.header.size).toBe(1);
    expect(entry!.content!.toString()).toBe("x");
  });

  it("gives a folder's header, and a file past the limit without its content", async () => {
    const folder = singleEntryArchive(
      { name: "config", type: TAR.types.folder, mode: 0o755, ...OWNER },
      Buffer.alloc(0),
    );
    expect(execFileSync("tar", ["-tvf", "-"], { input: folder }).toString()).toMatch(/^drwxr-xr-x .* config\n$/u);
    expect((await readFirstEntry(streamOf(folder), 0))!.header).toMatchObject({ type: "5", ...OWNER });

    const big = singleEntryArchive({ name: "big", type: TAR.types.file, mode: 0o644, ...OWNER }, Buffer.alloc(5000));
    expect(await readFirstEntry(streamOf(big), 4096)).toMatchObject({ header: { size: 5000 }, content: null });
    expect(await readFirstEntry(streamOf(Buffer.alloc(1024)), 4096)).toBeNull();
  });

  it("takes a file's size and name from its PAX record, as Go writes a big or long one, or from base-256", async () => {
    const bytes = Buffer.from("PAPERLESS_URL=https://docs.example.org\n");
    const withRecords = Buffer.concat([
      paxHeader([
        ["path", "config/a-long-folder/paperless.env"],
        ["size", String(bytes.length)],
      ]),
      ustarHeader("config/a-long-folder/paperl", TAR.types.file, 0),
      content(bytes),
      END_OF_ARCHIVE,
    ]);
    const binary = Buffer.concat([
      ustarHeader("paperless.env", TAR.types.file, { base256: bytes.length }),
      content(bytes),
      END_OF_ARCHIVE,
    ]);

    const recorded = await readFirstEntry(streamOf(withRecords, 7), 1024);
    const counted = await readFirstEntry(streamOf(binary), 1024);

    expect(recorded!.header).toMatchObject({ name: "config/a-long-folder/paperless.env", size: bytes.length });
    expect(recorded!.content!.toString()).toBe(bytes.toString());
    expect(counted!.header.size).toBe(bytes.length);
    expect(counted!.content!.toString()).toBe(bytes.toString());
  });

  it("keeps an owner whose numbers are past what a header's own fields hold, as tar reads them and as it does", async () => {
    const archive = singleEntryArchive(
      { name: "paperless.env", type: TAR.types.file, mode: 0o640, ...FAR_OWNER },
      Buffer.from("x"),
    );

    expect(execFileSync("tar", ["-tvf", "-", "--numeric-owner"], { input: archive }).toString()).toMatch(
      /^-rw-r----- 1000650000\/3000000000\s+1 .* paperless\.env\n$/u,
    );
    expect((await readFirstEntry(streamOf(archive), 1024))!.header).toMatchObject({
      name: "paperless.env",
      ...FAR_OWNER,
      size: 1,
    });
  });

  it("keeps such an owner beside a name that needs a record of its own", async () => {
    const name = `${"ä".repeat(60)}.txt`;
    const archive = singleEntryArchive({ name, type: TAR.types.file, mode: 0o644, ...FAR_OWNER }, Buffer.from("x"));

    expect(execFileSync("tar", ["-tvf", "-", "--numeric-owner"], { input: archive }).toString()).toMatch(
      new RegExp(`^-rw-r--r-- 1000650000/3000000000\\s+1 .* ${name}\\n$`, "u"),
    );
    expect((await readFirstEntry(streamOf(archive, 7), 1024))!.header).toMatchObject({ name, ...FAR_OWNER });
  });

  it("takes an owner from its PAX records, as Go writes one its header cannot hold, leaving 0 there", async () => {
    const fromDocker = Buffer.concat([
      paxHeader([
        ["uid", String(FAR_OWNER.uid)],
        ["gid", String(FAR_OWNER.gid)],
      ]),
      ustarHeader("paperless.env", TAR.types.file, 1),
      content(Buffer.from("x")),
      END_OF_ARCHIVE,
    ]);

    expect((await readFirstEntry(streamOf(fromDocker), 1024))!.header).toMatchObject(FAR_OWNER);
  });

  it("reads an owner nobody can make a number of as no owner at all, never as root", async () => {
    const unreadable = Buffer.concat([
      paxHeader([["uid", "-1"]]),
      ustarHeader("paperless.env", TAR.types.file, 1),
      content(Buffer.from("x")),
      END_OF_ARCHIVE,
    ]);

    expect((await readFirstEntry(streamOf(unreadable), 1024))!.header.uid).toBeNaN();
  });
});
