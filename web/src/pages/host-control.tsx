import { MaintenanceDialog } from "../components/maintenance-dialog.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import {
  API_ROUTES,
  apiPath,
  type HostControlChange,
  type HostCleanupsView,
  type HostControlView,
  type HostView,
  type JobView,
} from "../../../src/shared/api.js";
import {
  HOST_RESTART_CHOICES,
  HOST_UPDATE_CHOICES,
  IMAGE_CLEANUP,
  IMAGE_CLEANUPS,
  JOB_ACTION,
  JOB_STATUS,
  type ImageCleanup,
} from "../../../src/shared/constants.js";
import { api } from "../api-client.js";
import { ChoiceCard, choicesOf } from "../components/choice-card.js";
import { ErrorNotice, Loading, TimeAgo } from "../components/common.js";
import { isWaiting } from "../components/container-actions.js";
import { PATHS, TEXT } from "../constants.js";
import { dayIn } from "../format.js";
import { SavedNote, useSavedNote } from "../components/saved-note.js";

export const hostControlQuery = (hostId: string) => ({
  queryKey: ["host-control", hostId],
  queryFn: () => api<HostControlView>("GET", apiPath(API_ROUTES.hostControl, { hostId })),
});

// When the next clean-up runs, or why none comes.
function cleanupLine(view: HostControlView, host: HostView): string {
  const text = TEXT.hostControl;
  if (view.imageCleanup === IMAGE_CLEANUP.off) {
    return text.never;
  }
  if (host.dryRun !== false) {
    return text.watchOnly;
  }
  return view.nextCleanupAt === null
    ? text.keeps
    : `${text.nextRun(dayIn(view.nextCleanupAt, view.timeZone))} ${text.keeps}`;
}

type CleanupKind = keyof typeof TEXT.hostControl.history.kinds;
const CLEANUP_KINDS: readonly CleanupKind[] = ["scheduled", "nightly", "networks", "fullDisk"];

// Which of the clean-ups a job was: a run for a full disk carries that disk's task, the schedule's carries none.
function kindOf(job: JobView): CleanupKind {
  if (job.action === JOB_ACTION.removeImages) return "nightly";
  if (job.action === JOB_ACTION.removeNetworks) return "networks";
  return job.taskId === null ? "scheduled" : "fullDisk";
}

// One clean-up: which it was, when, and what it did in its own words; one that fell short reads as a warning.
function CleanupLine({ job, counts = false }: { job: JobView; counts?: boolean }) {
  const fellShort = job.status === JOB_STATUS.failed;
  return (
    <li className={fellShort ? "text-warning small" : "muted small"} role={fellShort ? "status" : undefined}>
      <strong>{TEXT.hostControl.history.kinds[kindOf(job)]}</strong>
      {TEXT.separator}
      <TimeAgo timestamp={job.completedAt ?? job.createdAt} />
      {TEXT.separator}
      {isWaiting(job) ? TEXT.actions.waiting : job.outcome}
      {counts && job.output !== null && <div className="mono faint">{job.output}</div>}
    </li>
  );
}

/**
 * What the host's own clean-ups last did, each kind on its own line so a run for a full disk or a nightly removal
 * never hides the schedule's; further back in a fold, with every count each job kept.
 */
function CleanupHistory({ cleanups }: { cleanups: HostCleanupsView }) {
  const text = TEXT.hostControl.history;
  const latest = CLEANUP_KINDS.map((kind) => cleanups[kind]).filter((job) => job !== null);
  return (
    <section className="cleanup-history" aria-label={text.title}>
      <h4 className="small">{text.title}</h4>
      {latest.length === 0 && <p className="muted small">{text.none}</p>}
      <ul className="plain-list">
        {latest.map((job) => (
          <CleanupLine key={job.id} job={job} />
        ))}
      </ul>
      {cleanups.recent.length > latest.length && (
        <details className="fold">
          <summary className="small">{text.earlier(cleanups.recent.length)}</summary>
          <ul className="plain-list">
            {cleanups.recent.map((job) => (
              <CleanupLine key={job.id} job={job} counts />
            ))}
          </ul>
        </details>
      )}
      {latest.length > 0 && (
        <p className="small">
          <Link to={PATHS.audit}>{text.activity}</Link>
        </p>
      )}
    </section>
  );
}

