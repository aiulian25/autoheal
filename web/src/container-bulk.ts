import { OperationImpactReview } from "./components/dependency-map.js";
import type { PreviewAction } from "../../src/shared/topology.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createElement, useEffect, useState } from "react";
import {
  API_ROUTES,
  apiPath,
  hasUpdate,
  isStoppable,
  JOB_IDS_SEPARATOR,
  JOB_QUERY,
  type ContainerView,
  type HostVolumesView,
  type JobView,
} from "../../src/shared/api.js";
import {
  CONTAINER_STATE_PAUSED,
  CONTAINER_STATE_RUNNING,
  HANDS_OFF,
  JOB_ACTION,
  JOB_IDS_PER_ASK,
  JOB_STATUS,
  KEPT_ASIDE_ACTIONS,
} from "../../src/shared/constants.js";
import { api } from "./api-client.js";
import { isWaiting } from "./components/container-actions.js";
import { BULK_REFRESH_MILLISECONDS } from "./constants.js";

/** What the ticked containers can be asked at once, in the order the bar offers it. */
export const BULK_ACTIONS = [
  JOB_ACTION.restart,
  JOB_ACTION.start,
  JOB_ACTION.stop,
  JOB_ACTION.pause,
  JOB_ACTION.unpause,
  JOB_ACTION.update,
  JOB_ACTION.checkUpdates,
  JOB_ACTION.remove,
] as const;
export type BulkAction = (typeof BULK_ACTIONS)[number];
// What one row can ask besides: its recent logs, which only read.
export type RowAction = BulkAction | typeof JOB_ACTION.logs | typeof JOB_ACTION.rollBack;

const isRunning = (container: ContainerView) => container.state === CONTAINER_STATE_RUNNING;
const isPaused = (container: ContainerView) => container.state === CONTAINER_STATE_PAUSED;
// Neither running nor between the two (paused, restarting): what starting is for.
export const isStopped = (container: ContainerView) => !isStoppable(container) && !isPaused(container);

const FITS: Record<BulkAction, (container: ContainerView) => boolean> = {
  [JOB_ACTION.restart]: isRunning,
  [JOB_ACTION.start]: isStopped,
  [JOB_ACTION.stop]: isStoppable,
  [JOB_ACTION.pause]: isRunning,
  [JOB_ACTION.unpause]: isPaused,
  [JOB_ACTION.update]: hasUpdate,
  // The host's check covers every image on it, the ticked ones among them.
  [JOB_ACTION.checkUpdates]: () => true,
  // A running one is stopped first.
  [JOB_ACTION.remove]: () => true,
};

// What the host lets be changed from here: anything it keeps no hands off, and the old container an update kept aside,
// which a person may start, stop or remove.
const changeable = (action: BulkAction, container: ContainerView) =>
  container.handsOff === null || (container.handsOff === HANDS_OFF.parked && KEPT_ASIDE_ACTIONS.has(action));

/** The ticked containers an action reaches: those that may be changed from here, and of those the ones it fits. */
export const targetsOf = (action: BulkAction, ticked: readonly ContainerView[]) =>
  ticked.filter(
    (container) => changeable(action, container) && container.recovery === undefined && FITS[action](container),
  );

/**
 * What one look at a bulk action's jobs brought: the jobs it could read, and the ids it could not, with why. A turn
 * that fails takes nothing from the turns that answered.
 */
export interface BulkRead {
  jobs: JobView[];
  unread: string[];
  error: unknown;
}

/**
 * How the jobs one bulk action asked for are going, from those jobs as the dashboard last said; all waiting until it
 * has. One it no longer lists (`unknown`) waits no more: nothing can be said of it. One whose status could not be read
 * this time (`unread`) is not known either way: it is neither done nor gone, and is asked about again.
 */
export function progressOf(jobIds: readonly string[], read: BulkRead | undefined) {
  if (read === undefined)
    return { waiting: jobIds.length, succeeded: 0, failed: [], unknown: 0, unread: 0, error: null };
  const listed = read.jobs.filter((job) => jobIds.includes(job.id));
  const ended = listed.filter((job) => !isWaiting(job));
  const failed = ended.filter((job) => job.status !== JOB_STATUS.succeeded);
  const known = new Set(listed.map(({ id }) => id));
  const unread = read.unread.filter((id) => jobIds.includes(id) && !known.has(id)).length;
  return {
    waiting: listed.length - ended.length,
    succeeded: ended.length - failed.length,
    failed,
    unknown: jobIds.length - listed.length - unread,
    unread,
    error: unread > 0 ? read.error : null,
  };
}

/**
 * Those jobs, by their ids, a turn of ids at a time: none is lost past the host's latest jobs. Each turn stands alone,
 * so one that fails leaves the rest read. `known`: what an earlier look read of the ids this one could not, which is
 * kept, as an ended job stays ended.
 */
