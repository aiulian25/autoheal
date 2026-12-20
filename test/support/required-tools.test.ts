import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import requireTools from "./required-tools.js";

describe("the programs the tests run for real", () => {
  let emptyFolder: string | null = null;

  afterEach(() => {
    vi.unstubAllEnvs();
    if (emptyFolder !== null) rmSync(emptyFolder, { recursive: true, force: true });
    emptyFolder = null;
  });

  it("are all on a machine these tests got to run on", () => {
    expect(requireTools).not.toThrow();
  });

  it("are named, each with what it is for, when the machine has none where programs are looked for", () => {
    emptyFolder = mkdtempSync(join(tmpdir(), "autoheal-no-tools-"));
    vi.stubEnv("PATH", emptyFolder);

    expect(requireTools).toThrow(/bash \(the install command/);
    expect(requireTools).toThrow(/tar \(the archives/);
    expect(requireTools).toThrow(/python3 \(the extended attributes/);
    expect(requireTools).toThrow(/openssl \(the certificates/);
    expect(requireTools).toThrow(/Install them and run again\.$/);
  });
});
