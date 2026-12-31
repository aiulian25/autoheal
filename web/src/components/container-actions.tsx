import { OperationImpactReview } from "./dependency-map.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import {
  API_ROUTES,
  JOB_QUERY,
  apiPath,
  hasUpdate,
  isStoppable,
  updateVersions,
  type ContainerView,
  type JobView,
} from "../../../src/shared/api.js";
import {
  CONTAINER_STATE_PAUSED,
  CONTAINER_STATE_RUNNING,
  JOB_ACTION,
  JOB_EXPIRED,
  JOB_STATUS,
  OLD_CONTAINER_SUFFIX,
  type ContainerAction as AnyContainerAction,
} from "../../../src/shared/constants.js";
import { api } from "../api-client.js";
import { waitsForYes, type AskedAction } from "../ask-first.js";
import { AskBand } from "./ask-band.js";
import { JOB_REFRESH_MILLISECONDS, TEXT } from "../constants.js";
import { releaseNotesLink } from "../release-links.js";
import { Badge, ErrorNotice, FollowedLog, PlainText, TimeAgo } from "./common.js";
import { Icon, type IconName } from "./icons.js";

type ContainerAction = Exclude<AnyContainerAction, typeof JOB_ACTION.checkUpdates>;

export const isWaiting = (job: JobView) => job.status === JOB_STATUS.pending || job.status === JOB_STATUS.delivered;

/**
 * A job that was accepted, followed by its own id until it ends, however many jobs of its host come after it. `lost`
 * is why it could not be looked at again, when it could not: what it came to is then not known.
 */
export function useFollowedJob(accepted: JobView | null | undefined) {
  const query = useQuery({
    queryKey: ["job", accepted?.id],
    queryFn: () => api<JobView>("GET", apiPath(API_ROUTES.job, { jobId: accepted!.id })),
    enabled: accepted != null,
    staleTime: 0,
    refetchInterval: (latest) =>
      latest.state.data === undefined || isWaiting(latest.state.data) ? JOB_REFRESH_MILLISECONDS : false,
  });
  return { job: accepted == null ? null : (query.data ?? accepted), lost: query.error };
}

/**
 * Why a job that was followed did not do what was asked: it failed, it was never taken, or it can no longer be looked
 * at. Nothing while it is on its way, or once it has succeeded. Nothing here asks for it again.
 */
export function JobProblem({ job, lost }: { job: JobView | null; lost: unknown }) {
  if (lost != null) {
    return (
      <div role="alert">
        <ErrorNotice error={lost} />
        <p className="small muted">{TEXT.actions.lost}</p>
      </div>
    );
  }
  if (job === null || isWaiting(job) || job.status === JOB_STATUS.succeeded) return null;
  if (job.status === JOB_STATUS.expired) {
    return (
      <p className="text-danger small" role="alert">
        {job.outcome ?? JOB_EXPIRED} {TEXT.actions.neverTaken}
      </p>
    );
  }
  return (
    <p className="text-danger small" role="alert">
      {job.outcome ?? TEXT.actions.failedUnsaid}
    </p>
  );
}

export const jobsQuery = (hostId: string, containerName: string) => ({
  queryKey: ["jobs", hostId, containerName],
  queryFn: () =>
    api<JobView[]>(
      "GET",
      `${API_ROUTES.jobs}?${new URLSearchParams({ [JOB_QUERY.hostId]: hostId, [JOB_QUERY.containerName]: containerName })}`,
    ),
});

const ACTION_ICONS: Partial<Record<ContainerAction, IconName>> = {
  [JOB_ACTION.restart]: "rotateCw",
  [JOB_ACTION.start]: "play",
  [JOB_ACTION.stop]: "square",
  [JOB_ACTION.pause]: "pause",
  [JOB_ACTION.unpause]: "play",
  [JOB_ACTION.update]: "circleArrowUp",
  [JOB_ACTION.remove]: "trash",
};

// Under a row, with room for all of them: what a person can ask of it there, its logs being a tab of their own.
function panelActionsFor(container: ContainerView, parked: boolean): ContainerAction[] {
  if (container.handsOff !== null) return [];
  if (container.recovery !== undefined)
    return actionsFor(container, parked).filter((action) => action !== JOB_ACTION.logs);
  const running = container.state === CONTAINER_STATE_RUNNING;
  const paused = container.state === CONTAINER_STATE_PAUSED;
  // One Docker keeps starting again is not stopped: stopping it is the way out of its loop.
  const stopped = !isStoppable(container) && !paused;
  return [
    JOB_ACTION.restart,
    stopped ? JOB_ACTION.start : JOB_ACTION.stop,
    ...(running ? [JOB_ACTION.pause] : []),
    ...(paused ? [JOB_ACTION.unpause] : []),
    JOB_ACTION.update,
    JOB_ACTION.recreate,
    ...(parked ? [JOB_ACTION.rollBack] : []),
    JOB_ACTION.remove,
  ];
}

