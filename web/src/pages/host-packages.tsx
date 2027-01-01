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
  HOST_STATE,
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
import { day, timeOfDay } from "../format.js";
import { liveAware } from "../live-health.js";
import { PACKAGE_STATUS, packageStatus, type PackageStatus, type PackageStatusKind } from "../package-status.js";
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
  const needed = needsRebootNow(view) && !view.needsRepair && !view.auditUnknown;
  const details = needed
    ? TEXT.hostPackages.rebootDetails(view.facts?.rebootPackages ?? [], view.facts?.kernelWaiting ?? null)
    : (view.rebootReview ?? TEXT.hostPackages.waitingForHostCheck);
  // Keep the last reboot across subsequent checks: on its way, or what the host said, a refusal included.
  const lastReboot = view.recent.find((job) => job.action === JOB_ACTION.reboot);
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

// Under the card's title: first what most changes how to read the counts, then the counts, each package once, and
// when they were confirmed. A zero is a zero at that check. Nothing where the host's .env keeps its packages off.
function CheckedLine({ view, online }: { view: HostPackagesView; online: boolean | null }) {
  const text = TEXT.hostPackages;
  const status = packageStatus(view, online);
  if (status === null) return null;
  if (status.kind === PACKAGE_STATUS.notChecked) return <>{text.notChecked}</>;
  if (status.kind === PACKAGE_STATUS.firstCheck) return <>{text.firstCheck}</>;
  const { counts } = status;
  const standing = standingOf(status);
  return (
    <>
      {standing !== null && (
        <>
          <span className="package-standing">{standing}</span>
          {attemptedApart(view) && (
            <>
              {" "}
              ({text.standing.attempted} <TimeAgo timestamp={view.attemptedAt!} />)
            </>
          )}
          {TEXT.separator}
        </>
      )}
      {counts.available > 0 && (
        <span className={counts.security > 0 ? "security-count" : undefined}>
          {text.counts(counts.available, counts.security, counts.notOffered)}
        </span>
      )}
      {counts.available === 0 && SOUND.has(status.kind) && <span>{text.noneAtCheck}</span>}
      {TEXT.separator}
      {TEXT.updateCard.checked} <TimeAgo timestamp={status.checkedAt!} />
      {view.sourcesRefreshedAt != null && view.sourcesRefreshedAt !== status.checkedAt && (
        <>
          {TEXT.separator}
          {text.sourcesRefreshed} <TimeAgo timestamp={view.sourcesRefreshedAt} />
        </>
      )}
      {view.nextCheckAt != null && (
        <>
          {TEXT.separator}
          {text.nextCheck} <TimeAgo timestamp={view.nextCheckAt} />
        </>
      )}
    </>
  );
}

// A check whose zero may be said as found: the lists were refreshed, dpkg was sound, and nothing failed since. Once
// the host is silent, or its packages are being checked, it is still what that check found; not while a change waits
// for the check that confirms it.
const SOUND: ReadonlySet<PackageStatusKind> = new Set([
  PACKAGE_STATUS.none,
  PACKAGE_STATUS.offline,
  PACKAGE_STATUS.checking,
]);

// A check that brought no complete lists, at its own time, which is not the time of the lists kept.
const attemptedApart = (view: HostPackagesView) =>
  view.attemptProblem != null && view.attemptedAt != null && view.attemptedAt !== view.checkedAt;

/** What a zero from this check may be called anywhere it is shown: found at that check, or why it is not sure. */
export function zeroWords(status: PackageStatus): string {
  return SOUND.has(status.kind) ? TEXT.hostPackages.noneAtCheck : (standingOf(status) ?? TEXT.hostPackages.noneAtCheck);
}

// What is said before the counts, where anything is.
function standingOf(status: PackageStatus): string | null {
  const words = TEXT.hostPackages.standing;
  if (status.kind === PACKAGE_STATUS.checkFailed) {
    return words.check_failed(status.failedCheck?.outcome ?? status.failedCheck?.status ?? "");
  }
  const said: Partial<Record<PackageStatusKind, string>> = {
    [PACKAGE_STATUS.repair]: words.repair,
    [PACKAGE_STATUS.unverified]: words.unverified,
    [PACKAGE_STATUS.sourceFailed]: words.source_failed,
    [PACKAGE_STATUS.offline]: words.offline,
    [PACKAGE_STATUS.verifying]: words.verifying,
    [PACKAGE_STATUS.unconfirmed]: words.unconfirmed,
    [PACKAGE_STATUS.outdated]: words.outdated,
    [PACKAGE_STATUS.checking]: words.checking,
  };
  return said[status.kind] ?? null;
}