/**
 * What Autoheal may do on a host besides what a container is set to on its own: when one dies, when a
 * new image is out, and when the images no container uses are removed. The host's .env has the last word.
 */
export function HostControl({ host }: { host: HostView }) {
  const queryClient = useQueryClient();
  const control = useQuery(hostControlQuery(host.id));
  const saved = useSavedNote();
  const save = useMutation({
    mutationFn: (change: HostControlChange) =>
      api<HostControlView>("PUT", apiPath(API_ROUTES.hostControl, { hostId: host.id }), change),
    onSuccess: (view) => {
      queryClient.setQueryData(hostControlQuery(host.id).queryKey, view);
      // A container without its own choice follows the host's.
      void queryClient.invalidateQueries({ queryKey: ["containers"] });
      saved.show();
    },
  });
  const view = control.data;
  const text = TEXT.hostControl;
  if (view === undefined) {
    return control.error ? <ErrorNotice error={control.error} /> : <Loading />;
  }
  return (
    <section className="host-control" aria-labelledby="host-control-title">
      <header className="section-head">
        <h2 id="host-control-title">{text.title(host.label)}</h2>
        <SavedNote shown={saved.shown} />
      </header>
      {host.dryRun !== false && <p className="notice warning">{host.dryRun === null ? text.unknown : text.watching}</p>}
      <p>
        <Link to={`${PATHS.replays}?hostId=${encodeURIComponent(host.id)}#policy-rehearsal`}>
          Rehearse recovery policy
        </Link>
      </p>
      <MaintenanceDialog hostId={host.id} />
      <div className="choice-cards">
        <ChoiceCard
          title={text.restartTitle}
          name={`restart-${host.id}`}
          choices={choicesOf(HOST_RESTART_CHOICES, text.restartChoices)}
          chosen={view.restartDefault}

          onChoose={(restartDefault) => save.mutate({ restartDefault })}
        />
        <ChoiceCard
          title={text.updateTitle}
          name={`update-${host.id}`}
          choices={choicesOf(HOST_UPDATE_CHOICES, text.updateChoices)}
          chosen={view.updateDefault}

          onChoose={(updateDefault) => save.mutate({ updateDefault })}
        />
        <section className="card choice-card">
          <h3>{text.cleanupTitle}</h3>
          <label className="cleanup-often">
            {text.howOften}
            <select
              value={view.imageCleanup}

              onChange={(event) => save.mutate({ imageCleanup: event.target.value as ImageCleanup })}
            >
              {IMAGE_CLEANUPS.map((choice) => (
                <option key={choice} value={choice}>
                  {text.cleanups[choice]}
                </option>
              ))}
            </select>
          </label>
          {view.imageCleanup !== IMAGE_CLEANUP.off && (
            <label className="choice-option build-cache">
              <input
                type="checkbox"
                checked={view.clearBuildCache}

                onChange={(event) => save.mutate({ clearBuildCache: event.target.checked })}
              />
              <span className="choice-words">{text.buildCache}</span>
            </label>
          )}
          {view.imageCleanup !== IMAGE_CLEANUP.off && (
            <label className="choice-option build-cache" title={text.leftNetworksNote}>
              <input
                type="checkbox"
                checked={view.clearLeftNetworks}

                onChange={(event) => save.mutate({ clearLeftNetworks: event.target.checked })}
              />
              <span className="choice-words">{text.leftNetworks}</span>
            </label>
          )}
          <p className="small faint cleanup-line">{cleanupLine(view, host)}</p>
          {view.imageCleanup !== IMAGE_CLEANUP.off && host.dryRun === false && (
            <p className="small faint">{text.replacedGo}</p>
          )}
          {view.missedCleanup !== null && (
            <p className="text-warning small" role="alert">
              {text.missed(dayIn(view.missedCleanup.opensAt, view.timeZone), view.missedCleanup.attempts)}
              {view.missedCleanup.lastOutcome !== null && ` ${text.missedLast(view.missedCleanup.lastOutcome)}`}
            </p>
          )}
          <CleanupHistory cleanups={view.cleanups} />
        </section>
      </div>
      <ErrorNotice error={save.error} />
    </section>
  );
}
