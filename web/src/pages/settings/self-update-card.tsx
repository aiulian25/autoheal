import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { API_ROUTES, type SelfUpdateView } from "../../../../src/shared/api.js";
import { SELF_UPDATE_FINAL, SELF_UPDATE_STATUS } from "../../../../src/shared/constants.js";
import { api } from "../../api-client.js";
import { ErrorNotice } from "../../components/common.js";
import { BAND_TONE, useConfirmBand } from "../../components/confirm-band.js";
import { JOB_REFRESH_MILLISECONDS, TEXT } from "../../constants.js";
import { shortImageId, timeAgo } from "../../format.js";
import { selfUpdateQuery } from "../../queries.js";
import { SettingsFold } from "./settings-fold.js";

const text = TEXT.settingsPage;

// While an update goes on, it is read again every few seconds; the dashboard may be away for a moment meanwhile.
function updating(view: SelfUpdateView | undefined): boolean {
  const last = view?.last ?? null;
  return last !== null && !SELF_UPDATE_FINAL.includes(last.status) && last.status !== SELF_UPDATE_STATUS.blocked;
}

// What it runs and when it last updated, on the card's folded line.
function standing(view: SelfUpdateView): string {
  const words = text.selfUpdate;
  if (view.unavailable !== null) return words.notHere;
  const runs = view.runningImage === null ? null : words.runsShort(shortImageId(view.runningImage));
  const last = view.last === null ? null : words.lastShort(timeAgo(view.last.finishedAt ?? view.last.startedAt));
  return [runs, last].filter((part) => part !== null).join(TEXT.separator);
}

/** Autoheal updating itself, on the machine it runs on: the image it would run, and how the last update went. */
export function SelfUpdateCard() {
  const queryClient = useQueryClient();
  const status = useQuery({
    ...selfUpdateQuery,
    refetchInterval: (query) => (updating(query.state.data) ? JOB_REFRESH_MILLISECONDS : false),
  });
  const start = useMutation({
    mutationFn: () => api<SelfUpdateView>("POST", API_ROUTES.selfUpdate),
    onSuccess: (view) => queryClient.setQueryData(selfUpdateQuery.queryKey, view),
  });
  const view = status.data;
  const words = text.selfUpdate;
  const asking = useConfirmBand();
  if (view === undefined) {
    return <ErrorNotice error={status.error} />;
  }
  const last = view.last;
  return (
    <SettingsFold
      title={words.title}
      state={standing(view)}
      attention={view.recoveryBlocked !== null || updating(view)}
    >
      {view.unavailable !== null && <p className="small muted">{view.unavailable}</p>}
      {view.recoveryBlocked !== null && (
        <p className="notice warning small" role="status">
          {view.recoveryBlocked}
        </p>
      )}
      {view.unavailable === null && (
        <>
          <p className="small muted">{words.explanation(view.reference)}</p>
          {view.runningImage !== null && (
            <p className="small mono">
              {words.runs(
                shortImageId(view.runningImage),
                view.runningSince === null ? null : timeAgo(view.runningSince),
              )}
            </p>
          )}
          <button
            type="button"
            className="primary"
            disabled={start.isPending || updating(view) || view.recoveryBlocked !== null}
            onClick={() =>
              asking.ask(words.updateConfirm(view.reference), words.update, () => start.mutate(), {
                tone: BAND_TONE.warning,
                icon: "circleArrowUp",
              })
            }
          >
            {words.update}
          </button>
          {asking.bandAt()}
        </>
      )}
      <ErrorNotice error={start.error} />
      {last !== null && (
        <p className="small" role="status">
          {words.last}
          {TEXT.separator}
          {timeAgo(last.finishedAt ?? last.startedAt)}
          {TEXT.separator}
          {last.message}
        </p>
      )}
    </SettingsFold>
  );
}
