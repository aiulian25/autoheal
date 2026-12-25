import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  CSRF_HEADER,
  type SessionView,
  type IntegrationView,
  type NotificationDeliveryView,
} from "../../../src/shared/api.js";
import { api, rememberCsrfToken } from "../api-client.js";
import { LIVE_LOST_NOTICE_AFTER_MILLISECONDS, PATHS, SESSION_QUERY_KEY, TEXT } from "../constants.js";
import { timeOfDay } from "../format.js";
import {
  boardQuery,
  integrationsQuery,
  jarvisQuery,
  networkOverviewQuery,
  ollamaQuery,
  overviewQuery,
  routerSettingsQuery,
} from "../queries.js";
import { SignedInApp } from "../router.js";

const session: SessionView = {
  user: { id: "u", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "csrf",
  secondFactorDone: true,
};
let client: QueryClient;
// Long enough to render that React yields before it commits the sign-in page: until then the signed-in page is
// still mounted, and any update that reaches it first renders it again.
const RENDER_STALL_MILLISECONDS = 20;
function SlowSignIn() {
  const until = performance.now() + RENDER_STALL_MILLISECONDS;
  while (performance.now() < until);
  return <p>Sign in</p>;
}
// The live stream, as much as the layout needs: a test can say how it went.
class FakeEventSource {
  static readonly CLOSED = 2;
  static last: FakeEventSource | null = null;
  readonly listeners = new Map<string, () => void>();
  readyState = 0;

  constructor() {
    FakeEventSource.last = this;
  }

  addEventListener(kind: string, listener: () => void) {
    this.listeners.set(kind, listener);
  }

  close() {}

  send(kind: string) {
    this.listeners.get(kind)?.();
  }
}
let router: ReturnType<typeof createMemoryRouter>;
function show() {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(SESSION_QUERY_KEY, session);
  rememberCsrfToken(session.csrfToken);
  client.setQueryData(boardQuery.queryKey, { needsYou: [] });
  client.setQueryData(ollamaQuery.queryKey, { reachable: true });
  client.setQueryData(overviewQuery.queryKey, { homeAssistant: null });
  client.setQueryData(routerSettingsQuery.queryKey, { configured: false });
  client.setQueryData(jarvisQuery.queryKey, { connected: false });
  client.setQueryData(integrationsQuery.queryKey, [
    { kind: "gotify", source: "dashboard", url: "https://gotify.test", tokenSet: true, topic: null, plainHttp: false },
  ]);
  vi.stubGlobal("EventSource", FakeEventSource);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  router = createMemoryRouter(
    [
      {
        path: PATHS.home,
        element: <SignedInApp />,
        children: [
          { index: true, element: <p>Attention</p> },
          { path: PATHS.hosts, element: <p>Fleet page</p> },
          { path: PATHS.settings, element: <p>Settings page</p> },
        ],
      },
      { path: PATHS.login, element: <SlowSignIn /> },
    ],
    { initialEntries: [PATHS.home] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return fetch;
}
afterEach(() => {
  cleanup();
  client?.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rememberCsrfToken(null);
});
// A connection made before it could be named, so called Jarvis: heard on its key, with no test question answered.
const ON_ITS_KEY = {
  connected: true,
  paused: false,
  name: "Jarvis",
  homeAssistantConnected: true,
  asking: { ready: false },
};

it("lists what is connected on every page, Jarvis and the router among them", async () => {
  show();
  await screen.findByRole("list", { name: "Connections" });
  expect(screen.queryByText(/Jarvis/)).toBeNull();
  act(() => {
    client.setQueryData(jarvisQuery.queryKey, { ...ON_ITS_KEY, lastHeardAt: Date.now() });
    client.setQueryData(routerSettingsQuery.queryKey, { configured: true });
    client.setQueryData(networkOverviewQuery.queryKey, { connected: true });
  });
  await screen.findByText("Jarvis connected");
  await screen.findByText("Router connected");

  fireEvent.click(screen.getByRole("link", { name: "Fleet" }));
  await screen.findByText("Fleet page");
  expect(screen.getByRole("list", { name: "Connections" })).toBeTruthy();
  expect(screen.getByText("Jarvis connected")).toBeTruthy();

  act(() => {
    client.setQueryData(jarvisQuery.queryKey, { ...ON_ITS_KEY, lastHeardAt: 1 });
  });
  await screen.findByText("Jarvis not heard from");
  act(() => {
    client.setQueryData(jarvisQuery.queryKey, { ...ON_ITS_KEY, paused: true, lastHeardAt: 1 });
  });
  await screen.findByText("Jarvis paused");
});

it("brings the current section to the middle of the menu's row, which scrolls on a phone", async () => {
  show();
  const menu = await screen.findByRole("navigation", { name: TEXT.nav.label });
  // A phone's row shows 300 pixels; each link sits where it is with the row scrolled back to its start.
  Object.defineProperty(menu, "clientWidth", { value: 300 });
  const placed = {
    [TEXT.nav.attention]: { start: 0, width: 99 },
    [TEXT.nav.fleet]: { start: 120, width: 80 },
    [TEXT.nav.settings]: { start: 430, width: 94 },
  };
  for (const [name, place] of Object.entries(placed)) {
    vi.spyOn(within(menu).getByRole("link", { name }), "getBoundingClientRect").mockImplementation(
      () => ({ left: place.start - menu.scrollLeft, width: place.width }) as DOMRect,
    );
  }
  fireEvent.click(within(menu).getByRole("link", { name: TEXT.nav.settings }));
  await screen.findByText("Settings page");
  expect(menu.scrollLeft).toBe(430 - (300 - 94) / 2);

  // The router's section joins the menu ahead of Settings and moves it along: it is brought back to the middle.
  placed[TEXT.nav.settings]!.start = 530;
  act(() => client.setQueryData(routerSettingsQuery.queryKey, { configured: true }));
  await within(menu).findByRole("link", { name: TEXT.nav.network });
  expect(menu.scrollLeft).toBe(530 - (300 - 94) / 2);

  fireEvent.click(within(menu).getByRole("link", { name: TEXT.nav.fleet }));
  await screen.findByText("Fleet page");
  expect(menu.scrollLeft).toBe(120 - (300 - 80) / 2);
});

it("sums the connections up in one line that leads to Settings, its dot as bad as the worst of them", async () => {
  show();
  const summary = async (name: string) => screen.findByRole("link", { name: `Connections: ${name}` });
  // Ollama answers; Gotify is set up but has sent nothing yet; Home Assistant is off.
  expect((await summary("1 connected")).getAttribute("href")).toBe(PATHS.settings);

  const dotOf = (link: HTMLElement) => link.querySelector(".status-dot")!.className;
  const ollamaAnswers = (reachable: boolean) => act(() => client.setQueryData(ollamaQuery.queryKey, { reachable }));
  const gotifySent = (delivery: NotificationDeliveryView) =>
    act(() => {
      client.setQueryData<IntegrationView[]>(integrationsQuery.queryKey, (rows) =>
        rows!.map((row) => ({ ...row, delivery })),
      );
    });

  ollamaAnswers(false);
  const failing = await summary("1 problem");
  expect(failing.textContent).toBe("1 problem");
  expect(dotOf(failing)).toContain("tone-danger");

  gotifySent({ status: "healthy", lastAttemptAt: Date.now(), lastSuccessAt: Date.now(), failureCode: null });
  const mixed = await summary("1 connected · 1 problem");
  expect(mixed.textContent).toBe("1 connected · 1 problem");
  expect(dotOf(mixed)).toContain("tone-danger");

  ollamaAnswers(true);
  expect(dotOf(await summary("2 connected"))).toContain("tone-good");

  ollamaAnswers(false);
  gotifySent({ status: "degraded", lastAttemptAt: Date.now(), lastSuccessAt: null, failureCode: "refused" });
  expect((await summary("2 problems")).textContent).toBe("2 problems");

  // Nothing working and nothing failing, as while Ollama is still being asked: no line, rather than a green dot.
  gotifySent({ status: "unknown", lastAttemptAt: null, lastSuccessAt: null, failureCode: null });
  await act(() => client.resetQueries({ queryKey: ollamaQuery.queryKey }));
  await waitFor(() => expect(screen.queryByRole("link", { name: /^Connections:/ })).toBeNull());
  expect(screen.getByRole("list", { name: TEXT.nav.connections })).toBeTruthy();
});

it("says on every page when it has lost contact with Autoheal, and since when, until contact is back", async () => {
  const fetch = show();
  // What the open stream reads again never comes back here: the page keeps what it shows.
  fetch.mockReturnValue(new Promise(() => {}));
  await screen.findByRole("list", { name: "Connections" });
  vi.useFakeTimers();
  const lostAt = Date.now();
  const notice = TEXT.connectionLost(timeOfDay(lostAt));
  act(() => FakeEventSource.last!.send("error"));
  act(() => vi.advanceTimersByTime(LIVE_LOST_NOTICE_AFTER_MILLISECONDS - 1));
  expect(screen.queryByText(notice)).toBeNull();
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getByRole("status").textContent).toBe(notice);

  act(() => FakeEventSource.last!.send("open"));
  expect(screen.queryByText(notice)).toBeNull();
});

it("calls an assistant on the blueprint connected by what comes back to Autoheal, as it never calls", async () => {
  show();
  await screen.findByRole("list", { name: "Connections" });
  const onTheBlueprint = {
    connected: true,
    paused: false,
    name: null,
    lastHeardAt: null,
    homeAssistantConnected: true,
  };
  act(() => {
    client.setQueryData(jarvisQuery.queryKey, { ...onTheBlueprint, asking: { ready: true } });
  });
  await screen.findByText("Assistant connected");
  act(() => {
    client.setQueryData(jarvisQuery.queryKey, { ...onTheBlueprint, asking: { ready: false } });
  });
  await screen.findByText("Assistant not heard from");
  act(() => {
    client.setQueryData(jarvisQuery.queryKey, {
      ...onTheBlueprint,
      homeAssistantConnected: false,
      asking: { ready: true },
    });
  });
  await screen.findByText("Assistant not heard from");
});

it("does not call a configured notification channel sending or healthy before any observed attempt", async () => {
  const fetch = show();
  await screen.findByRole("list", { name: "Connections" });
  expect(screen.queryByText("Gotify sending")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("shows refused and timed-out attempts as degraded, then a server-accepted success with timestamps", async () => {
  show();
  expect(await screen.findByText("Gotify: Configured; untested")).toBeTruthy();
  expect(
    screen.getByText("Gotify: Configured; untested").closest("li")!.querySelector(".status-dot")!.className,
  ).toContain("off");
  const update = (delivery: NotificationDeliveryView) =>
    act(() => {
      client.setQueryData<IntegrationView[]>(integrationsQuery.queryKey, (rows) =>
        rows!.map((row) => ({ ...row, delivery })),
      );
    });
  for (const failureCode of ["refused", "timeout"] as const) {
    update({ status: "degraded", lastAttemptAt: Date.now(), lastSuccessAt: null, failureCode });
    const failed = await screen.findByText(/^Gotify: Last attempt failed/);
    expect(failed.closest("li")!.querySelector(".status-dot")!.className).toContain("tone-danger");
    expect(failed.title).toContain(failureCode === "timeout" ? "timed out" : "refused");
    expect(screen.queryByText(/Gotify.*sending/)).toBeNull();
  }
  update({ status: "healthy", lastAttemptAt: Date.now(), lastSuccessAt: Date.now(), failureCode: null });
  const accepted = await screen.findByText(/^Gotify: Last accepted by server/);
  expect(accepted.closest("li")!.querySelector(".status-dot")!.className).toContain("tone-good");
  expect(accepted.title).toContain("Last attempt:");
  expect(accepted.title).toContain("does not confirm device receipt");
});

it("forgets private data when the session ends without a sign-out, as an idle timeout or a restore ends it", async () => {
  show();
  client.setQueryData(["private-detail", "one"], { secret: "synthetic-private-data" });
  await screen.findByRole("list", { name: "Connections" });

  // What the session's re-check after a 401 answers: nobody is signed in any more.
  act(() => {
    client.setQueryData(SESSION_QUERY_KEY, null);
  });

  expect(await screen.findByText("Sign in")).toBeTruthy();
  expect(
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey),
  ).toEqual([SESSION_QUERY_KEY]);
});

it("forgets the last person's data before showing anything to another signed in from another tab", async () => {
  const fetch = show();
  const another: SessionView = { ...session, user: { ...session.user, id: "r", username: "rowan" } };
  fetch.mockImplementation(async (url: string) =>
    url === API_ROUTES.session
      ? new Response(JSON.stringify(another), { status: 200, headers: { "content-type": "application/json" } })
      : new Promise<Response>(() => undefined),
  );
  client.setQueryData(["private-detail", "one"], { secret: "synthetic-private-data" });
  await screen.findByRole("list", { name: "Connections" });

  await act(() => client.invalidateQueries({ queryKey: SESSION_QUERY_KEY }));

  expect(client.getQueryData(SESSION_QUERY_KEY)).toEqual(another);
  expect(client.getQueryData(["private-detail", "one"])).toBeUndefined();
  expect(router.state.location.pathname).toBe(PATHS.home);
});

// This browser's tabs of the dashboard, as they hear one another: what one says reaches every other, never itself.
class FakeTabs {
  static open: FakeTabs[] = [];
  static said: unknown[] = [];
  onmessage: ((message: { data: unknown }) => void) | null = null;
  constructor(readonly name: string) {
    FakeTabs.open.push(this);
  }
  postMessage(data: unknown) {
    FakeTabs.said.push(data);
    for (const other of FakeTabs.open) if (other !== this && other.name === this.name) other.onmessage?.({ data });
  }
  close() {
    FakeTabs.open = FakeTabs.open.filter((tab) => tab !== this);
  }
}
const withOtherTabs = () => {
  FakeTabs.open = [];
  FakeTabs.said = [];
  vi.stubGlobal("BroadcastChannel", FakeTabs);
};

it("goes back to sign-in the moment another tab of this browser signs out, forgetting what it had fetched", async () => {
  withOtherTabs();
  const fetch = show();
  client.setQueryData(["private-detail", "one"], { secret: "synthetic-private-data" });
  await screen.findByRole("list", { name: "Connections" });

  // The other tab's sign-out was confirmed: it says so, and says nothing else.
  act(() => new FakeTabs("autoheal-session").postMessage("signed-out"));

  expect(await screen.findByText("Sign in")).toBeTruthy();
  expect(client.getQueryData(SESSION_QUERY_KEY)).toBeNull();
  expect(
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey),
  ).toEqual([SESSION_QUERY_KEY]);
  // No request of its own had to be refused first.
  expect(fetch).not.toHaveBeenCalled();
});

it("ignores any other word from another tab, and tells the other tabs only once its own sign-out is confirmed", async () => {
  withOtherTabs();
  const fetch = show();
  act(() => new FakeTabs("autoheal-session").postMessage("anything-else"));
  act(() => new FakeTabs("another-channel").postMessage("signed-out"));
  expect(client.getQueryData(SESSION_QUERY_KEY)).toEqual(session);
  FakeTabs.said = [];

  // A sign-out that could not be confirmed is not announced: the other tabs may still be signed in.
  fetch
    .mockRejectedValueOnce(new TypeError("Network unavailable"))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  await screen.findByRole("alert");
  expect(FakeTabs.said).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await screen.findByText("Sign in")).toBeTruthy();
  expect(FakeTabs.said).toEqual(["signed-out"]);
});

it("keeps the signed-in page, session and private queries after network failure, then clears them on retry success", async () => {
  const fetch = show();
  fetch
    .mockRejectedValueOnce(new TypeError("Network unavailable"))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  client.setQueryData(["private-detail", "one"], { secret: "synthetic-private-data" });
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Could not confirm sign out. You may still be signed in. Try Sign out again.",
  );
  expect(router.state.location.pathname).toBe(PATHS.home);
  expect(client.getQueryData(SESSION_QUERY_KEY)).toEqual(session);
  expect(client.getQueryData(["private-detail", "one"])).toEqual({ secret: "synthetic-private-data" });
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await screen.findByText("Sign in")).toBeTruthy();
  expect(router.state.location.pathname).toBe(PATHS.login);
  expect(client.getQueryData(SESSION_QUERY_KEY)).toBeNull();
  expect(
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey),
  ).toEqual([SESSION_QUERY_KEY]);
  expect(fetch.mock.calls.slice(0, 2).map(([url, init]) => [url, init.method, init.headers[CSRF_HEADER]])).toEqual([
    [API_ROUTES.logout, "POST", session.csrfToken],
    [API_ROUTES.logout, "POST", session.csrfToken],
  ]);
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await api("POST", "/synthetic-csrf-probe");
  expect(fetch.mock.calls[2]![1].headers[CSRF_HEADER]).toBeUndefined();
});

