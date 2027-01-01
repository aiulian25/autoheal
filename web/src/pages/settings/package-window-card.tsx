import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { API_ROUTES, type HostUpdateSettingsView } from "../../../../src/shared/api.js";
import { api } from "../../api-client.js";
import { ErrorNotice, Loading } from "../../components/common.js";
import {
  PACKAGE_CHECK_EVERY,
  PACKAGE_CHECK_EVERY_OPTIONS,
  PACKAGE_NOTICE_OPTIONS,
  PACKAGE_NOTICES,
  type PackageCheckEvery,
  type PackageNoticeMode,
} from "../../../../src/shared/constants.js";
import { TEXT } from "../../constants.js";
import { hostPackageSummariesQuery, hostUpdatesQuery } from "../../queries.js";
import { refreshSettingsNotice } from "./refresh-settings-notice.js";
import { SettingsFold } from "./settings-fold.js";

const text = TEXT.settingsPage;

// --- Schedules ---------------------------------------------------------------------------------------

const WINDOW_FIELDS = {
  start: "windowStart",
  end: "windowEnd",
  security: "securityInWindow",
  checkEvery: "checkEvery",
  notices: "notices",
} as const;

/** What waits on every host now, where notices are on: all of it stays untold, only what comes after is. */
function WaitingNow() {
  const summaries = useQuery(hostPackageSummariesQuery);
  if (summaries.data === undefined) return null;
  const counted = [...summaries.data.values()].filter(({ counts }) => counts.available > 0);
  const updates = counted.reduce((sum, { counts }) => sum + counts.available, 0);
  const security = counted.reduce((sum, { counts }) => sum + counts.security, 0);
  return <p className="small muted">{text.window.waitingNow(updates, security, counted.length)}</p>;
}

/** Each host's nightly window, and whether security fixes go in on their own: saved as soon as changed. */
export function PackageWindowCard() {
  const queryClient = useQueryClient();
  const settings = useQuery(hostUpdatesQuery);
  const save = useMutation({
    // One save after another, each on top of what the last one kept: a quick move from From to To keeps both.
    scope: { id: API_ROUTES.hostUpdateSettings },
    mutationFn: (changed: Partial<HostUpdateSettingsView>) => {
      const kept = queryClient.getQueryData<HostUpdateSettingsView>(hostUpdatesQuery.queryKey);
      return api<HostUpdateSettingsView>("PUT", API_ROUTES.hostUpdateSettings, { ...kept, ...changed });
    },
    onSuccess: (view) => {
      queryClient.setQueryData(hostUpdatesQuery.queryKey, view);
      void queryClient.invalidateQueries({ queryKey: ["host-packages"] });
      void refreshSettingsNotice(queryClient);
    },
  });
  const [sameTimes, setSameTimes] = useState(false);
  const current = settings.data;
  // A window that ends when it starts never opens: it is not sent, and the card says why.
  const choose = (field: typeof WINDOW_FIELDS.start | typeof WINDOW_FIELDS.end, value: string) => {
    if (current === undefined) return;
    const other = field === WINDOW_FIELDS.start ? current.windowEnd : current.windowStart;
    setSameTimes(value === other);
    if (value === other || value === current[field]) return;
    save.mutate({ [field]: value });
  };
  const state =
    current === undefined
      ? null
      : [
          text.window.hours(current.windowStart, current.windowEnd),
          current.securityInWindow ? text.window.securityOnTheirOwn : text.window.securityWaits,
          text.window.shortCheckEvery(text.window.checkEveryOptions[current.checkEvery ?? PACKAGE_CHECK_EVERY.nightly]),
        ].join(TEXT.separator);
  return (
    <SettingsFold title={text.window.title} state={state}>
      <p className="settings-card-text small">{text.window.explanation}</p>
      {current === undefined && <Loading />}
      {current !== undefined && (
        <>
          <div className="window-times">
            <label>
              {text.window.from}
              <input
                type="time"
                name={WINDOW_FIELDS.start}
                defaultValue={current.windowStart}

                required
                onBlur={(event) => choose(WINDOW_FIELDS.start, event.target.value)}
              />
            </label>
            <label>
              {text.window.to}
              <input
                type="time"
                name={WINDOW_FIELDS.end}
                defaultValue={current.windowEnd}

                required
                onBlur={(event) => choose(WINDOW_FIELDS.end, event.target.value)}
              />
            </label>
          </div>
          <label className="choice-option security-fixes">
            <input
              type="checkbox"
              name={WINDOW_FIELDS.security}
              defaultChecked={current.securityInWindow}

              onChange={(event) => save.mutate({ securityInWindow: event.target.checked })}
            />
            <span className="choice-words">{text.window.securityFixes}</span>
          </label>
          <label>
            {text.window.checkEvery}
            <select
              name={WINDOW_FIELDS.checkEvery}
              defaultValue={current.checkEvery ?? PACKAGE_CHECK_EVERY.nightly}
              onChange={(event) => save.mutate({ checkEvery: event.target.value as PackageCheckEvery })}
            >
              {PACKAGE_CHECK_EVERY_OPTIONS.map((every) => (
                <option key={every} value={every}>
                  {text.window.checkEveryOptions[every]}
                </option>
              ))}
            </select>
          </label>
          <p className="small muted">{text.window.checkEveryWhy}</p>
          <label>
            {text.window.notices}
            <select
              name={WINDOW_FIELDS.notices}
              defaultValue={current.notices ?? PACKAGE_NOTICES.tasks}
              onChange={(event) => save.mutate({ notices: event.target.value as PackageNoticeMode })}
            >
              {PACKAGE_NOTICE_OPTIONS.map((mode) => (
                <option key={mode} value={mode}>
                  {text.window.noticeOptions[mode]}
                </option>
              ))}
            </select>
          </label>
          <p className="small muted">{text.window.noticesWhy}</p>
          {(current.notices ?? PACKAGE_NOTICES.tasks) !== PACKAGE_NOTICES.tasks && <WaitingNow />}
        </>
      )}
      {sameTimes && (
        <p className="notice error small" role="alert">
          {text.window.sameTimes}
        </p>
      )}
      {save.isSuccess && <span className="small saved-note">{TEXT.hostControl.saved}</span>}
      <ErrorNotice error={save.error ?? settings.error} />
    </SettingsFold>
  );
}
