import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { API_ROUTES, apiPath } from "../../src/shared/api.js";
import { VIEW_LIMITS, type ViewPreferences } from "../../src/shared/view-preferences.js";
import { api } from "./api-client.js";
import {
  forgetLegacyHostArrangements,
  forgetLegacyInstallDomain,
  legacyHostArrangements,
  legacyInstallDomain,
} from "./card-preferences.js";
import { keepSavedPreferences, viewPreferencesQuery } from "./queries.js";

const within = (ids: readonly string[]) => ids.slice(0, VIEW_LIMITS.arrangedCards);

/**
 * Earlier versions kept each host's card arrangement in this browser, under a key holding the host's id, where it
 * outlived signing out. What a signed-in browser still holds goes to the person's account, where the account has
 * nothing for that host yet; then the browser's copy goes, whether or not the move went through, so no host's id is
 * left in it.
 */
export async function moveHostCardsToAccount(queryClient: QueryClient) {
  const legacy = legacyHostArrangements();
  if (legacy.length === 0) return;
  try {
    const current = await queryClient.fetchQuery(viewPreferencesQuery);
    for (const { hostId, arrangement } of legacy.filter(({ hostId }) => !(hostId in current.hostCards))) {
      const saved = await api<ViewPreferences>("PUT", apiPath(API_ROUTES.accountHostCards, { hostId }), {
        pinned: within(arrangement.pinned),
        hidden: within(arrangement.hidden),
      });
      keepSavedPreferences(queryClient, saved, { hostCards: hostId });
    }
  } catch {
    // The account could not take them: they are lost rather than left behind in the browser.
  } finally {
    forgetLegacyHostArrangements();
  }
}

/**
 * The same for the domain Add a container remembered: to the account where it has none yet, then gone from the browser
 * either way.
 */
export async function moveInstallDomainToAccount(queryClient: QueryClient) {
  const legacy = legacyInstallDomain();
  if (legacy === null) return;
  const domain = legacy.trim().slice(0, VIEW_LIMITS.domainCharacters);
  try {
    const current = await queryClient.fetchQuery(viewPreferencesQuery);
    if (domain !== "" && current.installDomain === null) {
      const saved = await api<ViewPreferences>("PUT", API_ROUTES.accountInstallDomain, { domain });
      keepSavedPreferences(queryClient, saved, "installDomain");
    }
  } catch {
    // The account could not take it: it is lost rather than left behind in the browser.
  } finally {
    forgetLegacyInstallDomain();
  }
}

/** Once the dashboard opens for a signed-in person, what an earlier version left in this browser is moved and removed. */
export function useLegacyBrowserPreferences(signedIn: boolean) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!signedIn) return;
    void moveHostCardsToAccount(queryClient);
    void moveInstallDomainToAccount(queryClient);
  }, [signedIn, queryClient]);
}
