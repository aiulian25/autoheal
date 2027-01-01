import { describe, expect, it } from "vitest";
import { copyRequestFrom } from "../commands/application-copy.js";
import {
  APPLICATION_BACKUPS,
  APPLICATION_COPY_REQUEST,
  APPLICATION_COPY_REQUEST_TEXT,
  applicationCopyRequestText,
  applicationPlanDefinitionSchema,
  type ApplicationCopyRequest,
} from "./application-backups.js";

// FIX-242: one contract between the runner and its application-copy helper, holding every request a saved plan makes.
const IDENTITY = `AGE-SECRET-KEY-1${"Q".repeat(APPLICATION_COPY_REQUEST.identityCharacters.most - 16)}`;
const PATH_MOST = 512;
const LAST_INDEX = APPLICATION_BACKUPS.mounts - 1;
const plan = (sqlite: { mountTarget: string; path: string }) =>
  applicationPlanDefinitionSchema.shape.sqlite.parse(sqlite)!;
const request = (sqlite: { mountTarget: string; path: string } | null, index = LAST_INDEX): ApplicationCopyRequest => ({
  identity: IDENTITY,
  sqlite: sqlite === null ? null : plan(sqlite),
  index: sqlite === null ? -1 : index,
});
const textOf = (made: ReturnType<typeof applicationCopyRequestText>) => {
  if ("refused" in made) throw new Error(made.refused);
  return made.text;
};
const fromStdin = (text: string, pieceBytes = 7) => {
  const bytes = Buffer.from(text);
  return copyRequestFrom(
    (async function* pieces() {
      for (let at = 0; at < bytes.length; at += pieceBytes) yield bytes.subarray(at, at + pieceBytes);
    })(),
  );
};

describe("the request a restore or a drill hands its helper", () => {
  it("holds the widest a saved plan can be: longest paths, every character escaped at its widest, a full identity", () => {
    // A control character takes six bytes once escaped, as \u0001: the most any character takes.
    const widest = { mountTarget: `/${"\u0001".repeat(PATH_MOST - 1)}`, path: "\u0001".repeat(PATH_MOST) };
    const text = textOf(applicationCopyRequestText(request(widest)));
    expect(Buffer.byteLength(text)).toBeGreaterThan(6 * 2 * (PATH_MOST - 1));
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(APPLICATION_COPY_REQUEST.bytes);
  });

  it("holds paths in letters of more than one byte, and quotes", () => {
    for (const letter of ["é", "語", "😀", '"']) {
      const units = PATH_MOST / letter.length;
      const sqlite = { mountTarget: `/${letter.repeat(units - 1)}`, path: letter.repeat(units) };
      expect(Buffer.byteLength(textOf(applicationCopyRequestText(request(sqlite))))).toBeLessThanOrEqual(
        APPLICATION_COPY_REQUEST.bytes,
      );
    }
  });

  it.each([1023, 1024, 1025])(
    "takes a plan whose request comes to %i bytes, which the old limit split at",
    async (bytes) => {
      const base = Buffer.byteLength(textOf(applicationCopyRequestText(request({ mountTarget: "/data", path: "a" }))));
      // What is left over goes into the mount target first, up to its longest, and the rest into the file's path.
      const extra = bytes - base;
      const intoTarget = Math.min(extra, PATH_MOST - "/data".length);
      const sqlite = { mountTarget: `/data${"m".repeat(intoTarget)}`, path: `a${"a".repeat(extra - intoTarget)}` };
      const text = textOf(applicationCopyRequestText(request(sqlite)));
      expect(Buffer.byteLength(text)).toBe(bytes);
      expect(await fromStdin(text)).toEqual(request(sqlite));
    },
  );

  it("is read by the helper at its limit exactly, and refused a byte past it", async () => {
    const text = textOf(applicationCopyRequestText(request(null)));
    const atLimit = text.padEnd(APPLICATION_COPY_REQUEST.bytes, " ");
    expect(Buffer.byteLength(atLimit)).toBe(APPLICATION_COPY_REQUEST.bytes);
    expect(await fromStdin(atLimit)).toEqual(request(null));
    await expect(fromStdin(`${atLimit} `)).rejects.toThrow("Invalid application restore identity.");
  });

  it("is not made at all where the helper would not take it", () => {
    expect(applicationCopyRequestText({ ...request(null), identity: "short" })).toEqual({
      refused: APPLICATION_COPY_REQUEST_TEXT.notValid,
    });
    expect(applicationCopyRequestText({ ...request(null), index: APPLICATION_BACKUPS.mounts })).toEqual({
      refused: APPLICATION_COPY_REQUEST_TEXT.notValid,
    });
  });
});
