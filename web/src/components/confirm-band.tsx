import { useEffect, useRef, useState, type ReactNode } from "react";
import { TEXT } from "../constants.js";
import { Icon, type IconName } from "./icons.js";

const ESCAPE = "Escape";

// Red for what cannot be taken back, amber for what interrupts something that runs.
export const BAND_TONE = { danger: "danger", warning: "warning" } as const;
export type BandTone = (typeof BAND_TONE)[keyof typeof BAND_TONE];

const CONFIRM_CLASS: Record<BandTone, string> = { danger: "primary danger", warning: "warning-button" };

// What goes, what is kept, and what it is now: each said in a word of its own colour.
export const FACT_TONE = { goes: "goes", kept: "kept", now: "now" } as const;
export interface BandFact {
  tone: (typeof FACT_TONE)[keyof typeof FACT_TONE];
  fact: string;
}

/**
 * A question asked where its answer belongs: under the row it is about, or under the bar that acts on the ticked
 * ones. It says what changes and what is kept, the safe answer has the keyboard, Escape takes it, and the other
 * button names what it does.
 */
export function ConfirmBand({
  title,
  tone = BAND_TONE.danger,
  icon,
  detail,
  facts = [],
  warning,
  confirmLabel,
  extra,
  busy = false,
  onCancel,
  onConfirm,
}: {
  title: string;
  tone?: BandTone;
  icon: IconName;
  // A line under the title, such as the names a count stands for.
  detail?: ReactNode;
  facts?: readonly BandFact[];
  // What a person must know before saying yes, said beside the two answers.
  warning?: string;
  confirmLabel: string;
  // Another way on, between the two answers, such as looking at what would go.
  extra?: ReactNode;
  busy?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const band = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  // Asked out of sight it would go unseen, and the safe answer is the one already under the keyboard.
  useEffect(() => {
    band.current?.scrollIntoView?.({ block: "nearest" });
    cancel.current?.focus();
  }, []);
  return (
    <div
      ref={band}
      className={`ask-band ask-band-${tone}`}
      role="group"
      aria-label={title}
      aria-live="polite"
      onKeyDown={(event) => {
        if (event.key === ESCAPE) onCancel();
      }}
    >
      <span className="ask-band-tile">
        <Icon name={icon} />
      </span>
      <div className="ask-band-what">
        <strong>{title}</strong>
        {detail !== undefined && <span className="small">{detail}</span>}
        {facts.length > 0 && (
          <span className="ask-band-facts">
            {facts.map(({ tone: factTone, fact }) => (
              <span key={fact} className={`ask-band-fact ${factTone}`}>
                {fact}
              </span>
            ))}
          </span>
        )}
      </div>
      {warning !== undefined && (
        <span className="ask-band-caution small" role="note">
          {warning}
        </span>
      )}
      <button ref={cancel} type="button" onClick={onCancel}>
        {TEXT.actions.askBand.cancel}
      </button>
      {extra}
      <button type="button" className={CONFIRM_CLASS[tone]} disabled={busy} onClick={onConfirm}>
        {confirmLabel}
      </button>
    </div>
  );
}

const QUESTION_MARK = "?";

interface AskedInBand {
  at: string;
  sentence: string;
  confirmLabel: string;
  tone: BandTone;
  icon: IconName;
  go: () => void;
}

/**
 * One question at a time for a card, asked in a band beside what it is about: `ask` takes the question with what
 * follows it, the words of the yes, and where it was asked from; `bandAt` draws it there and nowhere else.
 */
export function useConfirmBand() {
  const [asked, setAsked] = useState<AskedInBand | null>(null);
  const ask = (
    sentence: string,
    confirmLabel: string,
    go: () => void,
    { at = "", tone = BAND_TONE.danger, icon = "trash" }: { at?: string; tone?: BandTone; icon?: IconName } = {},
  ) => setAsked({ at, sentence, confirmLabel, tone, icon, go });
  const bandAt = (at = "") => {
    if (asked === null || asked.at !== at) return null;
    // The question is its title; what follows it is what a person must know, beside the two answers.
    const end = asked.sentence.indexOf(QUESTION_MARK) + 1;
    const means = asked.sentence.slice(end).trim();
    return (
      <ConfirmBand
        key={`${asked.at} ${asked.sentence}`}
        title={end === 0 ? asked.sentence : asked.sentence.slice(0, end)}
        tone={asked.tone}
        icon={asked.icon}
        {...(end === 0 || means === "" ? {} : { warning: means })}
        confirmLabel={asked.confirmLabel}
        onCancel={() => setAsked(null)}
        onConfirm={() => {
          setAsked(null);
          asked.go();
        }}
      />
    );
  };
  return { ask, bandAt };
}
