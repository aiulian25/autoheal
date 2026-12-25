import type { ContainerView } from "../../../src/shared/api.js";
import { JOB_ACTION } from "../../../src/shared/constants.js";
import { TEXT } from "../constants.js";
import type { AskedAction } from "../ask-first.js";
import { listSeparator } from "../format.js";
import { BAND_TONE, ConfirmBand, FACT_TONE, type BandFact, type BandTone } from "./confirm-band.js";
import type { IconName } from "./icons.js";

const text = TEXT.actions.askBand;

/** What waits for a yes before it is done, and to which containers. */
export interface AskedFirst {
  action: AskedAction;
  targets: ContainerView[];
}

const ICONS: Record<AskedAction, IconName> = {
  [JOB_ACTION.remove]: "trash",
  [JOB_ACTION.stop]: "square",
  [JOB_ACTION.restart]: "rotateCw",
  [JOB_ACTION.pause]: "pause",
  [JOB_ACTION.rollBack]: "history",
  [JOB_ACTION.recreate]: "rotateCw",
};
// Amber for what only interrupts; the rest is red.
const INTERRUPTS: ReadonlySet<AskedAction> = new Set([JOB_ACTION.restart, JOB_ACTION.pause, JOB_ACTION.recreate]);
const toneOf = (action: AskedAction): BandTone => (INTERRUPTS.has(action) ? BAND_TONE.warning : BAND_TONE.danger);
// What a person must know before saying yes, where the action has such a thing.
const MEANS: Partial<Record<AskedAction, string>> = {
  [JOB_ACTION.restart]: text.restartMeans,
  [JOB_ACTION.pause]: text.pauseMeans,
  [JOB_ACTION.recreate]: text.recreateMeans,
  [JOB_ACTION.rollBack]: text.rollBackMeans,
};

const namesOf = (targets: readonly ContainerView[]) =>
  targets.map(({ name }, index) => `${listSeparator(index, targets.length)}${name}`).join("");

// What a removal takes and leaves, and what the one container is now.
function removalFacts(targets: readonly ContainerView[]): BandFact[] {
  const [only] = targets;
  if (targets.length > 1 || only === undefined) {
    return [
      { tone: FACT_TONE.goes, fact: text.goesThese(namesOf(targets)) },
      { tone: FACT_TONE.kept, fact: text.keptTheirs },
    ];
  }
  const now = only.composeProject === null ? only.state : text.partOf(only.state, only.composeProject);
  return [
    { tone: FACT_TONE.goes, fact: text.goesContainer },
    { tone: FACT_TONE.kept, fact: text.keptIts },
    { tone: FACT_TONE.now, fact: now },
  ];
}

const rollBackFacts = (): BandFact[] => [
  { tone: FACT_TONE.goes, fact: text.rollBackGoes },
  { tone: FACT_TONE.now, fact: text.rollBackBack },
];
const recreateFacts = (): BandFact[] => [{ tone: FACT_TONE.kept, fact: text.keptIts }];
const FACTS: Partial<Record<AskedAction, (targets: readonly ContainerView[]) => BandFact[]>> = {
  [JOB_ACTION.remove]: removalFacts,
  [JOB_ACTION.rollBack]: rollBackFacts,
  [JOB_ACTION.recreate]: recreateFacts,
};

/**
 * What waits for a yes about a container, asked under its row, under the bar that acts on the ticked ones, or in its
 * own panel: what goes and what is kept, with a button that names what it does.
 */
export function AskBand({
  asked,
  onCancel,
  onConfirm,
}: {
  asked: AskedFirst;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const removing = asked.action === JOB_ACTION.remove;
  const [only] = asked.targets;
  const several = asked.targets.length > 1 || only === undefined;
  const words = text[asked.action];
  const means = MEANS[asked.action];
  return (
    <ConfirmBand
      title={several ? words.titleMany(asked.targets.length) : words.titleOne(only.name)}
      tone={toneOf(asked.action)}
      icon={ICONS[asked.action]}
      {...(!removing && several ? { detail: namesOf(asked.targets) } : {})}
      facts={FACTS[asked.action]?.(asked.targets) ?? []}
      {...(means === undefined ? {} : { warning: means })}
      confirmLabel={several ? words.buttonMany(asked.targets.length) : words.buttonOne(only.name)}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
