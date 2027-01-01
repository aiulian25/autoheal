import {
  ANSWER_TOKEN_RESERVE,
  CHARACTERS_PER_TOKEN_ESTIMATE,
  ANSWER_SHARE_AT_MOST,
  REPORT_LIMITS,
  REPORT_TEXT,
  RUNBOOK_SECTION,
  RUNBOOKS_HEADING,
  RUNBOOKS_IN_PROMPT_CHARACTER_LIMIT,
  SYSTEM_PROMPT,
} from "./constants.js";
import { sha256Hex } from "./hash.js";
import { renderReport, restartableContainers, type IncidentReport } from "./report.js";

export interface BuiltPrompt {
  systemPrompt: string;
  userPrompt: string;
  // Identifies the instructions (system prompt and, later, runbooks), not the incident.
  promptHash: string;
}

export interface RunbookInstruction {
  runbookId: string;
  versionId: string;
  title: string;
  version: number;
  body: string;
}

/**
 * The built-in rules plus the owner's runbooks, least specific first. Runbooks that would push
 * the total past the limit are left out whole rather than cut mid-sentence. `rules`: a decision's, or a repair's.
 */
export function composeSystemPrompt(
  instructions: readonly RunbookInstruction[],
  rules = SYSTEM_PROMPT,
  // The context of the model that will read it, where known: runbooks then take at most half of what the rules
  // leave, so the incident itself always has room. `included` is what really went in.
  contextTokens?: number,
): {
  systemPrompt: string;
  included: RunbookInstruction[];
} {
  const included: RunbookInstruction[] = [];
  const room =
    contextTokens === undefined
      ? RUNBOOKS_IN_PROMPT_CHARACTER_LIMIT
      : Math.min(RUNBOOKS_IN_PROMPT_CHARACTER_LIMIT, Math.floor(charactersLeft(contextTokens, rules) / 2));
  let used = 0;
  for (const instruction of instructions) {
    const section = RUNBOOK_SECTION(instruction.title, instruction.version, instruction.body);
    if (used + section.length > room) {
      continue;
    }
    included.push(instruction);
    used += section.length;
  }
  if (included.length === 0) {
    return { systemPrompt: rules, included };
  }
  const sections = included.map((instruction) =>
    RUNBOOK_SECTION(instruction.title, instruction.version, instruction.body),
  );
  return { systemPrompt: [rules, RUNBOOKS_HEADING, ...sections].join("\n\n"), included };
}

/** How many characters of the model's context are left once its answer has room and these are in. */
export function charactersLeft(contextTokens: number, ...taken: readonly string[]): number {
  const answerRoom = Math.min(ANSWER_TOKEN_RESERVE, contextTokens * ANSWER_SHARE_AT_MOST);
  const budget = (contextTokens - answerRoom) * CHARACTERS_PER_TOKEN_ESTIMATE;
  return Math.max(0, budget - taken.reduce((sum, text) => sum + text.length, 0));
}

/**
 * The prompt for one incident, within the model's context, so Ollama never has to cut it silently. Where everything
 * fits, it is all there. Where not, the facts of the failure always stay; the failed container's newest log lines have
 * half of the room left first; then its health check outputs, the notes the dashboard adds and its neighbours' log
 * lines take what fits, each cut from its oldest end, a note whole or not at all; what is left goes back to its own
 * logs; and a line says what was left out.
 */
export function buildPrompt(
  report: IncidentReport,
  contextTokens: number,
  systemPrompt = SYSTEM_PROMPT,
  sections: readonly string[] = [],
  // What the answer cannot be given without, as what was tried and what may be done: kept with the facts of the
  // failure, never left out to make room.
  essential: readonly string[] = [],
): BuiltPrompt {
  return {
    systemPrompt,
    userPrompt: fittedReport(report, sections, charactersLeft(contextTokens, systemPrompt), essential),
    promptHash: sha256Hex(systemPrompt),
  };
}

interface Draft {
  report: IncidentReport;
  sections: readonly string[];
}

/**
 * The facts of a failure with their two lists short enough to leave room for its newest log lines: the other
 * containers of its project first, then, only if that is not enough, the containers it may name as a target. As many
 * as fit in half the room stay, in the order they came. What the runner may act on is not decided here: a name not
 * shown is simply one the model cannot pick.
 */
function withListsThatFit(facts: Draft, fitsIn: (draft: Draft) => boolean): Draft {
  if (fitsIn(facts)) return facts;
  const neighbours = facts.report.neighbours ?? [];
  const most = (length: number, shown: (count: number) => Draft): Draft => {
    let fewest = 0;
    let top = length;
    while (fewest < top) {
      const middle = Math.ceil((fewest + top) / 2);
      if (fitsIn(shown(middle))) fewest = middle;
      else top = middle - 1;
    }
    return shown(fewest);
  };
  const withNeighbours = (count: number): Draft => ({
    ...facts,
    report: { ...facts.report, neighbours: neighbours.slice(0, count) },
  });
  const fewer = most(neighbours.length, withNeighbours);
  if (fitsIn(fewer)) return fewer;
  const dependencies = restartableContainers(fewer.report);
  const withDependencies = (count: number): Draft => ({
    ...fewer,
    report: { ...fewer.report, dependencies: dependencies.slice(0, count) },
  });
  return most(dependencies.length, withDependencies);
}

