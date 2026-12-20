import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

// What the server tests run for real, with no stand-in, and what for: all of it but the shell and the core utilities
// a Linux machine always has (sh, cat, cp, mktemp and their like). A program a test can do without (setfacl,
// ssh-keygen) is not here: that test skips itself and says why.
const REQUIRED_TOOLS = [
  { program: "bash", use: "the install command pasted into it, and the clean-up scripts written for it" },
  { program: "tar", use: "the archives the runner writes, read back by a real one" },
  { program: "/usr/bin/rsync", use: "the copies that keep and restore a volume, at the path the image has it" },
  { program: "python3", use: "the extended attributes those copies are checked for" },
  { program: "openssl", use: "the certificates of the HTTPS and certificate tests" },
] as const;

function isRunnable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isOnThisMachine(program: string): boolean {
  if (isAbsolute(program)) return isRunnable(program);
  const folders = (process.env.PATH ?? "").split(delimiter).filter((folder) => folder !== "");
  return folders.some((folder) => isRunnable(join(folder, program)));
}

/**
 * Before any test: the programs the tests cannot do without are looked for once, so a machine without one gets
 * one sentence naming it instead of a failure in every test that ran it.
 */
export default function requireTools() {
  const missing = REQUIRED_TOOLS.filter(({ program }) => !isOnThisMachine(program));
  if (missing.length === 0) return;
  const named = missing.map(({ program, use }) => `${program} (${use})`).join("; ");
  throw new Error(`The server tests run programs this machine does not have: ${named}. Install them and run again.`);
}
