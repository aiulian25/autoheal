import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAssistantLine } from "../src/control-plane/jarvis/assistant-line.js";
import { APP_VERSION } from "../src/shared/constants.js";
import {
  ASSISTANT_FILES,
  JARVIS_CODE_CHARACTERS,
  JARVIS_KIND,
  assistantFileLink,
  jarvisQuestion,
} from "../src/shared/jarvis.js";

// How deep the blueprint's inputs are written, under `blueprint:` and `input:`.
const INPUT_INDENT = "    ";
const DEFAULT_KEY = "default:";

// What an input gives unless a house types its own, as written: after `default:`, or on the line under it.
function defaultOf(lines: readonly string[], input: string): string {
  const start = lines.indexOf(`${INPUT_INDENT}${input}:`);
  expect(start, input).toBeGreaterThanOrEqual(0);
  const following = lines.slice(start + 1);
  const end = following.findIndex((line) => line !== "" && !line.startsWith(`${INPUT_INDENT} `));
  const block = end === -1 ? following : following.slice(0, end);
  const at = block.findIndex((line) => line.trim().startsWith(DEFAULT_KEY));
  expect(at, `${input} has a default`).toBeGreaterThanOrEqual(0);
  const onItsLine = block[at]!.trim().slice(DEFAULT_KEY.length).trim();
  return onItsLine === "" ? block[at + 1]!.trim() : onItsLine;
}

