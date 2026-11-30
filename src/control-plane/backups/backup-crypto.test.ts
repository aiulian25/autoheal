import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { decryptBackup, decryptToFile, encryptBackup, encryptFile } from "./backup-crypto.js";

const PASSPHRASE = "a-passphrase-for-these-tests-only-0123";
// Several of age's 64 KiB chunks, so a change in the middle lands in a chunk of its own.
const CONTENT = randomBytes(200 * 1024);
const AGE_HEADER_BYTES = 200;

describe("a database backup, encrypted and decrypted a piece at a time", () => {
  let folder: string;
  const path = (name: string) => join(folder, name);

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "autoheal-backup-crypto-"));
    writeFileSync(path("plain"), CONTENT);
  });

  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("comes back byte for byte, from its file or from bytes already in memory", async () => {
    await encryptFile(path("plain"), path("sealed"), PASSPHRASE);

    await decryptToFile(path("sealed"), path("from-file"), PASSPHRASE);
    await decryptToFile(readFileSync(path("sealed")), path("from-bytes"), PASSPHRASE);

    expect(readFileSync(path("sealed")).subarray(0, 21).toString()).toBe("age-encryption.org/v1");
    expect(readFileSync(path("from-file")).equals(CONTENT)).toBe(true);
    expect(readFileSync(path("from-bytes")).equals(CONTENT)).toBe(true);
  });

  it("is the one age format, so backups made before and the age tool read alike", async () => {
    await encryptFile(path("plain"), path("sealed"), PASSPHRASE);
    expect(Buffer.from(await decryptBackup(readFileSync(path("sealed")), PASSPHRASE)).equals(CONTENT)).toBe(true);

    writeFileSync(path("older"), await encryptBackup(CONTENT, PASSPHRASE));
    await decryptToFile(path("older"), path("opened"), PASSPHRASE);
    expect(readFileSync(path("opened")).equals(CONTENT)).toBe(true);
  });

  it.each([
    ["another passphrase", (sealed: Buffer) => ({ bytes: sealed, passphrase: "someone-elses-passphrase-0123456789" })],
    [
      "a byte changed in the middle",
      (sealed: Buffer) => {
        const changed = Buffer.from(sealed);
        changed[Math.floor(changed.length / 2)]! ^= 1;
        return { bytes: changed, passphrase: PASSPHRASE };
      },
    ],
    [
      "its end cut off",
      (sealed: Buffer) => ({ bytes: sealed.subarray(0, sealed.length - 100), passphrase: PASSPHRASE }),
    ],
  ])("is refused with %s, leaving nothing decrypted behind", async (_how, spoil) => {
    await encryptFile(path("plain"), path("sealed"), PASSPHRASE);
    const { bytes, passphrase } = spoil(readFileSync(path("sealed")));
    expect(bytes.length).toBeGreaterThan(AGE_HEADER_BYTES);

    await expect(decryptToFile(bytes, path("opened"), passphrase)).rejects.toThrow();

    expect(existsSync(path("opened"))).toBe(false);
  });
});
