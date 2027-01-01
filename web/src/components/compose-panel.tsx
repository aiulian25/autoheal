import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { API_ROUTES, apiPath, type JobView } from "../../../src/shared/api.js";
import { JOB_ACTION, JOB_STATUS, type JobAction } from "../../../src/shared/constants.js";
import { SECRET_NAME } from "../../../src/shared/install.js";
import {
  STACK_ASK,
  STACK_FILE_KIND,
  type EditedStackFile,
  type StackAnswer,
  type StackAsk,
  type StackCheck,
  type StackFile,
  type StackJobDetails,
} from "../../../src/shared/stacks.js";
import { api } from "../api-client.js";
import { JOB_REFRESH_MILLISECONDS, TEXT } from "../constants.js";
import { ErrorNotice } from "./common.js";
import { BAND_TONE, ConfirmBand, FACT_TONE, type BandFact, type BandTone } from "./confirm-band.js";
import type { IconName } from "./icons.js";
import { JobProblem, isWaiting } from "./container-actions.js";

const text = TEXT.stacks.compose;
const CHECK_DELAY_MILLISECONDS = 500;
const ENV_LINE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)=(.*)$/;

export const askStack = (hostId: string, project: string, ask: StackAsk) =>
  api<StackAnswer>("POST", apiPath(API_ROUTES.hostStackAsk, { hostId, project }), ask);

export const askStackJob = (
  hostId: string,
  action: JobAction,
  project: string,
  removeData = false,
  reconcile?: { revision: string },
  reviewed?: StackJobDetails["reviewed"],
) =>
  api<JobView>("POST", apiPath(API_ROUTES.hostActions, { hostId }), {
    action,
    stack: {
      project,
      removeData,
      ...(reconcile === undefined ? {} : { reconcile }),
      ...(reviewed === undefined ? {} : { reviewed }),
    },
  });

export const stackDriftKey = (hostId: string) => ["stack-drift", hostId];

/** A stack job followed until it ends, and the host's containers read again then. */
export function useStackJob(hostId: string) {
  const queryClient = useQueryClient();
  const [jobId, setJobId] = useState<string | null>(null);
  const job = useQuery({
    queryKey: ["job", jobId],
    enabled: jobId !== null,
    queryFn: () => api<JobView>("GET", apiPath(API_ROUTES.job, { jobId: jobId ?? "" })),
    refetchInterval: (query) =>
      query.state.data === undefined || isWaiting(query.state.data) ? JOB_REFRESH_MILLISECONDS : false,
  });
  const ended = job.data !== undefined && !isWaiting(job.data);
  useEffect(() => {
    if (!ended) return;
    void queryClient.invalidateQueries({ queryKey: ["containers"] });
    void queryClient.invalidateQueries({ queryKey: stackDriftKey(hostId) });
  }, [ended, queryClient]);
  const start = useMutation({
    mutationFn: ({
      action,
      project,
      removeData,
      reconcile,
      reviewed,
    }: {
      action: JobAction;
      project: string;
      removeData?: boolean;
      reconcile?: { revision: string };
      reviewed?: StackJobDetails["reviewed"];
    }) => askStackJob(hostId, action, project, removeData, reconcile, reviewed),
    onSuccess: (started) => setJobId(started.id),
  });
  return {
    start,
    job: job.data ?? null,
    // Why the job that was accepted could not be looked at again, when it could not: what it came to is not known.
    lost: jobId === null ? null : job.error,
    running: start.isPending || (jobId !== null && !ended),
    forget: () => setJobId(null),
  };
}

// Settings are shown with what looks like a password blanked out, until a person asks to see or edit them.
export const masked = (envText: string) =>
  envText
    .split("\n")
    .map((line) => {
      const match = ENV_LINE.exec(line);
      if (match === null || !SECRET_NAME.test(match[2]!) || match[3] === "") return line;
      return `${match[1]}${match[2]}=${text.hidden}`;
    })
    .join("\n");