// One Docker keeps starting again can be stopped or removed, never started: it is neither running nor stopped.
function lifecycleActionsOf(container: ContainerView): ContainerAction[] {
  if (container.state === CONTAINER_STATE_RUNNING) return [JOB_ACTION.restart, JOB_ACTION.stop, JOB_ACTION.logs];
  if (isStoppable(container)) return [JOB_ACTION.stop, JOB_ACTION.remove, JOB_ACTION.logs];
  return [JOB_ACTION.start, JOB_ACTION.remove, JOB_ACTION.logs];
}

function actionsFor(container: ContainerView, parked: boolean): ContainerAction[] {
  // Its host would refuse anything but reading.
  if (container.handsOff !== null) {
    return [JOB_ACTION.logs];
  }
  if (container.recovery !== undefined) {
    return container.recovery.owner === container.name ? [JOB_ACTION.rollBack, JOB_ACTION.logs] : [JOB_ACTION.logs];
  }
  const actions = lifecycleActionsOf(container);
  if (hasUpdate(container)) {
    actions.push(JOB_ACTION.update);
  }
  if (parked) {
    actions.push(JOB_ACTION.rollBack);
  }
  return actions;
}

export function LatestJob({ job }: { job: JobView }) {
  return (
    <div className="stack small">
      <span className="row">
        <Badge value={job.status} />
        <span>{TEXT.actions.names[job.action]}</span>
        <span className="muted">
          {TEXT.actions.by(job.requestedBy)}
          {TEXT.separator}
          <TimeAgo timestamp={job.completedAt ?? job.createdAt} />
        </span>
      </span>
      {isWaiting(job) && <span className="muted">{TEXT.actions.waiting}</span>}
      {job.outcome !== null && <span>{job.outcome}</span>}
      {job.output !== null && (isWaiting(job) ? <FollowedLog text={job.output} /> : <PlainText text={job.output} />)}
    </div>
  );
}

/**
 * A container's actions where you see it: on its task, on its host's page. The host's runner
 * runs them within seconds and has the last word (protected containers, dry-run).
 */
