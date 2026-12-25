import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  API_ROUTES,
  apiPath,
  hasNewerVersion,
  ignoresNewerVersion,
  type ContainerView,
  type HostView,
  type IgnoredVersionChange,
  type JobView,
} from "../../../src/shared/api.js";
import {
  IGNORE_EVERY_VERSION,
  JOB_ACTION,
  JOB_STATUS,
  UPDATE_PHASE,
  type UpdatePhase,
} from "../../../src/shared/constants.js";
import { imageTag } from "../../../src/shared/image-reference.js";
import { handedCount, isDatabaseMajor, tagHandable, tagItem, useHandOver } from "../agent-dispatch.js";
import { api } from "../api-client.js";
import { NEWER_VERSIONS_SHOWN, TEXT } from "../constants.js";
import { TAG_CHANGE_ENDED, tagChangeEndedKind, type TagChangeEndedKind } from "../text/stacks.js";
import { useFinishedJobs, type LineJob } from "../container-motion.js";
import { hostJobsQuery } from "../queries.js";
import { Bar, ErrorNotice } from "./common.js";
import { isWaiting } from "./container-actions.js";
import { Icon } from "./icons.js";
import { ReleaseNotesLink } from "./release-notes-link.js";
import { UpdateFold } from "./update-card.js";

const text = TEXT.containerImages;
const STREAM_TEXT = TEXT.updateStream;

/** What a person ignores of the host's newer versions; once saved, the lists follow. */
export function useIgnoreVersions(hostId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (changes: IgnoredVersionChange[]) =>
      api<void>("PUT", apiPath(API_ROUTES.hostIgnoredVersions, { hostId }), { changes }),
    onSettled: () =>
      Promise.all(["containers", "board", "tasks"].map((key) => queryClient.invalidateQueries({ queryKey: [key] }))),
  });
}

