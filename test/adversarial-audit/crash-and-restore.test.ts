import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FAKE_UNIFI_LOGIN, FakeUnifi } from "../fakes/fake-unifi.js";
import { runVolumeCopy } from "../../src/commands/volume-copy.js";
import { UNIFI_ANSWER_LIMITS, UnifiAdapter, routerCertificate } from "../../src/control-plane/network/unifi-adapter.js";

// Adversarial audit, 2026-12-12. Each test states the behaviour a correct build has; one that fails is a finding.

const KIBIBYTE = 1_024;
const MANY_CLIENTS = 64;
const HEXADECIMAL = 16;
const SETTLE_MILLISECONDS = 300;
const PAST_THE_SECOND_MILLISECONDS = 1_100;
const COPY_LIMIT_BYTES = "10000";
const HOST_RSYNC = "/usr/bin/rsync";
const KEPT_FILES = ["first", "second", "third"];
const COPY_TIMEOUT_MILLISECONDS = 30_000;

/** What reached the process as an uncaught exception while the work ran. With nobody listening, Node ends there. */
async function uncaughtDuring(work: () => Promise<unknown>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const others = process.listeners("uncaughtException");
  const note = (error: unknown) => seen.push(error);
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", note);
  try {
    await work();
    await pause(SETTLE_MILLISECONDS);
  } finally {
    process.off("uncaughtException", note);
    others.forEach((listener) => process.on("uncaughtException", listener));
  }
  return seen;
}

describe("adversarial audit: an answer from the router larger than Autoheal keeps", () => {
  let router: FakeUnifi;
  let pin: string;

  beforeEach(async () => {
    router = await FakeUnifi.start();
    pin = await routerCertificate(router.url());
  });

  afterEach(async () => {
    await router.close();
  });

  // AUD-NET-01
  it("is refused to its caller alone, with no error left for the process to end on", async () => {
    router.clients = Array.from({ length: MANY_CLIENTS }, (_, index) => ({
      mac: `00:00:5E:00:53:${index.toString(HEXADECIMAL).padStart(2, "0")}`,
      hostname: "a-device",
    }));
    const reader = new UnifiAdapter(
      { url: router.url(), ...FAKE_UNIFI_LOGIN, pin },
      { ...UNIFI_ANSWER_LIMITS, bytes: KIBIBYTE },
    );

    const uncaught = await uncaughtDuring(() => reader.clients().catch(() => undefined));

    expect(uncaught).toEqual([]);
  });
});

describe("adversarial audit: data put back from a checkpoint", () => {
  let root: string;
  const at = (...parts: string[]) => join(root, ...parts);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "autoheal-audit-volume-copy-"));
    mkdirSync(at("live", "0"), { recursive: true });
    mkdirSync(at("kept", "0"), { recursive: true });
  });

  async function run(commandArguments: string[], roots: { from: string; to: string }) {
    const printed: string[] = [];
    const output = { log: (line: string) => printed.push(line), error: (line: string) => printed.push(line) };
    const code = await runVolumeCopy(commandArguments, output, roots, HOST_RSYNC);
    return { code, report: JSON.parse(printed.at(-1) ?? "{}") as { outcome?: string; reason?: string | null } };
  }

  // AUD-DATA-01
  it(
    "counts as put back when it holds hard links and the restore runs in a later second than the keep",
    async () => {
      writeFileSync(at("live", "0", "first"), "original");
      linkSync(at("live", "0", "first"), at("live", "0", "second"));
      writeFileSync(at("live", "0", "third"), "original");
      chmodSync(at("live", "0"), 0o750);
      expect((await run(["keep", COPY_LIMIT_BYTES], { from: at("live"), to: at("kept") })).code).toBe(0);

      // The helper mounts a checkpoint read-only, so reading it there never moves its access times. Here it is read
      // once, a second after it was kept: from then on the kernel leaves those times alone, as that mount would.
      await pause(PAST_THE_SECOND_MILLISECONDS);
      KEPT_FILES.forEach((name) => readFileSync(at("kept", "0", name)));
      await pause(PAST_THE_SECOND_MILLISECONDS);

      const restored = await run(["restore"], { from: at("kept"), to: at("live") });

      expect(readFileSync(at("live", "0", "second"), "utf8")).toBe("original");
      expect(restored.report).toMatchObject({ outcome: "restored", reason: null });
      expect(restored.code).toBe(0);
    },
    COPY_TIMEOUT_MILLISECONDS,
  );
});
