import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { API_ROUTES, type SessionView } from "../../src/shared/api.js";
import { HTTP_STATUS } from "../../src/shared/constants.js";
import { ApiError, api, rememberCsrfToken } from "./api-client.js";
import { forgetLegacyHostArrangements, forgetLegacyInstallDomain } from "./card-preferences.js";
import { PATHS, SESSION_QUERY_KEY } from "./constants.js";

/** Every query but the session: what one person's sign-in fetched, which nobody signed in after them may see. */
export const forgetPrivateData = (queryClient: QueryClient) =>
  queryClient.removeQueries({ predicate: (query) => query.queryKey[0] !== SESSION_QUERY_KEY[0] });

async function loadSession({ client }: { client: QueryClient }): Promise<SessionView | null> {
  const before = client.getQueryData<SessionView | null>(SESSION_QUERY_KEY)?.user.id;
  try {
    const session = await api<SessionView>("GET", API_ROUTES.session);
    rememberCsrfToken(session.csrfToken);
    // Another person signed in meanwhile, from another tab: what the last one's pages fetched goes before theirs show.
    if (before !== undefined && before !== session.user.id) forgetPrivateData(client);
    return session;
  } catch (error) {
    if (error instanceof ApiError && error.status === HTTP_STATUS.unauthorized) {
      rememberCsrfToken(null);
      // Nobody is signed in: what an earlier version kept here about the person's hosts and domain goes now.
      forgetLegacyHostArrangements();
      forgetLegacyInstallDomain();
      return null;
    }
    throw error;
  }
}

export const useSession = () => useQuery({ queryKey: SESSION_QUERY_KEY, queryFn: loadSession });

export function useRefreshSession() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
}

/**
 * Open while a sign-in step shows what is given only once (recovery codes, the backup passphrase) and the person has not
 * yet said they saved it. In memory alone, for this page: gone on Done, on leaving the page and on being signed out.
 */
export const oneTimeHandoff = { open: false };

/** Where a signed-in person must go before the dashboard opens, or null when nothing is left. */
export function requiredStep(session: SessionView | null): string | null {
  if (session === null) {
    return PATHS.login;
  }
  if (session.user.totpEnabled && !session.secondFactorDone) {
    return PATHS.secondFactor;
  }
  if (session.user.mustChangePassword) {
    return PATHS.changePassword;
  }
  if (!session.user.totpEnabled) {
    return PATHS.totpSetup;
  }
  return null;
}

/** The session inside the signed-in app, where the router guarantees there is one. */
export const useSignedInSession = (): SessionView => useSession().data!;