function EnvFile({
  file,
  value,
  onChange,
  disabled,
}: {
  file: StackFile;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
}) {
  const [shown, setShown] = useState(false);
  if (file.text === null && value === "" && !shown) {
    return (
      <p className="small muted compose-absent">
        {text.absent}{" "}
        {!disabled && (
          <button type="button" className="link" onClick={() => setShown(true)}>
            {text.addFile}
          </button>
        )}
      </p>
    );
  }
  const name = file.path.split("/").at(-1) ?? file.path;
  // Above the file, which fills the pane: below it, the way in was out of sight.
  return (
    <div className="compose-env">
      <button type="button" className="link small" onClick={() => setShown(!shown)}>
        {shown ? text.hide : `${text.show} / ${text.editable}`}
      </button>
      {shown ? (
        <textarea
          className="mono compose-text"
          aria-label={name}
          value={value}
          readOnly={disabled}
          spellCheck={false}
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        // A click on the hidden values opens them too, where a person reaches for them first.
        <pre className="mono compose-text compose-masked" aria-label={name} onClick={() => setShown(true)}>
          {masked(value)}
        </pre>
      )}
    </div>
  );
}

function CheckLine({ check, checking }: { check: StackCheck | null; checking: boolean }) {
  if (checking && check === null) return <p className="small muted">{text.checking}</p>;
  if (check === null) return null;
  if (check.problem !== null) {
    return (
      <div role="alert">
        <p className="small text-danger">{text.notSaved}</p>
        <pre className="mono compose-problem">{check.problem}</pre>
      </div>
    );
  }
  const actions = [
    ...(check.recreate.length > 0 ? [text.willRecreate(check.recreate)] : []),
    ...(check.added.length > 0 ? [text.willAdd(check.added)] : []),
    ...(check.removed.length > 0 ? [text.willRemove(check.removed)] : []),
  ];
  return (
    <>
      <p className="small muted">
        <span className="install-tick">✓</span> {text.reads}
      </p>
      {check.warnings.map((warning) => (
        <p key={warning} className="small text-warning">
          {warning}
        </p>
      ))}
      <p className="compose-changes small" role="status">
        {actions.length === 0 ? (
          text.nothingToDo
        ) : (
          <>
            <strong>{text.applying}</strong> {actions.join(", ")}
            {check.unchanged.length > 0 && `. ${text.leftAlone(check.unchanged)}`}.
          </>
        )}
      </p>
    </>
  );
}

const ask = TEXT.stacks.ask;
const ASKED = { discard: "discard", putBack: "put_back", rebuild: "rebuild", recreate: "recreate" } as const;
type Asked = (typeof ASKED)[keyof typeof ASKED];
interface Question {
  title: string;
  tone: BandTone;
  icon: IconName;
  facts: BandFact[];
  warning?: string;
  confirmLabel: string;
  go: () => void;
}

interface Draft {
  text: string;
  hash: StackFile["hash"];
}

/**
 * A Compose app's real files, in place: edit, have the host's own Compose say what that would change, then save, or
 * save and recreate. Saving alone touches no container. A failed recreate shows why, and the last file is one click.
 */
