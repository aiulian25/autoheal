import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  API_ROUTES,
  apiPath,
  needsRebootNow,
  type HostPackagesView,
  type JobView,
  type LifecycleView,
} from "../../../src/shared/api.js";
import {
  APT_HISTORY,
  HOST_PACKAGE_MANAGER,
  HOST_KIND,
  HOST_PACKAGES,
  isChangingPackageAction,
  JOB_ACTION,
  LIFECYCLE_STATUS,
  type ChangingPackageAction,
  type HostPackageAction,
  type LifecycleStatus,
} from "../../../src/shared/constants.js";
import { api } from "../api-client.js";
import { BAND_TONE, ConfirmBand, FACT_TONE, type BandFact, type BandTone } from "../components/confirm-band.js";
import { ErrorNotice, Loading, TimeAgo } from "../components/common.js";
import { Icon, type IconName } from "../components/icons.js";
import {
  SelectAll,
  SelectedCount,
  toggledAll,
  UpdateCardHead,
  UpdateFold,
  UpdateNote,
} from "../components/update-card.js";
import { JOB_REFRESH_MILLISECONDS, REFRESH_MILLISECONDS, TEXT } from "../constants.js";
import { day } from "../format.js";
import { liveAware } from "../live-health.js";
import { hostPackagesQuery, hostsQuery } from "../queries.js";
import {
  isWaiting,
  managerOf,
  type Selection,
  PackageRun,
  PackageRows,
  Removable,
  RecentJobs,
  RecentChanges,
} from "./host-package-rows.js";

const LIFECYCLE_NOTICES = {
  ending: "warning",
  extended: "warning",
  unsupported: "error",
} as const satisfies Record<Exclude<LifecycleStatus, typeof LIFECYCLE_STATUS.supported>, string>;

// Otherwise every report of its host reads it again, by the live stream.
const packagesRefresh = liveAware(REFRESH_MILLISECONDS);

// The list follows a job on its way closely, and otherwise refreshes as the rest of the page does.
const useHostPackages = (hostId: string) =>
  useQuery({
    ...hostPackagesQuery(hostId),
    refetchInterval: (query) =>
      isWaiting(query.state.data?.running ?? null) ? JOB_REFRESH_MILLISECONDS : packagesRefresh(),
  });

interface HostPackageRequest {
  action: HostPackageAction;
  names: readonly string[];
  // A reminder's reboot: refused once the host no longer says it needs one.
  onlyIfNeeded?: true;
}

export const NEEDED_REBOOT: HostPackageRequest = { action: JOB_ACTION.reboot, names: [], onlyIfNeeded: true };

export function useHostPackageJob(hostId: string) {
  const queryClient = useQueryClient();
  const queryKey = hostPackagesQuery(hostId).queryKey;
  return useMutation({
    mutationKey: hostPackageJobKey(hostId),
    mutationFn: ({ action, names, onlyIfNeeded }: HostPackageRequest) =>
      api<JobView>("POST", apiPath(API_ROUTES.hostActions, { hostId }), { action, packages: names, onlyIfNeeded }),
    onSuccess: async (job) => {
      // Keep acceptance in the shared cache even if the submitting page has unmounted. An older
      // in-flight read must not erase it and reopen the controls before the next server observation.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<HostPackagesView>(queryKey, (view) =>
        view === undefined
          ? view
          : { ...view, running: job, recent: [job, ...view.recent.filter(({ id }) => id !== job.id)] },
      );
    },
    // A lost POST response can still mean the server accepted work. Refresh before releasing the
    // shared submission lock, on errors too; this retries observation, never the package action.
    onSettled: () => queryClient.invalidateQueries({ queryKey }),
  });
}

export const hostPackageJobKey = (hostId: string) => ["host-package-job", hostId] as const;

/** Submission belongs to the host, not a mounted page; accepted work is followed from server state. */
export function useHostPackageBusy(hostId: string, view: HostPackagesView | undefined, statusUnavailable: boolean) {
  const submitting = useIsMutating({ mutationKey: hostPackageJobKey(hostId) }) > 0;
  return submitting || statusUnavailable || isWaiting(view?.running ?? null);
}

// Authority is separate from busy state: keep permitted controls visible, but disabled during work.
const reachable = (view: HostPackagesView) => view.facts !== null && view.facts.unsupported === null;
// A person may check, install, repair, clean or reboot wherever the host lets its packages be listed.
export const mayChangePackages = (view: HostPackagesView) =>
  reachable(view) && view.facts?.setting !== HOST_PACKAGES.off;

