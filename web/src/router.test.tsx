import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { API_ROUTES } from "../../src/shared/api.js";
import type { BoardView, SessionView } from "../../src/shared/api.js";
import { PATHS, SESSION_QUERY_KEY, TEXT, UNREADABLE_ANSWER_TEXT } from "./constants.js";
import { boardQuery, integrationsQuery, ollamaQuery, overviewQuery } from "./queries.js";
import { routes } from "./router.js";

const fixtures = vi.hoisted(() => ({
  pageFailure: new Error("A host view in a shape the Fleet page does not expect"),
  signInFailure: new Error("A sign-in step that cannot draw itself"),
  attention: "The Attention page",
}));
const REACT_ROUTER_FALLBACK = "Unexpected Application Error!";

// Two screens that throw while rendering, as one would given data in a shape it does not expect, and an Attention
// page that needs no data to come back to.
vi.mock("./pages/fleet-page.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pages/fleet-page.js")>()),
  FleetPage: () => {
    throw fixtures.pageFailure;
  },
}));
vi.mock("./pages/auth-pages.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pages/auth-pages.js")>()),
  LoginPage: () => {
    throw fixtures.signInFailure;
  },
}));
vi.mock("./pages/attention-page.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pages/attention-page.js")>()),
  AttentionPage: () => <p>{fixtures.attention}</p>,
}));
// Which page modules have been loaded: none until its page is first opened.
const loaded = vi.hoisted(() => new Set<string>());
vi.mock("./pages/board-page.js", async (importOriginal) => {
  loaded.add("board");
  return importOriginal<typeof import("./pages/board-page.js")>();
});
// The code of each page opened here. It arrives the first time its page is opened, and how long that takes is the
// machine's affair, not the page's: with every other test file running it can take longer than any wait for a page
// to be drawn. So a test asks for the code too, which waits for it however long it takes, and looks for the page
// after.
const pageCode = {
  attention: () => import("./pages/attention-page.js"),
  board: () => import("./pages/board-page.js"),
  fleet: () => import("./pages/fleet-page.js"),
  signIn: () => import("./pages/auth-pages.js"),
};

const session: SessionView = {
  user: { id: "u", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "csrf",
  secondFactorDone: true,
};
let client: QueryClient;

function show(path: string, signedIn: SessionView | null) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(SESSION_QUERY_KEY, signedIn);
  const emptyBoard: BoardView = { needsYou: [], autoheal: [], noticed: [], done: [] };
  client.setQueryData(boardQuery.queryKey, emptyBoard);
  client.setQueryData(ollamaQuery.queryKey, { reachable: true });
  client.setQueryData(overviewQuery.queryKey, { homeAssistant: null });
  client.setQueryData(integrationsQuery.queryKey, []);
  vi.stubGlobal(
    "EventSource",
    class {
      addEventListener() {}
      close() {}
    },
  );
  vi.stubGlobal("fetch", vi.fn());
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

afterEach(() => {
  cleanup();
  client?.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("loads a page's code the first time it is opened, not with the dashboard", async () => {
  const router = show(PATHS.home, session);
  await pageCode.attention();
  expect(await screen.findByText(fixtures.attention)).toBeTruthy();
  expect(loaded.has("board")).toBe(false);
  await router.navigate(PATHS.board);
  // Asked for by the page being opened: this test asks only after.
  await waitFor(() => expect(loaded.has("board")).toBe(true));
  await pageCode.board();
  // Drawn, not only loaded: its columns, and no notice that it failed.
  const column = TEXT.board.columns.needsYou.title;
  expect(await screen.findByRole("region", { name: column })).toBeTruthy();
  expect(screen.queryByText(TEXT.routeError.message)).toBeNull();
});

it("keeps the navigation and the session when a page fails to render, says so, and lets the person move on", async () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const router = show(PATHS.hosts, session);
  await pageCode.fleet();
  const notice = await screen.findByText(TEXT.routeError.message);
  expect(notice.getAttribute("role")).toBe("alert");
  expect(screen.getByRole("navigation", { name: TEXT.nav.label })).toBeTruthy();
  expect(screen.getByRole("button", { name: TEXT.signOut })).toBeTruthy();
  expect(screen.queryByText(REACT_ROUTER_FALLBACK)).toBeNull();
  expect(consoleError.mock.calls.some((call) => call.includes(fixtures.pageFailure))).toBe(true);

  const page = within(screen.getByRole("main"));
  expect(page.getByRole("button", { name: TEXT.routeError.reload })).toBeTruthy();
  fireEvent.click(page.getByRole("link", { name: TEXT.nav.attention }));
  await pageCode.attention();
  expect(await screen.findByText(fixtures.attention)).toBeTruthy();
  expect(screen.queryByText(TEXT.routeError.message)).toBeNull();
  expect(router.state.location.pathname).toBe(PATHS.home);
});

it("shows the same notice, never a stack trace, when a screen outside the dashboard fails to render", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  show(PATHS.login, null);
  await pageCode.signIn();
  const notice = await screen.findByText(TEXT.routeError.message);
  expect(notice.closest("main")!.className).toBe("centered");
  expect(screen.queryByText(REACT_ROUTER_FALLBACK)).toBeNull();
  expect(document.querySelector("pre")).toBeNull();
});

it("leads nowhere from the address the Users page had: Autoheal is one person's", async () => {
  show("/users", session);
  expect(await screen.findByText(TEXT.notFound)).toBeTruthy();
});

it("recovers a focused page after a gateway outage without retrying actions", async () => {
  const router = show(PATHS.home + "#updates", session);
  await screen.findByText(fixtures.attention);
  let offline = true;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    expect(init?.method).toBe("GET");
    if (path !== API_ROUTES.session) return Response.json([]);
    return offline ? new Response("Bad gateway", { status: 502 }) : Response.json(session);
  });
  vi.stubGlobal("fetch", fetch);
  await client.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
  await screen.findByRole("button", { name: "Retry now" });
  expect(screen.queryByText(fixtures.attention)).toBeNull();
  offline = false;
  await screen.findByText(fixtures.attention, {}, { timeout: 6000 });
  expect(router.state.location.hash).toBe("#updates");
});