/** The one way to ask for a check of a host's packages, wherever it is offered: one job at a time, as the server says. */
export function useCheckPackages(hostId: string) {
  const queryClient = useQueryClient();
  const packages = useQuery(hostPackagesQuery(hostId));
  const run = useHostPackageJob(hostId);
  const busy = useHostPackageBusy(hostId, packages.data, packages.isError);
  return {
    busy,
    error: run.error,
    check: () => {
      // Read at the click itself: a second click before the page draws the first as busy asks for nothing more.
      const asking = queryClient.isMutating({ mutationKey: hostPackageJobKey(hostId) }) > 0;
      if (!busy && !asking) run.mutate({ action: JOB_ACTION.checkPackages, names: [] });
    },
  };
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
  const checkNow = useCheckPackages(hostId);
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
  const blocked = busy || view.needsRepair || view.auditUnknown === true;
  const selected = view.packages.map(({ name }) => name).filter((name) => !unticked.has(name));
  const selection: Selection | null =
    canChange && view.packages.length > 0
      ? {
          disabled: blocked,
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
    (asking === PACKAGE_ASK.repair || !blocked) &&
    !(asking === PACKAGE_ASK.install && selected.length === 0) &&
    !(asking === PACKAGE_ASK.remove && view.removable.length === 0);
  const question = stillAsked ? questions[asking] : null;
  const following = isChangingJob(followedJob);
  // Of those not offered, the ones the host holds itself: a reason the host gives, not one guessed from a name.
  const heldHere = view.keptBack.map(({ name }) => name).filter((name) => view.holds?.includes(name) === true);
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
        line={<CheckedLine view={view} online={host === undefined ? null : host.state === HOST_STATE.online} />}
      >
        {canChange && (
          <button type="button" className="quiet" disabled={checkNow.busy} onClick={checkNow.check}>
            {text.checkNow}
          </button>
        )}
        {selection !== null && (
          <button
            type="button"
            className="primary"
            disabled={blocked || selected.length === 0}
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
        {view.auditUnknown && <p role="alert">Package health is unverified. Check packages again.</p>}
        {view.needsRepair && (
          <div className="notice warning row spread">
            <span>
              {text.needsRepair} {view.affectedPackages?.join(", ")} Repair only configures installed packages.
            </span>
            {canChange && (
              <button type="button" disabled={busy} onClick={() => setAsking(PACKAGE_ASK.repair)}>
                {text.repair}
              </button>
            )}
          </div>
        )}
        {view.refreshProblem !== null && <p className="notice warning">{text.notRefreshed(view.refreshProblem)}</p>}
        {following && <PackageRun job={followedJob} view={view} onBack={() => setFollowed(null)} />}
        {isWaiting(view.running) && (
          <p className="muted small" role="status">
            {view.running?.action === JOB_ACTION.checkPackages &&
            view.running.status === "delivered" &&
            managerOf(view) === HOST_PACKAGE_MANAGER.apt
              ? text.refreshing(timeOfDay(view.running.deliveredAt ?? view.running.createdAt))
              : text.running}
          </p>
        )}
      </div>
      {!following && selection !== null && (
        <SelectAll
          total={total}
          ticked={selected.length}
          disabled={blocked}
          column={text.type}
          onToggle={() => setUnticked(toggledAll(names, unticked))}
        />
      )}
      {!following && <PackageRows view={view} packages={view.packages} selection={selection} />}
      <UpdateNote>{packagesLine(view, overSsh)}</UpdateNote>
      {view.keptBack.length > 0 && (
        // Open where they are all there is: a list that only holds them must not read as empty.
        <UpdateFold icon="clock" title={text.keptBack(view.keptBack.length)} open={total === 0}>
          <p className="small muted">{text.keptBackWhy}</p>
          {heldHere.length > 0 && <p className="small muted">{text.heldOnHost(heldHere)}</p>}
          <PackageRows view={view} packages={view.keptBack} selection={null} />
        </UpdateFold>
      )}
      {view.removable.length > 0 && (
        <Removable
          packages={view.removable}
          canRemove={canChange}
          busy={blocked}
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
      <ErrorNotice error={run.error ?? checkNow.error ?? packages.error} />
    </section>
  );
}