// How long the release gets security fixes: a plain line while that is far off, a warning after.
function Lifecycle({ lifecycle }: { lifecycle: LifecycleView | null }) {
  if (lifecycle === null) {
    return null;
  }
  const { release, status, securityUntil, extendedUntil, datesAsOf } = lifecycle;
  const until = status === LIFECYCLE_STATUS.extended ? extendedUntil : securityUntil;
  const support = TEXT.hostPackages.lifecycle[status](release, until === null ? null : day(until));
  const text = `${support} ${TEXT.hostPackages.lifecycleDatesAsOf(day(datesAsOf))}`;
  if (status === LIFECYCLE_STATUS.supported) {
    return <p className="muted small">{text}</p>;
  }
  return <p className={`notice ${LIFECYCLE_NOTICES[status]}`}>{text}</p>;
}

/** The reboot a package asks for, asked by its button: every container on the host stops and starts again. */
export function RebootBand({
  hostLabel,
  onCancel,
  onConfirm,
}: {
  hostLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const text = TEXT.hostPackages.ask;
  return (
    <ConfirmBand
      title={text.reboot(hostLabel)}
      tone={BAND_TONE.warning}
      icon="power"
      warning={text.rebootMeans}
      confirmLabel={text.rebootButton}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

const PACKAGE_ASK = { install: "install", repair: "repair", remove: "remove" } as const;
type PackageAsk = (typeof PACKAGE_ASK)[keyof typeof PACKAGE_ASK];
interface PackageQuestion {
  title: string;
  tone: BandTone;
  icon: IconName;
  facts: BandFact[];
  warning?: string;
  confirmLabel: string;
  go: () => void;
}

/**
 * The reboot warning, where the host's page starts: what waits for a reboot, the reboot itself where the
 * host's .env allows it, and hiding the warning until the page is opened again. While the host has yet to say whether
 * it still needs one, as while it restarts, the warning says so and offers none.
 */
export function RebootWarning({ hostId, hostLabel }: { hostId: string; hostLabel: string }) {
  const packages = useHostPackages(hostId);
  const run = useHostPackageJob(hostId);
  const [asking, setAsking] = useState(false);
  const busy = useHostPackageBusy(hostId, packages.data, packages.isError);
  const [hidden, setHidden] = useState(false);
  const view = packages.data;
  if (view === undefined || hidden || !view.rebootRequired) {
    return null;
  }
  const needed = needsRebootNow(view);
  const details = needed
    ? TEXT.hostPackages.rebootDetails(view.facts?.rebootPackages ?? [], view.facts?.kernelWaiting ?? null)
    : TEXT.hostPackages.waitingForHostCheck;
  // The last reboot asked for since the host's last check: on its way, or what the host said, a refusal included.
  const lastReboot = view.recent.find(
    (job) => job.action === JOB_ACTION.reboot && job.createdAt >= (view.checkedAt ?? 0),
  );
  const rebootLine = isWaiting(lastReboot ?? null) ? TEXT.hostPackages.running : lastReboot?.outcome;
  return (
    <div className="banner warning" role="status">
      <Icon name="alert" />
      <div className="banner-text">
        <p>{TEXT.hostPackages.rebootWarning}</p>
        {details !== "" && <p className="small muted">{details}</p>}
        {rebootLine !== undefined && rebootLine !== null && <p className="small">{rebootLine}</p>}
        {needed && asking && (
          <RebootBand
            hostLabel={hostLabel}
            onCancel={() => setAsking(false)}
            onConfirm={() => {
              setAsking(false);
              run.mutate(NEEDED_REBOOT);
            }}
          />
        )}
        <ErrorNotice error={run.error} />
      </div>
      <div className="banner-actions">
        {needed && mayChangePackages(view) && (
          <button type="button" disabled={busy} onClick={() => setAsking(true)}>
            {TEXT.hostPackages.rebootNow}
          </button>
        )}
        <button type="button" className="quiet" onClick={() => setHidden(true)}>
          {TEXT.hostPackages.hideAlert}
        </button>
      </div>
    </div>
  );
}

const isChangingJob = (job: JobView | null | undefined): job is JobView & { action: ChangingPackageAction } =>
  job !== null && job !== undefined && isChangingPackageAction(job.action);

/** The card's first line: when the listed packages go in, and who puts them in. */
function packagesLine(view: HostPackagesView, overSsh: boolean): string {
  const { facts, window } = view;
  const text = TEXT.hostPackages;
  if (facts === null) {
    return text.noFacts;
  }
  if (facts.unsupported !== null) {
    return text.unsupported[facts.unsupported];
  }
  if (facts.setting !== HOST_PACKAGES.apply) {
    return overSsh ? text.allowedOverSsh[facts.setting] : text.allowed[facts.setting];
  }
  if (facts.unattendedUpgrades) {
    return text.unattended[managerOf(view)];
  }
  if (!window.securityInWindow) {
    return text.alwaysAsks;
  }
  const allTonight = view.packages.every((item) => view.automatic.includes(item.name));
  return allTonight
    ? text.inWindow(window.windowStart, window.windowEnd)
    : text.someWaitForYou(window.windowStart, window.windowEnd);
}

// Under the card's title: how many of the listed are security fixes, and when the list is from. Nothing of a check
// where the host's .env keeps its packages off.
function CheckedLine({ view }: { view: HostPackagesView }) {
  const text = TEXT.hostPackages;
  if (view.facts === null || view.facts.setting === HOST_PACKAGES.off) {
    return null;
  }
  if (view.checkedAt === null) {
    return <>{view.running?.action === JOB_ACTION.checkPackages ? text.firstCheck : text.notChecked}</>;
  }
  const security = view.packages.filter((item) => item.security).length;
  return (
    <>
      {security > 0 && (
        <>
          <span className="security-count">{text.securityFixes(security)}</span>
          {TEXT.separator}
        </>
      )}
      {TEXT.updateCard.checked} <TimeAgo timestamp={view.checkedAt} />
      {view.packages.length === 0 && (
        <>
          {TEXT.separator}
          <span>{text.upToDate}</span>
        </>
      )}
    </>
  );
}

/**
 * A host's own packages, as drawn: when they go in, each one ticked to begin with, and the way to put the
 * ticked ones in now. The details stay a click away: a package's versions, what is kept back or no
 * longer needed, a run as a terminal shows it, and what changed this week. The host's runner has the last
 * word on every job.
 */
export function HostPackages({ hostId }: { hostId: string }) {
  const packages = useHostPackages(hostId);
  // An install, a repair or a removal waits for a yes, under the card's buttons.
  const [asking, setAsking] = useState<PackageAsk | null>(null);
  const host = useQuery(hostsQuery).data?.find(({ id }) => id === hostId);
  // Where its package setting lives: a runner's .env, or an SSH host's own card.
  const overSsh = host?.kind === HOST_KIND.ssh;
  const run = useHostPackageJob(hostId);
  const busy = useHostPackageBusy(hostId, packages.data, packages.isError);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [followed, setFollowed] = useState<string | null>(null);
  const [history, setHistory] = useState(false);
  const running = packages.data?.running ?? null;
  // A run that changes packages is followed as it goes, whoever asked for it, until the person goes back.
  const runningChange = isChangingJob(running) ? running.id : null;
  useEffect(() => {
    if (runningChange !== null) {
      setFollowed(runningChange);
    }
  }, [runningChange]);
  const view = packages.data;
  if (view === undefined) {
    return packages.error ? <ErrorNotice error={packages.error} /> : <Loading />;
  }
  const text = TEXT.hostPackages;
  const ask = (action: HostPackageAction, names: readonly string[]) => {
    if (busy) return;
    run.mutate(
      { action, names },
      { onSuccess: (job) => setFollowed(isChangingPackageAction(job.action) ? job.id : null) },
    );
  };
  // Just asked for: the job the request answered with, until the list has it.
  const followedJob = view.recent.find((job) => job.id === followed) ?? (run.data?.id === followed ? run.data : null);
  const canChange = mayChangePackages(view);
  const selected = view.packages.map(({ name }) => name).filter((name) => !unticked.has(name));
  const selection: Selection | null =
    canChange && view.packages.length > 0
      ? {
          disabled: busy,
          isTicked: (name) => !unticked.has(name),
          toggle: (name) =>
            setUnticked(
              unticked.has(name)
                ? new Set([...unticked].filter((other) => other !== name))
                : new Set([...unticked, name]),
            ),
        }
      : null;
  const names = view.packages.map(({ name }) => name);
  const hostLabel = host?.label ?? "";
  const total = view.packages.length;
  const every = selected.length === total;
  const questions: Record<PackageAsk, PackageQuestion> = {
    [PACKAGE_ASK.install]: {
      title: every ? text.ask.installAll(total, hostLabel) : text.ask.installSome(selected.length, total, hostLabel),
      tone: BAND_TONE.warning,
      icon: "download",
      facts: every
        ? [{ tone: FACT_TONE.now, fact: text.ask.everyOne }]
        : [
            { tone: FACT_TONE.now, fact: text.ask.ticked(selected) },
            { tone: FACT_TONE.kept, fact: text.ask.leftOut(total - selected.length) },
          ],
      confirmLabel: every ? text.ask.installAllButton(total) : text.ask.installSomeButton(selected.length),
      go: () => ask(JOB_ACTION.upgradePackages, selected),
    },
    [PACKAGE_ASK.repair]: {
      title: text.ask.repair(hostLabel),
      tone: BAND_TONE.warning,
      icon: "rotateCw",
      facts: [],
      warning: text.ask.repairMeans,
      confirmLabel: text.ask.repairButton,
      go: () => ask(JOB_ACTION.repairPackages, []),
    },
    [PACKAGE_ASK.remove]: {
      title: text.ask.remove(view.removable.length, hostLabel),
      tone: BAND_TONE.danger,
      icon: "trash",
      facts: [
        {
          tone: FACT_TONE.goes,
          fact: text.ask.removeGoes(view.removable.map(({ name, installed }) => `${name} ${installed}`)),
        },
        { tone: FACT_TONE.now, fact: text.ask.removeWhy },
      ],
      confirmLabel: text.ask.removeButton(view.removable.length),
      go: () => ask(JOB_ACTION.autoremovePackages, []),
    },
  };
  // Nothing left to install or remove by the time it would be answered: nothing to ask.
  const stillAsked =
    asking !== null &&
    !(asking === PACKAGE_ASK.install && selected.length === 0) &&
    !(asking === PACKAGE_ASK.remove && view.removable.length === 0);
  const question = stillAsked ? questions[asking] : null;
  const following = isChangingJob(followedJob);
  return (
    <section
      className={`card update-card packages${total > 0 ? " waiting" : ""}`}
      aria-labelledby="host-packages-title"
    >
      <UpdateCardHead
        icon="server"
        titleId="host-packages-title"
        title={text.title}
        count={total}
        line={<CheckedLine view={view} />}
      >
        {selection !== null && (
          <button
            type="button"
            className="primary"
            disabled={busy || selected.length === 0}
            onClick={() => setAsking(PACKAGE_ASK.install)}
          >
            {text.review(selected.length)}
            <Icon name="arrowRight" />
          </button>
        )}
      </UpdateCardHead>
      <div className="update-card-body">
        {view.lifecycle !== null && view.lifecycle.status !== LIFECYCLE_STATUS.supported && (
          <Lifecycle lifecycle={view.lifecycle} />
        )}
        {view.needsRepair && (
          <div className="notice warning row spread">
            <span>{text.needsRepair}</span>
            {canChange && (
              <button type="button" disabled={busy} onClick={() => setAsking(PACKAGE_ASK.repair)}>
                {text.repair}
              </button>
            )}
          </div>
        )}
        {view.refreshProblem !== null && <p className="notice warning">{text.notRefreshed(view.refreshProblem)}</p>}
        {following && <PackageRun job={followedJob} view={view} onBack={() => setFollowed(null)} />}
        {isWaiting(view.running) && <p className="muted small">{text.running}</p>}
      </div>
      {!following && selection !== null && (
        <SelectAll
          total={total}
          ticked={selected.length}
          disabled={busy}
          column={text.type}
          onToggle={() => setUnticked(toggledAll(names, unticked))}
        />
      )}
      {!following && <PackageRows view={view} packages={view.packages} selection={selection} />}
      <UpdateNote>{packagesLine(view, overSsh)}</UpdateNote>
      {view.keptBack.length > 0 && (
        <UpdateFold icon="clock" title={text.keptBack(view.keptBack.length)}>
          <p className="small muted">{text.keptBackWhy}</p>
          <PackageRows view={view} packages={view.keptBack} selection={null} />
        </UpdateFold>
      )}
      {view.removable.length > 0 && (
        <Removable
          packages={view.removable}
          canRemove={canChange}
          busy={busy}
          onRemove={() => setAsking(PACKAGE_ASK.remove)}
        />
      )}
      <div className="update-card-body">
        {history && (
          <div className="package-history stack">
            {view.lifecycle?.status === LIFECYCLE_STATUS.supported && <Lifecycle lifecycle={view.lifecycle} />}
            <RecentJobs jobs={view.recent} />
            {view.facts !== null && managerOf(view) === HOST_PACKAGE_MANAGER.apt && (
              <RecentChanges changes={view.facts.recentChanges.slice(0, APT_HISTORY.entries)} />
            )}
          </div>
        )}
      </div>
      <footer className="update-card-foot">
        <button type="button" className="link" aria-expanded={history} onClick={() => setHistory(!history)}>
          <Icon name="history" />
          {text.whatChanged}
        </button>
        {selection !== null && <SelectedCount ticked={selected.length} total={total} />}
      </footer>
      {question !== null && (
        <ConfirmBand
          key={asking}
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
      <ErrorNotice error={run.error ?? packages.error} />
    </section>
  );
}