it("prevents duplicate sign-out requests while pending and keeps the signed-in state until confirmed", async () => {
  const fetch = show();
  let finish!: (response: Response) => void;
  fetch.mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const button = screen.getByRole("button", { name: "Sign out" }) as HTMLButtonElement;
  fireEvent.click(button);
  await waitFor(() => expect(button.disabled).toBe(true));
  fireEvent.click(button);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(router.state.location.pathname).toBe(PATHS.home);
  expect(client.getQueryData(SESSION_QUERY_KEY)).toEqual(session);
  await act(async () => finish(new Response(null, { status: 204 })));
  expect(await screen.findByText("Sign in")).toBeTruthy();
});

it.each([
  [403, "bad_csrf"],
  [500, "internal_error"],
  [401, "unexpected_refusal"],
])("does not treat HTTP %s (%s) as confirmation of logout", async (status, error) => {
  const fetch = show();
  fetch.mockResolvedValue(new Response(JSON.stringify({ error }), { status }));
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Could not confirm sign out. You may still be signed in. Try Sign out again.",
  );
  expect(router.state.location.pathname).toBe(PATHS.home);
  expect(client.getQueryData(SESSION_QUERY_KEY)).toEqual(session);
  expect((screen.getByRole("button", { name: "Sign out" }) as HTMLButtonElement).disabled).toBe(false);
});