// FIX-220: a session answer cut off on the way is a success by its status and unreadable all the same.
const cutShort = () => new Response('{"user":{"id":"u","userna', { headers: { "content-type": "application/json" } });
const sessionReadsOf = (fetch: ReturnType<typeof vi.fn>) =>
  fetch.mock.calls.filter(([path]) => path === API_ROUTES.session).length;

it("reads the session again by itself after answers cut short, and comes back when one can be read", async () => {
  const router = show(PATHS.home + "#updates", session);
  await screen.findByText(fixtures.attention);
  let unreadable = true;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    expect(init?.method).toBe("GET");
    if (path !== API_ROUTES.session) return Response.json([]);
    return unreadable ? cutShort() : Response.json(session);
  });
  vi.stubGlobal("fetch", fetch);
  await client.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
  await screen.findByRole("button", { name: TEXT.sessionRead.retryNow });
  expect(screen.queryByText(fixtures.attention)).toBeNull();

  unreadable = false;

  await screen.findByText(fixtures.attention, {}, { timeout: 6000 });
  expect(router.state.location.hash).toBe("#updates");
});

it("stops asking by itself for a session answer that stays unreadable, says so, and asks again when told to", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
  show(PATHS.home, session);
  await screen.findByText(fixtures.attention);
  let unreadable = true;
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    expect(init?.method).toBe("GET");
    if (path !== API_ROUTES.session) return Response.json([]);
    return unreadable ? cutShort() : Response.json(session);
  });
  vi.stubGlobal("fetch", fetch);
  await client.invalidateQueries({ queryKey: SESSION_QUERY_KEY });

  // Every wait it would make, and more: three tries of its own after the first read, then none.
  for (let waits = 0; waits < 6; waits += 1) await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(sessionReadsOf(fetch)).toBe(4);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe(UNREADABLE_ANSWER_TEXT.read);
  expect(screen.queryByRole("status")).toBeNull();

  // Asked again at a person's word alone: once while it is still unreadable, then with an answer that can be read.
  fireEvent.click(screen.getByRole("button", { name: TEXT.sessionRead.retryNow }));
  await waitFor(() => expect(sessionReadsOf(fetch)).toBe(5));
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(sessionReadsOf(fetch)).toBe(5);
  unreadable = false;
  fireEvent.click(await screen.findByRole("button", { name: TEXT.sessionRead.retryNow }));
  await screen.findByText(fixtures.attention);
  expect(sessionReadsOf(fetch)).toBe(6);
});

it("returns to sign-in if the session expired during the outage", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const router = show(PATHS.home, session);
  await screen.findByText(fixtures.attention);
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
    .mockImplementation(async () => new Response("Unauthorized", { status: 401 }));
  vi.stubGlobal("fetch", fetch);
  await client.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
  fireEvent.click(await screen.findByRole("button", { name: "Retry now" }));
  await waitFor(() => expect(router.state.location.pathname).toBe(PATHS.login));
  expect(screen.queryByText(fixtures.attention)).toBeNull();
});
