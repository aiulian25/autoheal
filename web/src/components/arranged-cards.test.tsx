import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { API_ROUTES, apiPath } from "../../../src/shared/api.js";
import type { ViewPreferences } from "../../../src/shared/view-preferences.js";
import { NO_ARRANGEMENT, hiddenAway, keepArrangement, pinnedFirst } from "../card-preferences.js";
import { CARD_PAGES, TEXT } from "../constants.js";
import { keepSavedPreferences, viewPreferencesQuery } from "../queries.js";
import { ArrangeLine, usePageArrangement, type PageArrangement } from "./arranged-cards.js";

afterEach(() => {
  cleanup();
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
  return { fetch, wrapper, client, kept: () => kept };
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

// The same account, with its answers held back or refused when a test says so.
function slowAccount(hostCards: ViewPreferences["hostCards"] = {}) {
  const served = account(hostCards);
  const answer = served.fetch.getMockImplementation()!;
  const held: (() => void)[] = [];
  const state = { holding: false, refusing: false };
  served.fetch.mockImplementation(async (url, init) => {
    if (state.holding) await new Promise<void>((resolve) => held.push(resolve));
    if (state.refusing && init?.method === "PUT")
      return new Response(JSON.stringify({ error: "internal" }), { status: 500 });
    return answer(url, init);
  });
  const saves = () => served.fetch.mock.calls.filter(([, init]) => init?.method === "PUT");
  return { ...served, state, saves, letNext: () => held.shift()!() };
}
const hostPage = (wrapper: ReturnType<typeof account>["wrapper"], hostId = "h1") =>
  renderHook((props) => usePageArrangement(CARD_PAGES.host, props.hostId), { initialProps: { hostId }, wrapper });

it("takes no change to a host's cards until what the account keeps for it has been read", async () => {
  const { wrapper, state, saves, letNext, kept } = slowAccount({ h1: { pinned: ["system"], hidden: ["history"] } });
  state.holding = true;
  const page = hostPage(wrapper);
  expect(page.result.current.ready).toBe(false);

  act(() => page.result.current.change(hiddenAway(NO_ARRANGEMENT, "updates")));
  expect(page.result.current.arrangement).toEqual(NO_ARRANGEMENT);
  expect(saves()).toHaveLength(0);

  state.holding = false;
  letNext();
  await waitFor(() => expect(page.result.current.ready).toBe(true));
  // What was kept is the start of the first change, and none of it is lost.
  act(() => page.result.current.change(hiddenAway(page.result.current.arrangement, "updates")));
  await waitFor(() => expect(kept().hostCards.h1).toEqual({ pinned: ["system"], hidden: ["history", "updates"] }));
});

it("says when a host's change was not saved, and saves what is shown when asked again", async () => {
  const { wrapper, state, saves, kept } = slowAccount();
  const page = hostPage(wrapper);
  await waitFor(() => expect(page.result.current.ready).toBe(true));
  expect(page.result.current.unsaved).toBeNull();

  state.refusing = true;
  act(() => page.result.current.change(hiddenAway(NO_ARRANGEMENT, "system")));
  await waitFor(() => expect(page.result.current.unsaved).not.toBeNull());
  expect(page.result.current.arrangement.hidden).toEqual(["system"]);
  expect(kept().hostCards.h1).toBeUndefined();

  state.refusing = false;
  act(() => page.result.current.unsaved!.retry());
  await waitFor(() => expect(page.result.current.unsaved).toBeNull());
  expect(saves()).toHaveLength(2);
  expect(kept().hostCards.h1).toEqual(page.result.current.arrangement);
});

it("sends two quick changes to a host one after the other, so the account ends on what is shown", async () => {
  const { wrapper, state, saves, letNext, kept } = slowAccount();
  const page = hostPage(wrapper);
  await waitFor(() => expect(page.result.current.ready).toBe(true));

  state.holding = true;
  act(() => page.result.current.change(hiddenAway(NO_ARRANGEMENT, "system")));
  act(() => page.result.current.change(pinnedFirst(page.result.current.arrangement, "history")));
  await waitFor(() => expect(saves()).toHaveLength(1));
  // The second waits for the first to be answered.
  letNext();
  await waitFor(() => expect(saves()).toHaveLength(2));
  state.holding = false;
  letNext();

  await waitFor(() => expect(kept().hostCards.h1).toEqual({ pinned: ["history"], hidden: ["system"] }));
  expect(page.result.current.arrangement).toEqual(kept().hostCards.h1);
  expect(page.result.current.unsaved).toBeNull();
});

it("shows what the account kept, not what it refused, on coming back to a host", async () => {
  const { wrapper, state } = slowAccount({ h1: { pinned: [], hidden: ["history"] } });
  const page = hostPage(wrapper);
  await waitFor(() => expect(page.result.current.arrangement.hidden).toEqual(["history"]));

  state.refusing = true;
  act(() => page.result.current.change(hiddenAway(page.result.current.arrangement, "system")));
  await waitFor(() => expect(page.result.current.unsaved).not.toBeNull());

  page.rerender({ hostId: "h2" });
  expect(page.result.current.unsaved).toBeNull();
  page.rerender({ hostId: "h1" });
  expect(page.result.current.arrangement.hidden).toEqual(["history"]);
  expect(page.result.current.unsaved).toBeNull();
});

it("says on the page's line that a change was not saved, offers to save it again, and holds arranging until it may", () => {
  const retry = vi.fn();
  const page: PageArrangement = {
    arrangement: NO_ARRANGEMENT,
    change: vi.fn(),
    arranging: false,
    setArranging: vi.fn(),
    ready: false,
    unsaved: { retry },
  };
  const line = render(<ArrangeLine cards={[]} page={page} />);
  expect(screen.getByRole("alert").textContent).toContain(TEXT.arrange.notSaved);
  fireEvent.click(screen.getByRole("button", { name: TEXT.arrange.saveAgain }));
  expect(retry).toHaveBeenCalledOnce();
  expect((screen.getByRole("button", { name: TEXT.arrange.start }) as HTMLButtonElement).disabled).toBe(true);

  line.rerender(<ArrangeLine cards={[]} page={{ ...page, ready: true, unsaved: null }} />);
  expect(screen.queryByRole("alert")).toBeNull();
  expect((screen.getByRole("button", { name: TEXT.arrange.start }) as HTMLButtonElement).disabled).toBe(false);
});

// FIX-196: every save answers with all the preferences as they stood when it was taken.
it("keeps a later change to another host, and what else the account holds, when an earlier save answers last", async () => {
  const { fetch, wrapper, client, kept } = account({ h3: { pinned: ["system"], hidden: [] } });
  const answer = fetch.getMockImplementation()!;
  const held: (() => void)[] = [];
  let holding = false;
  // The account takes each save as it arrives; only its answer is held back.
  fetch.mockImplementation(async (url, init) => {
    const answered = await answer(url, init);
    if (holding && init?.method === "PUT") await new Promise<void>((resolve) => held.push(resolve));
    return answered;
  });
  const page = hostPage(wrapper);
  await waitFor(() => expect(page.result.current.ready).toBe(true));
  const preferences = () => client.getQueryData<ViewPreferences>(viewPreferencesQuery.queryKey)!;
  client.setQueryData<ViewPreferences>(viewPreferencesQuery.queryKey, {
    ...preferences(),
    installDomain: "example.test",
  });

  holding = true;
  act(() => page.result.current.change(hiddenAway(NO_ARRANGEMENT, "history")));
  await waitFor(() => expect(held).toHaveLength(1));
  page.rerender({ hostId: "h2" });
  act(() => page.result.current.change(hiddenAway(NO_ARRANGEMENT, "system")));
  await waitFor(() => expect(held).toHaveLength(2));
  // The second host's answer first, then the first host's, taken before the second host's change.
  act(() => held[1]!());
  await waitFor(() => expect(preferences().hostCards.h2).toEqual({ pinned: [], hidden: ["system"] }));
  act(() => held[0]!());
  await waitFor(() => expect(preferences().hostCards.h1).toEqual({ pinned: [], hidden: ["history"] }));

  expect(preferences().hostCards).toEqual(kept().hostCards);
  expect(preferences().installDomain).toBe("example.test");
  // Seen from each page: back on the first host, then the second, then one neither save touched.
  page.rerender({ hostId: "h1" });
  expect(page.result.current.arrangement.hidden).toEqual(["history"]);
  page.rerender({ hostId: "h2" });
  expect(page.result.current.arrangement.hidden).toEqual(["system"]);
  page.rerender({ hostId: "h3" });
  expect(page.result.current.arrangement.pinned).toEqual(["system"]);
});

it("takes only its own part from a save's answer: another part changed since stays as it is", () => {
  const client = new QueryClient();
  const known: ViewPreferences = {
    views: [],
    board: null,
    hostCards: { h1: { pinned: ["a"], hidden: [] } },
    installDomain: "new.example.test",
  };
  client.setQueryData(viewPreferencesQuery.queryKey, known);
  const late: ViewPreferences = {
    views: [],
    board: { order: [], hidden: [] },
    hostCards: {},
    installDomain: "old.example.test",
  };

  keepSavedPreferences(client, late, "board");
  expect(client.getQueryData(viewPreferencesQuery.queryKey)).toEqual({ ...known, board: late.board });

  // A host whose cards the account no longer keeps loses its entry; the others stay.
  keepSavedPreferences(client, { ...late, hostCards: {} }, { hostCards: "h2" });
  keepSavedPreferences(client, late, { hostCards: "h1" });
  expect(client.getQueryData<ViewPreferences>(viewPreferencesQuery.queryKey)).toEqual({
    ...known,
    board: late.board,
    hostCards: {},
  });
});
