import { Decrypter, Encrypter } from "age-encryption";
import { createReadStream, createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { BACKUP_SCRYPT_WORK_FACTOR } from "../../shared/constants.js";

/**
 * age in passphrase mode: symmetric, so only the passphrase holder can make a file that decrypts.
 * That is also what keeps a forged "backup" out of a restore. Readable with the standard
 * `age -d` when the app itself cannot start.
 */
function passphraseEncrypter(passphrase: string): Encrypter {
  const encrypter = new Encrypter();
  encrypter.setPassphrase(passphrase);
  encrypter.setScryptWorkFactor(BACKUP_SCRYPT_WORK_FACTOR);
  return encrypter;
}

function passphraseDecrypter(passphrase: string): Decrypter {
  const decrypter = new Decrypter();
  decrypter.addPassphrase(passphrase);
  return decrypter;
}

/** Something small, a key, sealed whole in memory. */
export function encryptBackup(plain: Uint8Array, passphrase: string): Promise<Uint8Array> {
  return passphraseEncrypter(passphrase).encrypt(plain);
}

export function decryptBackup(encrypted: Uint8Array, passphrase: string): Promise<Uint8Array> {
  return passphraseDecrypter(passphrase).decrypt(encrypted);
}

const fileWriter = (path: string) => Writable.toWeb(createWriteStream(path));
// Node's web streams are the ones age reads; TypeScript types them apart from the global ones only over byte readers.
const webStream = (source: Readable) => Readable.toWeb(source) as unknown as ReadableStream<Uint8Array>;

/** A file into its encrypted copy, a piece at a time: a database backup is never held whole in memory. */
export async function encryptFile(plainPath: string, encryptedPath: string, passphrase: string): Promise<void> {
  const encrypted = await passphraseEncrypter(passphrase).encrypt(webStream(createReadStream(plainPath)));
  await encrypted.pipeTo(fileWriter(encryptedPath));
}

/**
 * A backup, from its file or from bytes already in memory, into a plain file a piece at a time. age checks each piece
 * as it comes, so a later one can fail after earlier ones were written: whatever fails leaves nothing behind.
 */
export async function decryptToFile(
  encrypted: string | Uint8Array,
  plainPath: string,
  passphrase: string,
): Promise<void> {
  const source = typeof encrypted === "string" ? createReadStream(encrypted) : Readable.from([encrypted]);
  try {
    const plain = await passphraseDecrypter(passphrase).decrypt(webStream(source));
    await plain.pipeTo(fileWriter(plainPath));
  } catch (error) {
    source.destroy();
    await rm(plainPath, { force: true });
    throw error;
  }
}
