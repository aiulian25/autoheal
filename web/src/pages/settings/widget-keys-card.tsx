import { useConfirmBand } from "../../components/confirm-band.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, type FormEvent } from "react";
import { API_ROUTES, apiPath, type CreatedWidgetKeyView, type WidgetKeyView } from "../../../../src/shared/api.js";
import { WIDGET_KEY_SCOPE, WIDGET_KEY_SCOPES, type WidgetKeyScope } from "../../../../src/shared/constants.js";
import { api } from "../../api-client.js";
import { ErrorNotice, PlainText } from "../../components/common.js";
import { TEXT } from "../../constants.js";
import { timeAgo } from "../../format.js";
import { countState, SettingsFold } from "./settings-fold.js";

const text = TEXT.settingsPage;

export function WidgetKeysCard({ publicBaseUrl }: { publicBaseUrl: string }) {
  const queryClient = useQueryClient();
  const asking = useConfirmBand();
  const keys = useQuery({
    queryKey: ["widget-keys"],
    queryFn: () => api<WidgetKeyView[]>("GET", API_ROUTES.widgetKeys),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["widget-keys"] });
  const create = useMutation({
    mutationFn: (key: { name: string; scope: WidgetKeyScope }) =>
      api<CreatedWidgetKeyView>("POST", API_ROUTES.widgetKeys, key),
    onSuccess: refresh,
  });
  const revoke = useMutation({
    mutationFn: (keyId: string) => api("DELETE", apiPath(API_ROUTES.widgetKey, { keyId })),
    // A key that is gone opens nothing: what was shown to set it up goes with it. Another key's stays.
    onSuccess: (_gone, keyId) => {
      if (create.data?.key.id === keyId) create.reset();
      return refresh();
    },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    create.mutate({ name: String(values.get("name") ?? ""), scope: String(values.get("scope")) as WidgetKeyScope });
    event.currentTarget.reset();
  };
  const created = create.data;
  const confirmRevoke = (key: WidgetKeyView) => {
    asking.ask(
      TEXT.widgetKeys.revokeConfirm(key.name),
      TEXT.widgetKeys.revokeNamed(key.name),
      () => revoke.mutate(key.id),
      {
        at: key.id,
      },
    );
  };
  return (
    <SettingsFold title={text.keys.title} state={countState(keys.data, text.keys.count)} kind="keys-card">
      <p className="keys-head small muted">{text.keys.explanation}</p>
      {created !== undefined && (
        <div className="notice warning stack keys-created" role="status">
          <strong>{TEXT.widgetKeys.created(created.key.name)}</strong>
          <span className="secret">{created.secret}</span>
          {created.key.scope === WIDGET_KEY_SCOPE.metrics ? (
            <>
              <span>{TEXT.widgetKeys.metricsIntro(publicBaseUrl)}</span>
              <PlainText text={TEXT.widgetKeys.metricsSnippet(publicBaseUrl, created.secret)} />
            </>
          ) : (
            <>
              <span>{TEXT.widgetKeys.snippetIntro}</span>
              <PlainText text={TEXT.widgetKeys.snippet(publicBaseUrl, created.secret)} />
            </>
          )}
        </div>
      )}
      {keys.data?.map((key) => (
        <Fragment key={key.id}>
          <div className="key-row">
            <span className="mono key-name">{key.name}</span>
            <span className="small muted">
              {text.keys.shortScopes[key.scope]}
              {TEXT.separator}
              {key.lastUsedAt === null ? text.keys.neverUsed : text.keys.lastUsed(timeAgo(key.lastUsedAt))}
            </span>
            <button className="quiet danger" type="button" onClick={() => confirmRevoke(key)}>
              {TEXT.widgetKeys.revoke}
            </button>
          </div>
          {asking.bandAt(key.id)}
        </Fragment>
      ))}
      <form className="key-form" onSubmit={submit}>
        <label>
          {text.keys.newName}
          <span className="key-form-row">
            <input name="name" required />
            <select name="scope" aria-label={text.keys.reads} defaultValue={WIDGET_KEY_SCOPE.widget}>
              {WIDGET_KEY_SCOPES.map((scope) => (
                <option key={scope} value={scope}>
                  {text.keys.scopes[scope]}
                </option>
              ))}
            </select>
            <button type="submit" disabled={create.isPending}>
              {text.keys.create}
            </button>
          </span>
        </label>
      </form>
      <ErrorNotice error={keys.error ?? create.error ?? revoke.error} />
    </SettingsFold>
  );
}
