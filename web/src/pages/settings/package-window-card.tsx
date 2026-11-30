import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { API_ROUTES, type HostUpdateSettingsView } from "../../../../src/shared/api.js";
import { api } from "../../api-client.js";
import { ErrorNotice, Loading } from "../../components/common.js";
import { TEXT } from "../../constants.js";
import { hostUpdatesQuery } from "../../queries.js";
import { refreshSettingsNotice } from "./refresh-settings-notice.js";
import { SettingsFold } from "./settings-fold.js";

const text = TEXT.settingsPage;

// --- Schedules ---------------------------------------------------------------------------------------

const WINDOW_FIELDS = { start: "windowStart", end: "windowEnd", security: "securityInWindow" } as const;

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
