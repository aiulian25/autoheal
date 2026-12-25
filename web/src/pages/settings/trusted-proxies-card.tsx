import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Fragment, type FormEvent } from "react";
import { API_ROUTES, type SettingsView, type TrustedProxiesView } from "../../../../src/shared/api.js";
import { INTEGRATION_SOURCES } from "../../../../src/shared/constants.js";
import { api } from "../../api-client.js";
import { ErrorNotice } from "../../components/common.js";
import { BAND_TONE, useConfirmBand } from "../../components/confirm-band.js";
import { TEXT } from "../../constants.js";
import { settingsQuery } from "../../queries.js";
import { refreshSettingsNotice } from "./refresh-settings-notice.js";
import { countState, SettingsFold } from "./settings-fold.js";

const text = TEXT.settingsPage;
// Where the question about the proxy this request came through is drawn: no address is called this.
const OFFERED = "offered";

// How the person's own request came in: straight from their browser, through a proxy Autoheal does not
// trust yet, or through one it trusts.
function arrivalLine(view: TrustedProxiesView): string {
  const proxies = text.proxies;
  if (view.forwardedFor === null) {
    return proxies.direct(view.peer);
  }
  return view.seenAs === view.peer
    ? proxies.notTrusted(view.peer, view.forwardedFor)
    : proxies.trusted(view.peer, view.seenAs);
}

// The proxy this request came through, when Autoheal does not take its word yet: the one to offer trusting.
const untrustedProxyOf = (view: TrustedProxiesView) =>
  view.forwardedFor !== null && view.seenAs === view.peer ? view.peer : null;

export function TrustedProxiesCard({ view }: { view: TrustedProxiesView }) {
  const queryClient = useQueryClient();
  const save = useMutation({
    // One change after another, each on top of the list the last one kept: two quick ones keep each other.
    scope: { id: API_ROUTES.trustedProxies },
    mutationFn: (change: (addresses: string[]) => string[]) => {
      const kept = queryClient.getQueryData<SettingsView>(settingsQuery.queryKey)?.trustedProxies.addresses ?? [];
      return api<TrustedProxiesView>("PUT", API_ROUTES.trustedProxies, { addresses: change(kept) });
    },
    onSuccess: (trustedProxies) => {
      queryClient.setQueryData<SettingsView>(
        settingsQuery.queryKey,
        (settings) => settings && { ...settings, trustedProxies },
      );
      void refreshSettingsNotice(queryClient);
    },
  });
  const proxies = text.proxies;
  const asking = useConfirmBand();
  const fixed = view.source === INTEGRATION_SOURCES.environment;
  const offered = fixed ? null : untrustedProxyOf(view);
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const entry = String(new FormData(event.currentTarget).get("address") ?? "").trim();
    save.mutate((addresses) => [...addresses, entry]);
    event.currentTarget.reset();
  };
  const state = [countState(view.addresses, proxies.count), fixed ? text.fold.fromEnvironment : null]
    .filter((part) => part !== null)
    .join(TEXT.separator);
  return (
    <SettingsFold title={proxies.title} state={state} kind="keys-card" attention={offered !== null}>
      <p className="keys-head small muted">{proxies.explanation}</p>
      <div className="key-row">
        <span className="arrival small">{arrivalLine(view)}</span>
        {offered !== null && (
          <button
            type="button"
            disabled={save.isPending}
            onClick={() =>
              asking.ask(
                proxies.trustConfirm(offered, view.forwardedFor ?? offered),
                proxies.trust(offered),
                () => save.mutate((addresses) => [...addresses, offered]),
                { at: OFFERED, tone: BAND_TONE.warning, icon: "lock" },
              )
            }
          >
            {proxies.trust(offered)}
          </button>
        )}
      </div>
      {asking.bandAt(OFFERED)}
      {view.addresses.map((address) => (
        <Fragment key={address}>
          <div className="key-row">
            <span className="mono">{address}</span>
            {!fixed && (
              <button
                className="quiet danger"
                type="button"
                disabled={save.isPending}
                onClick={() =>
                  asking.ask(
                    proxies.removeConfirm(address),
                    proxies.removeNamed(address),
                    () => save.mutate((addresses) => addresses.filter((other) => other !== address)),
                    { at: address },
                  )
                }
              >
                {proxies.remove}
              </button>
            )}
          </div>
          {asking.bandAt(address)}
        </Fragment>
      ))}
      {fixed ? (
        <p className="key-form small muted">{proxies.fromEnvironment}</p>
      ) : (
        <form className="key-form" onSubmit={add}>
          <label>
            {proxies.newAddress}
            <span className="key-form-row">
              <input name="address" required placeholder={proxies.placeholder} />
              <button type="submit" disabled={save.isPending}>
                {proxies.add}
              </button>
            </span>
          </label>
        </form>
      )}
      <ErrorNotice error={save.error} />
    </SettingsFold>
  );
}
