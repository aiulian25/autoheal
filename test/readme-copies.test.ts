import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadRunnerConfig } from "../src/config/runner-config.js";
import { CHECKPOINT, STACK_OUTCOMES } from "../src/shared/constants.js";

// The least a runner on its own needs, so only the value under test decides whether it starts.
const STANDALONE = { HOST_LABEL: "Alder", OLLAMA_URL: "https://ollama.example.test" };
const NO_JOIN_FILE = "/nonexistent/autoheal-join";

// People copy these from the README, so they must be what the repository really ships.
describe("what the README gives to copy", () => {
  const readme = readFileSync("README.md", "utf8");
  it.each(["docker-compose.yml", ".env.example"])("has %s as it is", (file) => {
    expect(readme).toContain(readFileSync(file, "utf8").trimEnd());
  });
  // A value copied from the guide, the example file or a refusal must be one a runner starts with.
  it("names no HOST_DEPLOY value that a runner would refuse to start with", () => {
    const sources = [readme, readFileSync(".env.example", "utf8"), STACK_OUTCOMES.deployOff, STACK_OUTCOMES.filesOff];
    const values = sources.flatMap((text) => [...text.matchAll(/HOST_DEPLOY=(\w+)/g)].map(([, value]) => value!));
    const accepted = (value: string) => {
      try {
        loadRunnerConfig({ ...STANDALONE, HOST_DEPLOY: value }, NO_JOIN_FILE);
        return true;
      } catch {
        return false;
      }
    };

    expect(values.length).toBeGreaterThanOrEqual(4);
    expect(values.filter((value) => !accepted(value))).toEqual([]);
    // The check is of the parser, not of this list: the words people reach for first are refused.
    expect(["true", "false"].map(accepted)).toEqual([false, false]);
  });
  it("names the copy helper's capabilities as the helper really asks for them, in the guide and in the backup guide", () => {
    const backups = readFileSync("docs/application-backups.md", "utf8");
    for (const capability of CHECKPOINT.capabilities) {
      expect(readme).toContain(`\`${capability}\``);
      expect(backups).toContain(`\`${capability}\``);
    }
    expect(CHECKPOINT.capabilities).toHaveLength(5);
    expect(readme).toContain("only the five capabilities");
    expect(readme).not.toMatch(/four helper capabilities/);
    expect(backups).not.toMatch(/every capability dropped/);
  });

  it("says beside Always apply that an update too big to copy goes in and is not undone", () => {
    const always = readme.split("\n").find((line) => line.includes("**Always apply**: each new image"))!;
    expect(always).toContain("is undone at once");
    expect(always).toContain("too big to copy");
    expect(always).toContain("nothing is put back");
  });

  it("does not say update checks are HEAD requests without credentials only", () => {
    const outside = readme.split("\n").find((line) => line.startsWith("- Update checks are the only thing"))!;
    expect(outside).toContain("GET");
    expect(outside).toContain("Private registries");
  });

  it("shows only screenshots that exist", () => {
    const paths = [...readme.matchAll(/\]\((docs\/screenshots\/[^)]+)\)/g)].map(([, path]) => path!);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) expect(() => readFileSync(path)).not.toThrow();
  });
});