export function ContainerActions({
  container,
  taskId,
  parked,
  tools,
}: {
  container: ContainerView;
  taskId?: string;
  // An update left the old container aside: it can be put back.
  parked: boolean;
  // Under its row: every action with its icon, and what else opens there, its logs being a tab of their own.
  tools?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const [asked, setAsked] = useState<AskedAction | null>(null);
  const inPanel = tools !== undefined;
  const actions = inPanel ? panelActionsFor(container, parked) : actionsFor(container, parked);
  const [reviewing, setReviewing] = useState<typeof JOB_ACTION.update | typeof JOB_ACTION.rollBack | null>(null);
  const jobs = useQuery({
    ...jobsQuery(container.hostId, container.name),
    refetchInterval: (query) => (query.state.data?.some(isWaiting) ? JOB_REFRESH_MILLISECONDS : false),
  });
  const run = useMutation({
    mutationFn: ({ action, previewId }: { action: ContainerAction; previewId?: string }) =>
      api<JobView>(
        "POST",
        apiPath(API_ROUTES.containerActions, { hostId: container.hostId, containerName: container.name }),
        { action, ...(taskId === undefined ? {} : { taskId }), ...(previewId ? { previewId } : {}) },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["jobs", container.hostId, container.name] });
      void queryClient.invalidateQueries({ queryKey: ["task"] });
    },
  });
  const proceed = (action: ContainerAction) => {
    if (action === JOB_ACTION.update || action === JOB_ACTION.rollBack) setReviewing(action);
    else run.mutate({ action });
  };
  // Rolling back puts the container's data back as it was, and what changed since is lost: asked first. So is a
  // removal, a recreation, and a stop where this browser chose that.
  const ask = (action: ContainerAction) => {
    if (waitsForYes(action, 1)) setAsked(action);
    else proceed(action);
  };
  const latest = inPanel ? jobs.data?.find((job) => job.action !== JOB_ACTION.logs) : jobs.data?.[0];
  return (
    <div className="stack">
      {container.recovery !== undefined && (
        <p className="notice warning small" role="status">
          {TEXT.actions.recovery(container.recovery.owner)}
        </p>
      )}
      {(actions.length > 0 || inPanel) && (
        <div
          className={inPanel ? "row panel-actions" : "row"}
          role="group"
          aria-label={TEXT.actions.label(container.name)}
        >
          {actions
            .filter((action) => !inPanel || action !== JOB_ACTION.remove)
            .map((action) => (
              <button
                key={action}
                type="button"
                className={action === JOB_ACTION.update && !inPanel ? "primary" : undefined}
                disabled={run.isPending || (action === JOB_ACTION.update && !hasUpdate(container))}
                onClick={() => ask(action)}
              >
                {inPanel && ACTION_ICONS[action] !== undefined && <Icon name={ACTION_ICONS[action]} />}
                {TEXT.actions.names[action]}
              </button>
            ))}
          {inPanel && <span className="panel-separator" aria-hidden="true" />}
          {tools}
          {inPanel && actions.includes(JOB_ACTION.remove) && (
            <button
              type="button"
              className="danger panel-remove"
              disabled={run.isPending}
              onClick={() => ask(JOB_ACTION.remove)}
            >
              <Icon name="trash" />
              {TEXT.actions.names[JOB_ACTION.remove]}
            </button>
          )}
        </div>
      )}
      {container.handsOff !== null && (
        <span className="muted small">{TEXT.actions.handsOff[container.handsOff](container.hostLabel)}</span>
      )}
      {latest !== undefined && <LatestJob job={latest} />}
      {reviewing && (
        <OperationImpactReview
          hostId={container.hostId}
          action={reviewing}
          names={[container.name]}
          onCancel={() => setReviewing(null)}
          onConfirm={(previews) => {
            run.mutate({ action: reviewing, previewId: previews[container.name] });
            setReviewing(null);
          }}
        />
      )}
      {asked !== null && (
        <AskBand
          key={asked}
          asked={{ action: asked, targets: [container] }}
          onCancel={() => setAsked(null)}
          onConfirm={() => {
            setAsked(null);
            proceed(asked);
          }}
        />
      )}
      <ErrorNotice error={run.error ?? jobs.error} />
    </div>
  );
}

/** Whether an update left this container's old one aside, to roll back to. */
export const hasParked = (container: ContainerView, siblings: readonly ContainerView[]) =>
  container.recovery?.owner === container.name ||
  siblings.some((sibling) => sibling.name === `${container.name}${OLD_CONTAINER_SUFFIX}`);

// What the new version changed: its release notes where its project's host is known, else its source as it is. The
// newer image's labels say where its project is, or failing that the running image's.
function releaseNotesOf(container: ContainerView): { link: string; label: string } | null {
  const source = container.update.remote?.source ?? container.source;
  if (source === null) {
    return null;
  }
  const notes = releaseNotesLink(source, container.update.remote?.version ?? null);
  return notes === null
    ? { link: source, label: TEXT.updates.source }
    : { link: notes, label: TEXT.updates.releaseNotes };
}

/**
 * What a waiting update brings, as its images say: both versions, when the new one was built, and where to
 * read what changed. The fallback when they say none of it.
 */
export function ImageVersions({ container, fallback = null }: { container: ContainerView; fallback?: ReactNode }) {
  const versions = updateVersions(container);
  const notes = releaseNotesOf(container);
  const built = container.update.remote?.createdAt ?? null;
  if (versions === null && built === null && notes === null) {
    return fallback;
  }
  const parts = [
    versions === null ? null : <span key="versions">{TEXT.updates.versions(versions.from, versions.to)}</span>,
    built === null ? null : (
      <span key="built">
        {TEXT.updates.built} <TimeAgo timestamp={built} />
      </span>
    ),
    notes === null ? null : (
      <a key="notes" href={notes.link} target="_blank" rel="noopener noreferrer">
        {notes.label}
      </a>
    ),
  ].filter((part) => part !== null);
  return (
    <span className="small muted image-versions">
      {parts.flatMap((part, index) => (index === 0 ? [part] : [TEXT.separator, part]))}
    </span>
  );
}

// The app's own page, from its homepage.href label: one click away, in a new tab.
export function WebLink({ container }: { container: ContainerView }) {
  if (container.link === null) {
    return null;
  }
  return (
    <a
      className="small"
      href={container.link}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={TEXT.containers.openApp(container.name)}
    >
      {TEXT.updates.openLink}
    </a>
  );
}