it("clears private data when the API explicitly confirms the session is already absent", async () => {
  const fetch = show();
  fetch.mockResolvedValue(new Response(JSON.stringify({ error: "not_signed_in" }), { status: 401 }));
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await screen.findByText("Sign in")).toBeTruthy();
  expect(client.getQueryData(SESSION_QUERY_KEY)).toBeNull();
  expect(
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey),
  ).toEqual([SESSION_QUERY_KEY]);
});

it("cancels pending session/private reads so their late responses cannot repopulate a signed-out cache", async () => {
  const fetch = show();
  const closed = vi.spyOn(EventSource.prototype, "close");
  fetch.mockResolvedValue(new Response(null, { status: 204 }));
  const releases: (() => void)[] = [];
  const pending = [SESSION_QUERY_KEY, ["private-detail", "pending"]].map((queryKey) =>
    client
      .fetchQuery({
        queryKey,
        staleTime: 0,
        queryFn: () =>
          new Promise((resolve) => {
            releases.push(() => resolve(session));
          }),
      })
      .catch(() => undefined),
  );
  expect(releases).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(await screen.findByText("Sign in")).toBeTruthy();
  await act(async () => {
    releases.forEach((release) => release());
    await Promise.all(pending);
  });
  expect(client.getQueryData(SESSION_QUERY_KEY)).toBeNull();
  expect(
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey),
  ).toEqual([SESSION_QUERY_KEY]);
  expect(closed).toHaveBeenCalledTimes(1);
});
