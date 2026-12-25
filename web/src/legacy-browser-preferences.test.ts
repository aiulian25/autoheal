import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES, apiPath } from "../../src/shared/api.js";
import type { ViewPreferences } from "../../src/shared/view-preferences.js";
import { CARD_PAGES, CARD_STORAGE_KEY_PREFIX, SESSION_QUERY_KEY } from "./constants.js";
import { moveHostCardsToAccount, moveInstallDomainToAccount } from "./legacy-browser-preferences.js";
import { useSession } from "./session.js";

const keyOf = (hostId: string) => `${CARD_STORAGE_KEY_PREFIX}${CARD_PAGES.host}-${hostId}`;
const hostKeys = () => Object.keys(window.localStorage).filter((key) => key.startsWith(keyOf("")));
const HIDDEN = { pinned: ["system"], hidden: ["history"] };

function account(hostCards: ViewPreferences["hostCards"], failing = false, installDomain: string | null = null) {
  let kept: ViewPreferences = { views: [], board: null, hostCards, installDomain };
  const puts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (failing) return new Response(JSON.stringify({ error: "internal_error" }), { status: 500 });
      const changed = /host-cards\/(.+)$/.exec(url)?.[1];
      if (init?.method === "PUT" && changed !== undefined) {
        puts.push(url);
        kept = { ...kept, hostCards: { ...kept.hostCards, [changed]: JSON.parse(String(init.body)) } };
      }
      if (init?.method === "PUT" && url === API_ROUTES.accountInstallDomain) {
        kept = { ...kept, installDomain: (JSON.parse(String(init.body)) as { domain: string }).domain };
      }
      return new Response(JSON.stringify(kept), { headers: { "content-type": "application/json" } });
    }),
  );
  return { puts, kept: () => kept };
}
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

afterEach(() => {
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

describe("what an earlier version kept in the browser for each host", () => {
  it("moves to the signed-in person's account, then goes from the browser, leaving every other choice", async () => {
    window.localStorage.setItem(keyOf("h1"), JSON.stringify(HIDDEN));
    window.localStorage.setItem(keyOf("h2"), JSON.stringify({ pinned: [], hidden: ["updates"] }));
    window.localStorage.setItem("autoheal-theme", "dark");
    // The account already has its own word on h2: that stays.
    const { puts, kept } = account({ h2: { pinned: ["control"], hidden: [] } });
    const queryClient = client();

    await moveHostCardsToAccount(queryClient);

    expect(puts).toEqual([apiPath(API_ROUTES.accountHostCards, { hostId: "h1" })]);
    expect(kept().hostCards).toEqual({ h1: HIDDEN, h2: { pinned: ["control"], hidden: [] } });
    expect(hostKeys()).toEqual([]);
    expect(window.localStorage.getItem("autoheal-theme")).toBe("dark");
    expect(queryClient.getQueryData<ViewPreferences>(["view-preferences"])?.hostCards.h1).toEqual(HIDDEN);
  });

  it("goes from the browser even when the account cannot take it", async () => {
    window.localStorage.setItem(keyOf("h1"), JSON.stringify(HIDDEN));
    account({}, true);
    await moveHostCardsToAccount(client());
    expect(hostKeys()).toEqual([]);
  });

  it("asks the account nothing when the browser kept none", async () => {
    const { puts } = account({});
    await moveHostCardsToAccount(client());
    expect(puts).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("moves the domain Add a container remembered to an account that has none, and removes it either way", async () => {
    const DOMAIN_KEY = "autoheal.install.domain";
    window.localStorage.setItem(DOMAIN_KEY, " apps.example.test ");
    window.localStorage.setItem("autoheal-theme", "dark");
    const empty = account({});
    await moveInstallDomainToAccount(client());
    expect(empty.kept().installDomain).toBe("apps.example.test");
    expect(window.localStorage.getItem(DOMAIN_KEY)).toBeNull();
    expect(window.localStorage.getItem("autoheal-theme")).toBe("dark");

    // The account's own domain wins, and the browser's copy still goes.
    window.localStorage.setItem(DOMAIN_KEY, "old.example.test");
    const set = account({}, false, "lab.example.test");
    await moveInstallDomainToAccount(client());
    expect(set.kept().installDomain).toBe("lab.example.test");
    expect(window.localStorage.getItem(DOMAIN_KEY)).toBeNull();

    // An account that cannot be reached: lost rather than left behind.
    window.localStorage.setItem(DOMAIN_KEY, "old.example.test");
    account({}, true);
    await moveInstallDomainToAccount(client());
    expect(window.localStorage.getItem(DOMAIN_KEY)).toBeNull();
  });

  it("goes when the browser is found signed out, with nothing sent anywhere but the session check", async () => {
    window.localStorage.setItem("autoheal.install.domain", "apps.example.test");
    window.localStorage.setItem(keyOf("h1"), JSON.stringify(HIDDEN));
    window.localStorage.setItem("autoheal-theme", "dark");
    const asked: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        asked.push(url);
        return new Response(JSON.stringify({ error: "unauthenticated" }), { status: 401 });
      }),
    );
    const queryClient = client();
    // The same read the app makes on every visit.
    const session = renderHook(() => useSession(), {
      wrapper: ({ children }) => createElement(QueryClientProvider, { client: queryClient }, children),
    });
    await waitFor(() => expect(session.result.current.data).toBeNull());
    expect(queryClient.getQueryData(SESSION_QUERY_KEY)).toBeNull();
    expect(hostKeys()).toEqual([]);
    expect(window.localStorage.getItem("autoheal.install.domain")).toBeNull();
    expect(window.localStorage.getItem("autoheal-theme")).toBe("dark");
    expect(asked).toEqual([API_ROUTES.session]);
  });
});