// People import the blueprint and write their own automations from the page: both must say what Autoheal does.
describe("the assistant's blueprint and its contract page", () => {
  const blueprint = readFileSync(ASSISTANT_FILES.blueprint, "utf8");
  const page = readFileSync(ASSISTANT_FILES.contract, "utf8");
  const lines = blueprint.split("\n");
  const trimmed = lines.map((line) => line.trim());
  // Words, quoted and in brackets.
  const defaultWordsOf = (input: string) => JSON.parse(defaultOf(lines, input)) as string[];

  it("uses every input its form asks for, and asks for every input it uses", () => {
    const inputs = blueprint.slice(blueprint.indexOf("\n  input:\n"), blueprint.indexOf("\nmode:"));
    const asked = [...inputs.matchAll(/^ {4}([a-z_]+):$/gm)].map(([, name]) => name);
    const used = [...blueprint.matchAll(/!input ([a-z_]+)/g)].map(([, name]) => name);
    expect(asked.length).toBeGreaterThan(0);
    expect(new Set(used)).toEqual(new Set(asked));
  });

  it("is imported from where the repository keeps it, by the link the page gives and the card's", () => {
    const source = /^ {2}source_url: (\S+)$/m.exec(blueprint)?.[1] ?? "";
    expect(source.endsWith(`/blob/main/${ASSISTANT_FILES.blueprint}`)).toBe(true);
    expect(page).toContain(`blueprint_url=${encodeURIComponent(source)}`);
    // The card's link is the same file, at the version that is running.
    expect(assistantFileLink(APP_VERSION, ASSISTANT_FILES.blueprint)).toBe(
      source.replace("/blob/main/", `/blob/v${APP_VERSION}/`),
    );
  });

  it("gives only lines Autoheal reads, and asks in Autoheal's own words", () => {
    const reads = page.slice(page.indexOf("### What Autoheal reads back"));
    const lines = [...reads.matchAll(/^autoheal .+$/gm)].map(([line]) =>
      line
        .replace("<id>", "0b6c1d2e-5f00-4c4b-9a6e-2d8e7f3a1b90")
        .replace("<code>", "c".repeat(JARVIS_CODE_CHARACTERS))
        .replace("<time>", "1794316452"),
    );
    expect(lines.map((line) => parseAssistantLine(line)?.verb)).toEqual(["heard", "later", "yes", "no", "update"]);
    const example = JSON.parse(/```json\n([\s\S]+?)\n```/.exec(page)![1]!) as {
      host: string;
      names: string[];
      say: string;
      text: string;
      code: string;
    };
    // A new connection has no form of address: the page shows the words everyone starts with.
    expect(jarvisQuestion(example, false, null)).toEqual({ say: example.say, text: example.text });
    expect(example.code).toHaveLength(JARVIS_CODE_CHARACTERS);
  });

  it("takes “yes update” alone for a yes said aloud: a bare “yes”, or any other word for it, is no answer", () => {
    expect(defaultWordsOf("yes_words")).toEqual(["yes update"]);
  });

  it("takes “yes restart” alone for a yes to a host's restart", () => {
    expect(defaultWordsOf("restart_words")).toEqual(["yes restart"]);
  });

  it("holds what is said after a restart's question to the words for a restart, and after any other to those for yes", () => {
    const sentencesOf = (answer: string) => lines[lines.indexOf(`                - id: "${answer}"`) + 1]?.trim();
    expect(sentencesOf("yes")).toBe("sentences: !input yes_words");
    expect(sentencesOf("yes_restart")).toBe("sentences: !input restart_words");
    // Which of them the question takes, and what goes into the line: yes only for its own words, no for the words for
    // no, and nothing for any other words.
    expect(trimmed).toContain(
      `{%- set wanted = 'yes_restart' if trigger.json.kind == '${JARVIS_KIND.reboot}' else 'yes' -%}`,
    );
    expect(trimmed).toContain("{%- if heard == wanted -%}yes{%- elif heard == 'no' -%}no{%- endif -%}");
  });

  it("shows a restart's question on the phone with a yes button of its own, Restart, and any other with Update", () => {
    expect(defaultOf(lines, "yes_button")).toBe("Update");
    expect(defaultOf(lines, "restart_button")).toBe("Restart");
    expect(trimmed).toContain(
      `title: "{{ restart_button if trigger.json.kind == '${JARVIS_KIND.reboot}' else yes_button }}"`,
    );
    expect(lines).toContain("  yes_button: !input yes_button");
    expect(lines).toContain("  restart_button: !input restart_button");
  });

  it("says its word after an answer only after a yes: Autoheal answers a no itself", () => {
    expect(trimmed).toContain(`value_template: "{{ thanks != '' and said == 'yes' }}"`);
  });

  it("writes heard for a message said aloud only once it was said; one the satellite fails to say goes to the phone", () => {
    // Said, then heard, then the end of the run: one part, which a failure ends alone.
    const start = lines.indexOf("      - sequence:");
    const end = lines.indexOf("        continue_on_error: true", start);
    expect(start).toBeGreaterThan(0);
    const part = lines.slice(start, end + 1);
    const at = (line: string) => part.indexOf(line);
    expect(at("          - action: assist_satellite.announce")).toBe(1);
    expect(at("          - *heard")).toBeGreaterThan(at('              message: "{{ trigger.json.say }}"'));
    expect(at("          - stop: Said aloud")).toBeGreaterThan(at("          - *heard"));
    // The announcement does not carry on past its own failure to the heard after it.
    expect(part.slice(0, at("          - *heard")).map((line) => line.trim())).not.toContain("continue_on_error: true");
    // Nothing heard beside it once said aloud, and next comes the phone, as for a message not said aloud now.
    const aloud = lines.indexOf(`        value_template: "{{ satellite != '' and is_state(satellite, 'idle') }}"`);
    expect(lines.slice(aloud, start)).not.toContain("      - *heard");
    const after = lines.slice(end + 1).filter((line) => line.trim() !== "" && !line.trim().startsWith("#"));
    expect(after.slice(0, 3).map((line) => line.trim())).toEqual([
      "- if:",
      "- condition: template",
      `value_template: "{{ phone != '' }}"`,
    ]);
  });

  it("tells a house how to take a newer blueprint", () => {
    expect(page).toContain("**Re-import blueprint**");
  });
});