export async function jobsOf(
  hostId: string,
  jobIds: readonly string[],
  known: readonly JobView[] = [],
): Promise<BulkRead> {
  const turns = Array.from({ length: Math.ceil(jobIds.length / JOB_IDS_PER_ASK) }, (_, turn) =>
    jobIds.slice(turn * JOB_IDS_PER_ASK, (turn + 1) * JOB_IDS_PER_ASK),
  );
  const answers = await Promise.allSettled(
    turns.map((ids) => {
      const query = new URLSearchParams({ [JOB_QUERY.hostId]: hostId, [JOB_QUERY.ids]: ids.join(JOB_IDS_SEPARATOR) });
      return api<JobView[]>("GET", `${API_ROUTES.jobs}?${query}`);
    }),
  );
  const read = answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []));
  const unread = turns.flatMap((ids, turn) => (answers[turn]!.status === "rejected" ? ids : []));
  const refused = answers.find((answer) => answer.status === "rejected");
  const kept = known.filter(({ id }) => unread.includes(id));
  return { jobs: [...read, ...kept], unread, error: refused === undefined ? null : refused.reason };
}

/** One bulk action asked: the jobs it made, how many containers it was for, and why any could not be asked. */
export interface BulkAsked {
  // The Compose projects those containers belonged to, for what removing them leaves behind.
  projects: readonly string[];
  // The volumes those containers used: Docker keeps them, nameless ones too.
  volumes: readonly string[];
  action: RowAction;
  jobIds: string[];
  total: number;
  refusal: unknown;
}

async function askHost(
  hostId: string,
  action: RowAction,
  targets: readonly ContainerView[],
  previews?: Readonly<Record<string, string>>,
) {
  const names = targets.map((container) => container.name);
  if (action === JOB_ACTION.update) {
    // An update run: one at a time, and the first that does not come back healthy stops it.
    await api("POST", apiPath(API_ROUTES.containerUpdates, { hostId }), { names, ...(previews ? { previews } : {}) });
    return { jobIds: [], refusal: null };
  }
  if (action === JOB_ACTION.checkUpdates) {
    const job = await api<JobView>("POST", apiPath(API_ROUTES.hostActions, { hostId }), { action });
    return { jobIds: [job.id], refusal: null };
  }
  const answers = await Promise.allSettled(
    names.map((containerName) =>
      api<JobView>("POST", apiPath(API_ROUTES.containerActions, { hostId, containerName }), {
        action,
        ...(previews?.[containerName] ? { previewId: previews[containerName] } : {}),
      }),
    ),
  );
  const refused = answers.find((answer) => answer.status === "rejected");
  return {
    jobIds: answers.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value.id] : [])),
    refusal: refused === undefined ? null : refused.reason,
  };
}

/**
 * Asks a host's runner to act on the ticked containers, each as its own job, which the runner takes within
 * a second and runs three at a time; follows them every second, and has the rows read again once all ended.
 */
export function useBulkAction(hostId: string, onAsked: () => void = () => undefined) {
  const queryClient = useQueryClient();
  const [asked, setAsked] = useState<BulkAsked | null>(null);
  const [reviewing, setReviewing] = useState<{
    action: Extract<PreviewAction, RowAction>;
    targets: readonly ContainerView[];
  } | null>(null);
  const jobIds = asked?.jobIds ?? [];
  const jobs = useQuery({
    queryKey: ["bulk-jobs", hostId, jobIds],
    queryFn: () => jobsOf(hostId, jobIds, queryClient.getQueryData<BulkRead>(["bulk-jobs", hostId, jobIds])?.jobs),
    enabled: jobIds.length > 0,
    // Asked again while any job waits, or could not be read: only the status, never the action.
    refetchInterval: (query) => {
      const { waiting, unread } = progressOf(jobIds, query.state.data);
      return waiting + unread > 0 ? BULK_REFRESH_MILLISECONDS : false;
    },
  });
  const progress = progressOf(jobIds, jobs.data);
  const ended = jobIds.length > 0 && progress.waiting + progress.unread === 0;
  useEffect(() => {
    if (ended) {
      void queryClient.invalidateQueries({ queryKey: ["containers"] });
    }
  }, [ended, queryClient]);
  const run = useMutation({
    mutationFn: ({
      action,
      targets,
      previews,
    }: {
      action: RowAction;
      targets: readonly ContainerView[];
      previews?: Readonly<Record<string, string>>;
    }) => askHost(hostId, action, targets, previews),
    onSuccess: (answer, { action, targets }) => {
      const projects = targets.flatMap(({ composeProject }) => (composeProject === null ? [] : [composeProject]));
      const removing = new Set(targets.map(({ name }) => name));
      const volumes = (queryClient.getQueryData<HostVolumesView>(["host-volumes", hostId])?.volumes ?? [])
        .filter(({ members }) => members.some(({ name }) => removing.has(name)))
        .map(({ name }) => name);
      // A host's check of every image is one job, whichever rows were ticked: it is counted as one.
      const total = action === JOB_ACTION.checkUpdates ? answer.jobIds.length : targets.length;
      setAsked({ action, total, projects, volumes, ...answer });
      onAsked();
      void queryClient.invalidateQueries({ queryKey: ["jobs", hostId] });
    },
  });
  const review = (action: Extract<PreviewAction, RowAction>, targets: readonly ContainerView[]) =>
    setReviewing({ action, targets });
  const impact = reviewing
    ? createElement(OperationImpactReview, {
        key: JSON.stringify([reviewing.action, reviewing.targets.map((item) => item.name)]),
        hostId,
        action: reviewing.action,
        names: reviewing.targets.map((item) => item.name),
        onCancel: () => setReviewing(null),
        onConfirm: (previews: Record<string, string>) => {
          run.mutate({ ...reviewing, previews });
          setReviewing(null);
        },
      })
    : null;
  return { run, asked, progress, review, impact };
}