/** Ignore, with its two choices: the version out now, until a later one comes out, or every new version. */
function IgnoreChoices({
  button,
  label,
  thisVersion,
  everyVersion,
  disabled,
  onChoose,
}: {
  button: string;
  label: string;
  thisVersion: string;
  everyVersion: string;
  disabled: boolean;
  onChoose: (every: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const choose = (every: boolean) => {
    setOpen(false);
    onChoose(every);
  };
  return (
    <span className="ignore-menu">
      <button type="button" aria-expanded={open} aria-label={label} disabled={disabled} onClick={() => setOpen(!open)}>
        {button}
        <Icon name={open ? "chevronUp" : "chevronDown"} />
      </button>
      {open && (
        <span className="ignore-choices" role="menu">
          <button type="button" role="menuitem" onClick={() => choose(false)}>
            {thisVersion}
            <span className="small muted">{text.ignoreThisHint}</span>
          </button>
          <button type="button" role="menuitem" onClick={() => choose(true)}>
            {everyVersion}
            <span className="small muted">{text.ignoreEveryHint}</span>
          </button>
        </span>
      )}
    </span>
  );
}

/** A version one container ignores now: that one, until a later one comes out, or every new version of it. */
export function IgnoreMenu({
  container,
  disabled,
  onIgnore,
}: {
  container: ContainerView;
  disabled: boolean;
  onIgnore: (version: string) => void;
}) {
  const tag = container.update.newerTag ?? "";
  return (
    <IgnoreChoices
      button={text.ignore}
      label={text.ignoreOf(container.name)}
      thisVersion={text.ignoreThis(tag)}
      everyVersion={text.ignoreEvery(container.name)}
      disabled={disabled}
      onChoose={(every) => onIgnore(every ? IGNORE_EVERY_VERSION : tag)}
    />
  );
}

// Why a newer version cannot go to the agent, where the row can say: null where it can, or where only the host's
// rules stand in the way, which its page says already.
function whyNotHandable(container: ContainerView): string | null {
  if (isDatabaseMajor(container)) return text.databaseMajor;
  return container.composeProject === null ? text.notFromCompose : null;
}

// Each newer version handed from here, with its container's tag changes as they were then: only one asked since ends it.
type Handed = ReadonlyMap<string, ReadonlySet<string>>;

const tagChangesOf = (jobs: readonly JobView[], container: ContainerView) =>
  jobs.filter((job) => job.action === JOB_ACTION.changeTag && job.containerName === container.name);

const TONE = { moving: "violet", moved: "good", notMoved: "warning" } as const;
type Tone = (typeof TONE)[keyof typeof TONE];
const WORDS_CLASS: Record<Tone, string> = {
  [TONE.moving]: "muted",
  [TONE.moved]: "text-good",
  [TONE.notMoved]: "text-warning",
};
// Where each step its host reports sits along the bar. Compose pulls and starts the new version as it recreates.
const TAG_CHANGE_STEP: Partial<Record<UpdatePhase, number>> = {
  [UPDATE_PHASE.stopping]: 1,
  [UPDATE_PHASE.keepingData]: 2,
  [UPDATE_PHASE.pulling]: 3,
  [UPDATE_PHASE.recreating]: 3,
  [UPDATE_PHASE.starting]: 3,
  [UPDATE_PHASE.checking]: 4,
  [UPDATE_PHASE.finishing]: 4,
};
// The bar's steps, the first being every moment before its host reports one. Each fills the bar to its middle.
const TAG_CHANGE_STEPS = 5;
const FIRST_STEP = 0;
const MIDDLE_OF_STEP = 0.5;
const WHOLE = 1;

// A handed version's line: how far along its bar, in which colour, and the step in words.
interface TagChangeLine {
  fraction: number;
  tone: Tone;
  words: string;
}

// Whether a newer version is with Ollama now, and its line while there is one to show.
interface TagChange {
  withOllama: boolean;
  line: TagChangeLine | null;
}

const lineAt = (step: number, words: string): TagChangeLine => ({
  fraction: (step + MIDDLE_OF_STEP) / TAG_CHANGE_STEPS,
  tone: TONE.moving,
  words,
});
const ABOUT_TO_START = lineAt(FIRST_STEP, text.aboutToStart);
const MOVED: TagChangeLine = { fraction: WHOLE, tone: TONE.moved, words: STREAM_TEXT.finished[JOB_ACTION.changeTag] };
const UNDOING: TagChangeLine = { fraction: WHOLE, tone: TONE.notMoved, words: STREAM_TEXT.phases.undoing };
const NOT_WITH_OLLAMA: TagChange = { withOllama: false, line: null };

// Its job's step as its host reports it, about to start before the first, and putting the old one back in amber.
function movingLine({ progress }: JobView): TagChangeLine {
  const phase = progress?.phase ?? null;
  if (phase === null) return ABOUT_TO_START;
  if (phase === UPDATE_PHASE.undoing) return UNDOING;
  return lineAt(TAG_CHANGE_STEP[phase] ?? FIRST_STEP, STREAM_TEXT.phases[phase]);
}

/**
 * Whether a newer version is with Ollama now, and how far its move is: its tag change on its way, at the step its host
 * reports; handed from here and about to start; or moved, until the next report takes the row away. One that did not
 * move is offered again, with how its last try ended under it (`failedTry`).
 */
function tagChangeOf(
  container: ContainerView,
  jobs: readonly JobView[],
  handed: Handed,
  ended: LineJob | undefined,
): TagChange {
  const changes = tagChangesOf(jobs, container);
  const moving = changes.find(isWaiting);
  if (moving !== undefined) return { withOllama: true, line: movingLine(moving) };
  if (ended !== undefined && ended.status === JOB_STATUS.succeeded) return { withOllama: true, line: MOVED };
  if (ended !== undefined) return NOT_WITH_OLLAMA;
  const before = handed.get(tagItem(container));
  if (before === undefined) return NOT_WITH_OLLAMA;
  const since = changes.filter((job) => !before.has(job.id));
  if (since.some((job) => job.status !== JOB_STATUS.succeeded)) return NOT_WITH_OLLAMA;
  return { withOllama: true, line: since.length === 0 ? ABOUT_TO_START : MOVED };
}

// The last try at the version a row offers, when it failed: null once a later try runs or went well, or the version
// offered is another. The newest job comes first.
function failedTry(container: ContainerView, jobs: readonly JobView[]): JobView | null {
  const last = tagChangesOf(jobs, container).find((job) => job.tagChange?.tag === container.update.newerTag);
  return last?.status === JOB_STATUS.failed ? last : null;
}

// Left needing a person is red; nothing changed, or all put back, is amber.
const ENDED_CLASS: Record<TagChangeEndedKind, string> = {
  blocked: "text-warning",
  recovered: "text-warning",
  needs_you: "text-danger",
  unsaid: "text-warning",
};

/**
 * How the last try at a newer version ended: which kind of end, for which version, then its host's own words why,
 * which name the mount, the bound or the kind of file at fault and never a file.
 */
function LastTry({ name, job }: { name: string; job: JobView }) {
  const kind = tagChangeEndedKind(job.tagChange?.ending);
  return (
    <span className="small tag-change-ended" role="group" aria-label={text.lastTryOf(name)}>
      <strong className={ENDED_CLASS[kind]}>{TAG_CHANGE_ENDED[kind](job.tagChange?.tag ?? "")}</strong>{" "}
      {job.outcome ?? STREAM_TEXT.didNotFinish}
    </span>
  );
}

/** A handed version's move as its host reports it: the bar a step at a time, and the step in words. */
function TagChangeProgress({ name, line }: { name: string; line: TagChangeLine }) {
  return (
    <span className="tag-change" role="group" aria-label={text.tagChangeOf(name)}>
      <Bar fraction={line.fraction} tone={line.tone} />
      <span className={`small ${WORDS_CLASS[line.tone]}`} role="status">
        {line.words}
      </span>
    </span>
  );
}

// One container ignores a version that is out now, or every new one.
const ignoresNow = (container: ContainerView) =>
  container.update.ignored === IGNORE_EVERY_VERSION || ignoresNewerVersion(container);

/**
 * Newer versions of the tags the host's containers are pinned to: the first few, the rest a click away. Each can go to
 * the Ollama agent, which changes its tag where the container's files write it, or be ignored; ticked ones go together.
 */
export function NewerVersions({ host, containers }: { host: HostView; containers: readonly ContainerView[] }) {
  const [open, setOpen] = useState(false);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [handed, setHanded] = useState<Handed>(new Map());
  const jobsQuery = useQuery(hostJobsQuery(host.id));
  const jobs = jobsQuery.data ?? [];
  const finished = useFinishedJobs(jobsQuery.data);
  const handOver = useHandOver();
  const ignore = useIgnoreVersions(host.id);
  const newer = containers.filter(hasNewerVersion);
  const ignored = containers.filter(ignoresNow);
  if (newer.length === 0 && ignored.length === 0) return null;
  const busy = handOver.isPending || ignore.isPending;
  const shown = open ? newer : newer.slice(0, NEWER_VERSIONS_SHOWN);
  const hidden = newer.length - NEWER_VERSIONS_SHOWN;
  const endedFor = (container: ContainerView) =>
    [...finished.values()].find((job) => job.action === JOB_ACTION.changeTag && job.containerName === container.name);
  const changeOf = (container: ContainerView) => tagChangeOf(container, jobs, handed, endedFor(container));
  const handable = (container: ContainerView) => tagHandable(host, container) && !changeOf(container).withOllama;
  const tickedRows = newer.filter((container) => ticked.has(container.name));
  const tickedHandable = tickedRows.filter(handable);
  const clear = () => setTicked(new Set());
  const toggle = (name: string) =>
    setTicked((current) =>
      current.has(name) ? new Set([...current].filter((each) => each !== name)) : new Set([...current, name]),
    );
  const noteHanded = (rows: readonly ContainerView[]) =>
    setHanded((current) => {
      const next = new Map(current);
      rows.forEach((row) => next.set(tagItem(row), new Set(tagChangesOf(jobs, row).map((job) => job.id))));
      return next;
    });
  const hand = (rows: readonly ContainerView[]) =>
    handOver.mutate(rows.map(tagItem), {
      onSuccess: () => {
        clear();
        noteHanded(rows);
      },
    });
  const ignoreRows = (rows: readonly ContainerView[], version: (container: ContainerView) => string | null) =>
    ignore.mutate(
      rows.map((container) => ({ container: container.name, version: version(container) })),
      { onSuccess: clear },
    );
  return (
    <>
      {newer.length > 0 && <h4>{text.newerTitle}</h4>}
      {tickedRows.length > 0 && (
        <div className="bulk-bar action-bar newer-bar" role="group" aria-label={text.newerTitle}>
          <span>{TEXT.hostContainers.bulk.ticked(tickedRows.length)}</span>
          <button type="button" className="quiet" onClick={clear}>
            {TEXT.hostContainers.bulk.clear}
          </button>
          <button
            type="button"
            className="primary"
            disabled={tickedHandable.length === 0 || busy}
            onClick={() => hand(tickedHandable)}
          >
            {text.handTicked(tickedHandable.length)}
          </button>
          <IgnoreChoices
            button={text.ignoreTicked(tickedRows.length)}
            label={text.ignoreTicked(tickedRows.length)}
            thisVersion={text.ignoreTickedThis(tickedRows.length)}
            everyVersion={text.ignoreTickedEvery(tickedRows.length)}
            disabled={busy}
            onChoose={(every) =>
              ignoreRows(tickedRows, (container) =>
                every ? IGNORE_EVERY_VERSION : (container.update.newerTag ?? null),
              )
            }
          />
        </div>
      )}
      {newer.length > 0 && (
        <ul className="update-rows">
          {shown.map((container) => {
            const why = whyNotHandable(container);
            const change = changeOf(container);
            const failed = change.line === null ? failedTry(container, jobs) : null;
            return (
              <li key={container.name} className="update-row newer-row">
                <input
                  type="checkbox"
                  checked={ticked.has(container.name)}
                  disabled={busy}
                  onChange={() => toggle(container.name)}
                  aria-label={text.tickOne(container.name)}
                />
                <span className="update-what">
                  <span className="mono">{container.name}</span>
                  <span className="small">
                    {TEXT.updates.versions(imageTag(container.image), container.update.newerTag!)}
                    <ReleaseNotesLink container={container} version={container.update.newerTag!} />
                    {why !== null && <span className="faint"> · {why}</span>}
                  </span>
                  {change.line !== null && <TagChangeProgress name={container.name} line={change.line} />}
                  {failed !== null && <LastTry name={container.name} job={failed} />}
                </span>
                <button
                  type="button"
                  aria-label={change.withOllama ? text.withOllamaOf(container.name) : text.handOne(container.name)}
                  disabled={!handable(container) || busy}
                  onClick={() => hand([container])}
                >
                  {change.withOllama ? text.withOllama : text.handTo}
                </button>
                <IgnoreMenu
                  container={container}
                  disabled={busy}
                  onIgnore={(version) => ignoreRows([container], () => version)}
                />
              </li>
            );
          })}
        </ul>
      )}
      {hidden > 0 && (
        <button type="button" className="link" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? text.newerShowFewer : text.newerShowAll(newer.length)}
        </button>
      )}
      {handOver.data !== undefined && (
        <p className="small" role="status">
          {text.handed(handedCount(handOver.data))}
        </p>
      )}
      <ErrorNotice error={handOver.error ?? ignore.error} />
      {newer.length > 0 && <p className="small muted">{text.newerHint}</p>}
      {ignored.length > 0 && (
        <UpdateFold icon="eyeSlashed" title={text.ignored(ignored.length)}>
          <ul className="update-rows">
            {ignored.map((container) => (
              <li key={container.name} className="update-row">
                <span className="tick-space" />
                <span className="update-what">
                  <span className="mono">{container.name}</span>
                  <span className="small faint">
                    {container.update.ignored === IGNORE_EVERY_VERSION ? text.ignoredEvery : container.update.ignored}
                  </span>
                </span>
                <button
                  type="button"
                  aria-label={text.stopIgnoringOf(container.name)}
                  disabled={busy}
                  onClick={() => ignoreRows([container], () => null)}
                >
                  {text.stopIgnoring}
                </button>
              </li>
            ))}
          </ul>
        </UpdateFold>
      )}
    </>
  );
}
