import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { API_ROUTES, apiPath, type HostPackagesView, type HostView, type JobView } from "../../../src/shared/api.js";
import { HOST_PACKAGES, HOST_STATE, JOB_ACTION } from "../../../src/shared/constants.js";
import { api } from "../api-client.js";
import { ErrorNotice } from "../components/common.js";
import { Icon } from "../components/icons.js";
import { isWaiting } from "../components/container-actions.js";
import { JOB_REFRESH_MILLISECONDS, TEXT } from "../constants.js";
import { hostPackagesQuery } from "../queries.js";
import { useCheckPackages } from "./host-packages.js";

// The host's .env lets its packages be listed: a check can be asked for.
const packagesCheckable = (view: HostPackagesView | undefined) =>
  view?.facts !== null &&
  view?.facts !== undefined &&
  view.facts.unsupported === null &&
  view.facts.setting !== HOST_PACKAGES.off;

/** Why no shell can open on the host now; null when one can. */
function terminalUnavailable(host: HostView): string | null {
  const reasons = TEXT.hostTerminal.unavailable;
  if (host.state !== HOST_STATE.online) return reasons.silent(host.label);
  const allowed = host.hostTerminal ?? null;
  if (allowed === null) return reasons.runner(host.label);
  return allowed ? null : reasons.off(host.label);
}

export function TerminalButton({ host, open, onToggle }: { host: HostView; open: boolean; onToggle: () => void }) {
  const unavailable = terminalUnavailable(host);
  return (
    <button
      type="button"
      disabled={unavailable !== null}
      title={unavailable ?? undefined}
      aria-pressed={open}
      onClick={onToggle}
    >
      <Icon name="terminal" />
      {TEXT.hostTerminal.button}
    </button>
  );
}

/**
 * Asks the host's runner to check its containers' images now, instead of at its next scheduled check. The button
 * follows its own job, by its id: the host's bounded recent-jobs list may no longer hold it.
 */
function CheckImagesButton({ hostId }: { hostId: string }) {
  const [accepted, setAccepted] = useState<JobView | null>(null);
  const result = useQuery({
    queryKey: ["job", accepted?.id],
    queryFn: () => api<JobView>("GET", apiPath(API_ROUTES.job, { jobId: accepted!.id })),
    enabled: accepted !== null,
    initialData: accepted ?? undefined,
    staleTime: 0,
    refetchInterval: (query) =>
      query.state.data === undefined || isWaiting(query.state.data) ? JOB_REFRESH_MILLISECONDS : false,
  });
  const check = useMutation({
    mutationFn: () =>
      api<JobView>("POST", apiPath(API_ROUTES.hostActions, { hostId }), { action: JOB_ACTION.checkUpdates }),
    onSuccess: setAccepted,
  });
  const job = accepted === null ? null : (result.data ?? accepted);
  const busy = job !== null && isWaiting(job);
  const words = TEXT.actions.hostCheck;
  return (
    <div className="header-action stack">
      {job !== null && (
        <span className="small muted" role="status">
          {words.images}: {words.states[job.status]}
        </span>
      )}
      <button type="button" disabled={check.isPending || busy} onClick={() => check.mutate()}>
        {TEXT.actions.checkImages}
      </button>
      <ErrorNotice error={check.error} />
      {busy && result.isError && (
        <>
          <p className="notice error small" role="alert">
            {words.unavailable}
          </p>
          <button type="button" disabled={result.isFetching} onClick={() => void result.refetch()}>
            {words.refresh}
          </button>
        </>
      )}
    </div>
  );
}

/**
 * The same check of the host's packages as its package card asks for: one job for both, followed in the server's own
 * view of the host's packages, so another tab or page sees it busy too, and leaving the page cancels nothing.
 */
function CheckPackagesButton({ hostId, view }: { hostId: string; view: HostPackagesView }) {
  const { busy, check, error } = useCheckPackages(hostId);
  const last = view.recent.find(({ action }) => action === JOB_ACTION.checkPackages) ?? null;
  const words = TEXT.actions.hostCheck;
  return (
    <div className="header-action stack">
      {last !== null && (
        <span className="small muted" role="status">
          {words.packages}: {words.states[last.status]}
        </span>
      )}
      <button type="button" disabled={busy} onClick={check}>
        {TEXT.actions.checkPackages}
      </button>
      <ErrorNotice error={error} />
    </div>
  );
}

// Its images are checked only where it runs Docker, and its packages only where its .env lets them be listed.
export function CheckUpdates({ hostId, docker }: { hostId: string; docker: boolean }) {
  const packages = useQuery(hostPackagesQuery(hostId));
  return (
    <>
      {docker && <CheckImagesButton hostId={hostId} />}
      {packagesCheckable(packages.data) && <CheckPackagesButton hostId={hostId} view={packages.data!} />}
    </>
  );
}