/** What was left out of a draft, against the whole report it came from, as the model is told it. */
function leftOutNote({ report, sections }: Draft, whole: IncidentReport, notes: readonly string[]): string[] {
  const cut = (kept: string | null | undefined, from: string | null) => (from ?? "") !== (kept ?? "");
  const healthCut = whole.healthOutputs.filter((output, index) => cut(report.healthOutputs[index], output)).length;
  const neighbours = whole.neighbours ?? [];
  const neighbourLogsCut = neighbours.filter((each, index) => cut(report.neighbours?.[index]?.logs, each.logs)).length;
  const neighboursNotListed = neighbours.length - (report.neighbours ?? []).length;
  const dependenciesNotListed = restartableContainers(whole).length - restartableContainers(report).length;
  const parts = [
    ...(dependenciesNotListed > 0 ? [REPORT_TEXT.dependenciesNotListed(dependenciesNotListed)] : []),
    ...(neighboursNotListed > 0 ? [REPORT_TEXT.neighboursNotListed(neighboursNotListed)] : []),
    ...(report.logs.length < whole.logs.length ? [REPORT_TEXT.ownLogsCut(whole.logs.length - report.logs.length)] : []),
    ...(healthCut > 0 ? [REPORT_TEXT.healthCut(healthCut)] : []),
    ...(sections.length < notes.length ? [REPORT_TEXT.notesLeftOut(notes.length - sections.length)] : []),
    ...(neighbourLogsCut > 0 ? [REPORT_TEXT.neighbourLogsCut(neighbourLogsCut)] : []),
  ];
  return parts.length === 0 ? [] : [REPORT_TEXT.leftOut(parts)];
}

// The longest the line saying what was left out can be, with the line break before it: room is kept for it before
// anything else is fitted.
const LEFT_OUT_NOTE_ROOM = `\n${REPORT_TEXT.leftOut([
  REPORT_TEXT.dependenciesNotListed(REPORT_LIMITS.containers),
  REPORT_TEXT.neighboursNotListed(REPORT_LIMITS.containers),
  REPORT_TEXT.ownLogsCut(Number.MAX_SAFE_INTEGER),
  REPORT_TEXT.healthCut(REPORT_LIMITS.containers),
  REPORT_TEXT.notesLeftOut(REPORT_LIMITS.containers),
  REPORT_TEXT.neighbourLogsCut(REPORT_LIMITS.containers),
])}`.length;

// The longest end of `text` for which `fits` holds, by halving: what fits with fewer characters fits with more.
function longestEnd(text: string, fits: (end: string) => boolean): string {
  let shortest = 0;
  let longest = text.length;
  while (shortest < longest) {
    const middle = Math.ceil((shortest + longest) / 2);
    if (fits(text.slice(text.length - middle))) shortest = middle;
    else longest = middle - 1;
  }
  return text.slice(text.length - shortest);
}

function fittedReport(
  whole: IncidentReport,
  notes: readonly string[],
  budget: number,
  essential: readonly string[],
): string {
  const everything = renderReport(whole, [...essential, ...notes]);
  if (everything.length <= budget) return everything;
  const room = budget - LEFT_OUT_NOTE_ROOM;
  const written = (draft: Draft) => renderReport(draft.report, [...essential, ...draft.sections]);
  const rendered = (draft: Draft) => written(draft).length;
  const fits = (draft: Draft) => rendered(draft) <= room;
  // The facts of the failure alone: what it is, how it failed, and who its neighbours are; with their lists cut
  // short where they alone would leave its newest log lines no room.
  let draft: Draft = withListsThatFit(
    {
      report: {
        ...whole,
        healthOutputs: [],
        neighbours: whole.neighbours?.map((neighbour) => ({ ...neighbour, logs: null })),
        logs: "",
      },
      sections: [],
    },
    (facts) => rendered(facts) <= Math.floor(room / 2),
  );
  const withLogs = (logs: string): Draft => ({ ...draft, report: { ...draft.report, logs } });
  const half = Math.min(whole.logs.length, Math.max(0, Math.floor((room - rendered(draft)) / 2)));
  draft = withLogs(longestEnd(whole.logs.slice(whole.logs.length - half), (end) => fits(withLogs(end))));
  for (const output of whole.healthOutputs) {
    const withOutput = (end: string): Draft => ({
      ...draft,
      report: { ...draft.report, healthOutputs: [...draft.report.healthOutputs, end] },
    });
    const end = longestEnd(output, (kept) => fits(withOutput(kept)));
    if (end !== "") draft = withOutput(end);
  }
  for (const note of notes) {
    const withNote: Draft = { ...draft, sections: [...draft.sections, note] };
    if (fits(withNote)) draft = withNote;
  }
  for (const [index, neighbour] of (whole.neighbours ?? []).entries()) {
    if (neighbour.logs === null || index >= (draft.report.neighbours ?? []).length) continue;
    const withNeighbourLogs = (end: string): Draft => ({
      ...draft,
      report: {
        ...draft.report,
        neighbours: draft.report.neighbours?.map((each, at) => (at === index ? { ...each, logs: end } : each)),
      },
    });
    const end = longestEnd(neighbour.logs, (kept) => fits(withNeighbourLogs(kept)));
    if (end !== "") draft = withNeighbourLogs(end);
  }
  // What the others left goes back to its own newest lines.
  draft = withLogs(longestEnd(whole.logs, (end) => fits(withLogs(end))));
  return renderReport(draft.report, [...essential, ...draft.sections, ...leftOutNote(draft, whole, notes)]);
}
