// Raw tar blocks the way Go's archive/tar writes them for Docker, built by hand so the readers under test are checked
// against the format itself, not against Autoheal's own writer.

const BLOCK = 512;
const PADDING = (length: number) => Buffer.alloc((BLOCK - (length % BLOCK)) % BLOCK);

/**
 * One USTAR header. `size` may be a number, written in octal as usual (0 where Go moves it to a PAX record), "base-256"
 * with a number for GNU's binary form, or any raw text for a size field nobody can read.
 */
export function ustarHeader(name: string, type: string, size: number | { base256: number } | { raw: string }): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, "utf8");
  block.write("0000644\0", 100, "ascii");
  block.write("0000000\0", 108, "ascii");
  block.write("0000000\0", 116, "ascii");
  if (typeof size === "number") block.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  if (typeof size === "object" && "raw" in size) block.write(size.raw, 124, 12, "ascii");
  if (typeof size === "object" && "base256" in size) {
    block[124] = 0x80;
    block.writeBigUInt64BE(BigInt(size.base256), 128);
  }
  block.write("00000000000\0", 136, "ascii");
  block.write(type, 156, "ascii");
  block.write("ustar\0", 257, "ascii");
  block.write("00", 263, "ascii");
  block.fill(" ", 148, 156);
  const sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return block;
}

const paxRecord = (key: string, value: string) => {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(`${length}${body}`) !== length) length += 1;
  return `${length}${body}`;
};

/** A PAX extended header for the entry after it: its records, in the order given, padded to whole blocks. */
export function paxHeader(records: readonly [string, string][]): Buffer {
  const body = Buffer.from(records.map(([key, value]) => paxRecord(key, value)).join(""));
  return Buffer.concat([ustarHeader("PaxHeaders/entry", "x", body.length), body, PADDING(body.length)]);
}

/** An entry's content, padded to whole blocks. */
export const content = (bytes: Buffer) => Buffer.concat([bytes, PADDING(bytes.length)]);

/** The two zero blocks an archive ends with. */
export const END_OF_ARCHIVE = Buffer.alloc(BLOCK * 2);