export function ComposePanel({
  hostId,
  project,
  readOnly,
  hostLabel,
  onClose,
}: {
  hostId: string;
  project: string;
  readOnly: boolean;
  // Named in what it asks, where the caller knows it.
  hostLabel?: string;
  onClose?: () => void;
}) {
  const queryClient = useQueryClient();
  const key = ["stack-files", hostId, project];
  const read = useQuery({
    queryKey: key,
    queryFn: () => askStack(hostId, project, { kind: STACK_ASK.read }),
    staleTime: 0,
    gcTime: 0,
  });
  const files = read.data?.files ?? null;
  // Each draft with the hash of the file it was begun from. That hash goes with it when saved, whatever the list was
  // refreshed to since: the host refuses a file that changed under a draft, and this one cannot replace it unseen.
  const [edits, setEdits] = useState<ReadonlyMap<string, Draft>>(new Map());
  // What a check said, with what it was a check of: an answer is only ever shown beside the input it was given for.
  const [reviewed, setReviewed] = useState<{ of: string; check: StackCheck | null } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // What loses edits, replaces files or interrupts what runs waits for a yes, above the panel's own buttons. The
  // question is of the files and drafts as they were when it was asked: once either changes, it is asked again.
  const [asking, setAsking] = useState<{ what: Asked; of: string } | null>(null);
  const stackJob = useStackJob(hostId);
  const textOf = (file: StackFile) => edits.get(file.path)?.text ?? file.text ?? "";
  const edited: EditedStackFile[] = (files?.files ?? []).flatMap((file) => {
    const draft = edits.get(file.path);
    return draft === undefined || draft.text === (file.text ?? "") ? [] : [{ path: file.path, ...draft }];
  });
  // Drafts begun from a file that is no longer what the host holds: saved by someone else since.
  const overtaken = new Set(
    (files?.files ?? [])
      .filter((file) => edited.some((draft) => draft.path === file.path && draft.hash !== file.hash))
      .map(({ path }) => path),
  );
  const changed = edited.length > 0;
  // Everything a check is of: each draft in full, and each file as the host last gave it.
  const reviewKey = JSON.stringify([edited, (files?.files ?? []).map(({ path, hash }) => [path, hash])]);
  // Which look at the files and drafts a check must be of: counted up each time either changes. A check asked for an
  // earlier look came too late and is not taken, though the text has since come back to what it was then.
  const look = useRef(0);
  const asked = useMutation({
    mutationFn: ({ candidates }: { of: string; lookedAs: number; candidates: EditedStackFile[] }) =>
      askStack(hostId, project, { kind: STACK_ASK.check, files: candidates }),
    onSuccess: (answer, { of, lookedAs }) => {
      if (lookedAs === look.current) setReviewed({ of, check: answer.check ?? null });
    },
  });
  // Null from the moment a draft or a file changes until that very input has been checked.
  const check = reviewed?.of === reviewKey ? reviewed.check : null;
  // What the files would do, as they stand: on opening too, as a file can already differ from what runs.
  useEffect(() => {
    // Every change ends what was checked and what was being asked: text typed away and back is checked again, and a
    // yes is given again, before anything is saved or recreated on it.
    look.current += 1;
    setReviewed(null);
    setAsking(null);
    if (files === null) return undefined;
    const lookedAs = look.current;
    const timer = setTimeout(
      () => asked.mutate({ of: reviewKey, lookedAs, candidates: edited }),
      CHECK_DELAY_MILLISECONDS,
    );
    return () => clearTimeout(timer);
  }, [reviewKey, files === null]);
  const reload = () => queryClient.invalidateQueries({ queryKey: key });
  const save = useMutation({
    mutationFn: (sent: EditedStackFile[]) => askStack(hostId, project, { kind: STACK_ASK.save, files: sent }),
  });
  const restore = useMutation({
    mutationFn: () => askStack(hostId, project, { kind: STACK_ASK.restore }),
    onSuccess: async (answer) => {
      if (answer.error !== null) return;
      setNote(text.putBackDone);
      stackJob.forget();
      setEdits(new Map());
      await reload();
    },
  });
  const saved = async () => {
    const sent = edited;
    const answer = await save.mutateAsync(sent);
    if (answer.error !== null) return false;
    await reload();
    const now = queryClient.getQueryData<StackAnswer>(key)?.files?.files ?? [];
    // What was typed while it saved is kept, begun now from the file this save wrote, where the host shows that very
    // file. Where it shows another, someone saved in between, or it could not be read again: the draft keeps the hash
    // it was begun from, which the host then refuses, so it cannot replace what nobody here has seen.
    setEdits((latest) => {
      const kept = new Map<string, Draft>();
      for (const [path, draft] of latest) {
        const wasSent = sent.find((file) => file.path === path);
        if (wasSent?.text === draft.text) continue;
        const written = now.find((file) => file.path === path);
        const isThisSave = wasSent !== undefined && written !== undefined && written.text === wasSent.text;
        kept.set(path, isThisSave ? { ...draft, hash: written.hash } : draft);
      }
      return kept;
    });
    return true;
  };
  const saveOnly = async () => {
    if (await saved()) setNote(text.saved);
  };
  const saveAndRecreate = async () => {
    setNote(null);
    if (changed && !(await saved())) return;
    stackJob.start.mutate({ action: JOB_ACTION.stackUp, project });
  };
  if (read.isPending) return <p className="small muted compose-panel">{text.loading}</p>;
  // Files read before stay on the screen, with any drafts, when a later read fails: the failure is said below them.
  if (files === null && read.error) return <ErrorNotice error={read.error} />;
  if (files === null) return <p className="small text-danger compose-panel">{read.data?.error}</p>;
  const canSave = !readOnly && check?.problem === null && !save.isPending;
  const raise = (what: Asked) => setAsking({ what, of: reviewKey });
  const job = stackJob.job;
  const failed = job !== null && job.status === JOB_STATUS.failed;
  const hasPrevious = files.files.some((file) => file.hasPrevious);
  const nameOf = (path: string) => (path.startsWith(`${files.folder}/`) ? path.slice(files.folder.length + 1) : path);
  const editedNames = edited.map(({ path }) => nameOf(path));
  const previousNames = files.files.filter((file) => file.hasPrevious).map(({ path }) => nameOf(path));
  // What Compose's own check says a recreate would do, as the line above the buttons says it.
  const where: BandFact[] = hostLabel === undefined ? [] : [{ tone: FACT_TONE.now, fact: ask.onHost(hostLabel) }];
  const recreateFacts: BandFact[] = [
    ...(changed ? [{ tone: FACT_TONE.kept, fact: ask.saves(editedNames) }] : []),
    ...(check === null || check.problem !== null
      ? []
      : [
          ...(check.recreate.length > 0 ? [{ tone: FACT_TONE.now, fact: text.willRecreate(check.recreate) }] : []),
          ...(check.added.length > 0 ? [{ tone: FACT_TONE.now, fact: text.willAdd(check.added) }] : []),
          ...(check.removed.length > 0 ? [{ tone: FACT_TONE.now, fact: text.willRemove(check.removed) }] : []),
          ...(check.unchanged.length > 0 ? [{ tone: FACT_TONE.kept, fact: text.leftAlone(check.unchanged) }] : []),
        ]),
    ...where,
  ];
  const changesNothing = check !== null && check.recreate.length + check.added.length + check.removed.length === 0;
  const questions: Record<Asked, Question> = {
    [ASKED.discard]: {
      title: ask.discard,
      tone: BAND_TONE.danger,
      icon: "trash",
      facts: [
        { tone: FACT_TONE.goes, fact: ask.discardGoes(editedNames) },
        { tone: FACT_TONE.kept, fact: ask.discardKept },
      ],
      confirmLabel: ask.discardButton,
      go: () => setEdits(new Map()),
    },
    [ASKED.putBack]: {
      title: ask.putBack(project),
      tone: BAND_TONE.warning,
      icon: "history",
      facts: [{ tone: FACT_TONE.goes, fact: ask.putBackGoes(previousNames) }, ...where],
      warning: ask.putBackMeans,
      confirmLabel: ask.putBackButton,
      go: () => restore.mutate(),
    },
    [ASKED.rebuild]: {
      title: ask.rebuild(project),
      tone: BAND_TONE.warning,
      icon: "rotateCw",
      facts: where,
      warning: ask.rebuildMeans,
      confirmLabel: ask.rebuildButton,
      go: () => stackJob.start.mutate({ action: JOB_ACTION.stackRebuild, project }),
    },
    [ASKED.recreate]: {
      title: changed ? ask.saveAndRecreate(project) : ask.recreate(project),
      tone: BAND_TONE.warning,
      icon: "rotateCw",
      facts: recreateFacts,
      warning: changesNothing ? ask.nothingChanges : ask.recreateMeans,
      confirmLabel: changed ? text.saveAndRecreate : text.recreate,
      go: () => void saveAndRecreate(),
    },
  };
  const stillAsked = asking?.of === reviewKey ? asking.what : null;
  const unreviewed = stillAsked === ASKED.recreate && !canSave;
  const question = stillAsked === null || unreviewed ? null : questions[stillAsked];
  return (
    <div className="compose-panel">
      <p className="small">
        <span className="mono">{text.title(files.folder)}</span> <span className="muted">· {text.real}</span>
      </p>
      <div className="compose-panes">
        {files.files.map((file) => {
          const name = file.path.startsWith(`${files.folder}/`) ? file.path.slice(files.folder.length + 1) : file.path;
          const isEdited = edited.some(({ path }) => path === file.path);
          const change = (next: string) => {
            setNote(null);
            // A draft keeps what it was begun from, a file that was not there (no hash) included: one made on the
            // host since is not adopted by the next keystroke.
            setEdits((latest) => {
              const begun = latest.get(file.path);
              return new Map(latest).set(file.path, { text: next, hash: begun === undefined ? file.hash : begun.hash });
            });
          };
          return (
            <div
              key={file.path}
              className={file.kind === STACK_FILE_KIND.compose ? "compose-pane wide" : "compose-pane"}
            >
              <div className="compose-pane-head mono small">
                {name}
                {isEdited && <span className="text-warning">{text.edited}</span>}
                {overtaken.has(file.path) && <span className="text-danger">{text.overtaken}</span>}
              </div>
              {file.kind === STACK_FILE_KIND.compose ? (
                <textarea
                  className="mono compose-text"
                  aria-label={name}
                  value={textOf(file)}
                  readOnly={readOnly}
                  spellCheck={false}
                  onChange={(event) => change(event.target.value)}
                />
              ) : (
                <EnvFile file={file} value={textOf(file)} onChange={change} disabled={readOnly} />
              )}
            </div>
          );
        })}
      </div>
      <div className="compose-actions">
        <CheckLine check={check} checking={!asked.isError} />
        {readOnly && <p className="small muted">{TEXT.stacks.readOnly}</p>}
        {note !== null && (
          <p className="small" role="status">
            {note}
          </p>
        )}
        {save.data?.error != null && <p className="small text-danger">{save.data.error}</p>}
        {restore.data?.error != null && <p className="small text-danger">{restore.data.error}</p>}
        {stackJob.running && <p className="small muted">{text.recreating}</p>}
        <JobProblem job={null} lost={stackJob.lost} />
        {job !== null && !isWaiting(job) && (
          <div role="status">
            <p className={failed ? "small text-danger" : "small"}>{job.outcome}</p>
            {failed && job.output !== null && <pre className="mono compose-problem">{job.output}</pre>}
          </div>
        )}
        <ErrorNotice error={asked.error ?? save.error ?? restore.error ?? stackJob.start.error ?? read.error} />
        {!readOnly && question !== null && (
          <ConfirmBand
            key={stillAsked}
            title={question.title}
            tone={question.tone}
            icon={question.icon}
            facts={question.facts}
            {...(question.warning === undefined ? {} : { warning: question.warning })}
            confirmLabel={question.confirmLabel}
            onCancel={() => setAsking(null)}
            onConfirm={() => {
              setAsking(null);
              question.go();
            }}
          />
        )}
        {!readOnly && (
          <div className="compose-foot">
            {!changed && onClose !== undefined && (
              <button type="button" onClick={onClose}>
                {TEXT.stacks.update.cancel}
              </button>
            )}
            <span className="compose-grow" />
            {changed && (
              <button type="button" className="danger" onClick={() => raise(ASKED.discard)}>
                {text.discard}
              </button>
            )}
            {hasPrevious && (failed || !changed) && (
              <button
                type="button"
                disabled={restore.isPending || stackJob.running}
                onClick={() => raise(ASKED.putBack)}
              >
                {text.putBack}
              </button>
            )}
            {files.builds && (
              <button type="button" disabled={stackJob.running || changed} onClick={() => raise(ASKED.rebuild)}>
                {text.rebuild}
              </button>
            )}
            <button type="button" disabled={!changed || !canSave || stackJob.running} onClick={() => void saveOnly()}>
              {text.save}
            </button>
            <button
              type="button"
              className="primary"
              disabled={!canSave || stackJob.running}
              onClick={() => raise(ASKED.recreate)}
            >
              {changed ? text.saveAndRecreate : text.recreate}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
