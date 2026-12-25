import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { API_ROUTES, apiPath } from "../../../src/shared/api.js";
import type { ViewPreferences } from "../../../src/shared/view-preferences.js";
import { NO_ARRANGEMENT, hiddenAway, keepArrangement } from "../card-preferences.js";
import { CARD_PAGES } from "../constants.js";
import { usePageArrangement } from "./arranged-cards.js";

afterEach(() => {
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

// The person's account, as the dashboard answers for it: it keeps each host's arrangement, and takes each change.
function account(hostCards: ViewPreferences["hostCards"] = {}) {
  let kept: ViewPreferences = { views: [], board: null, hostCards, installDomain: null };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const changed = /host-cards\/(.+)$/.exec(url)?.[1];
    if (init?.method === "PUT" && changed !== undefined) {
      kept = { ...kept, hostCards: { ...kept.hostCards, [changed]: JSON.parse(String(init.body)) } };
    }
    return new Response(JSON.stringify(kept), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { fetch, wrapper, kept: () => kept };
}

// The host page stays drawn from one host to the next, so each host's arrangement is taken as its page opens.
it("gives each host's page that host's own arrangement from the account, and keeps a change there, never in the browser", async () => {
  const { fetch, wrapper, kept } = account({ h1: { pinned: [], hidden: ["history"] } });
  const page = renderHook(({ hostId }) => usePageArrangement(CARD_PAGES.host, hostId), {
    initialProps: { hostId: "h1" },
    wrapper,
  });
  await waitFor(() => expect(page.result.current.arrangement.hidden).toEqual(["history"]));

  page.rerender({ hostId: "h2" });
  expect(page.result.current.arrangement).toEqual(NO_ARRANGEMENT);
  act(() => page.result.current.change(hiddenAway(NO_ARRANGEMENT, "system")));
  // Shown at once, and sent to the account under that host.
  expect(page.result.current.arrangement.hidden).toEqual(["system"]);
  await waitFor(() => expect(kept().hostCards.h2).toEqual({ pinned: [], hidden: ["system"] }));
  expect(fetch).toHaveBeenCalledWith(
    apiPath(API_ROUTES.accountHostCards, { hostId: "h2" }),
    expect.objectContaining({ method: "PUT" }),
  );

  page.rerender({ hostId: "h1" });
  expect(page.result.current.arrangement.hidden).toEqual(["history"]);
  page.rerender({ hostId: "h2" });
  await waitFor(() => expect(page.result.current.arrangement.hidden).toEqual(["system"]));
  // Nothing of either host is in the browser's storage.
  expect(window.localStorage.length).toBe(0);
});

it("keeps a page of its own in this browser, asking the account nothing", () => {
  const { fetch, wrapper } = account();
  keepArrangement(CARD_PAGES.attention, hiddenAway(NO_ARRANGEMENT, "healed"));
  const page = renderHook(() => usePageArrangement(CARD_PAGES.attention), { wrapper });
  expect(page.result.current.arrangement.hidden).toEqual(["healed"]);
  act(() => page.result.current.change(NO_ARRANGEMENT));
  expect(window.localStorage.length).toBe(0);
  expect(fetch).not.toHaveBeenCalled();
});
