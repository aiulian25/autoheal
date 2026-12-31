import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES, apiPath, type RunbookSuggestionView, type SessionView } from "../../../src/shared/api.js";
import { PATHS, REPLAY_REFRESH_MILLISECONDS, SESSION_QUERY_KEY, TEXT } from "../constants.js";
import { RunbookDetailPage, RunbooksPage } from "./runbooks-page.js";

const KEY = "a".repeat(64);
const DRAFT = apiPath(API_ROUTES.runbookSuggestionDraft, { key: KEY });
const text = TEXT.runbooks.suggested;

// paperless escalated three times, and each time restarting tika held.
const suggestion = (overrides: Partial<RunbookSuggestionView> = {}): RunbookSuggestionView => ({
  key: KEY,
  hostId: "h1",
  hostLabel: "HP",
  containerName: "paperless",
  trigger: "die",
  action: "restart_dependency",
  target: "tika",
  incidents: [
    { id: "i3", detectedAt: Date.UTC(2026, 9, 27) },
    { id: "i2", detectedAt: Date.UTC(2026, 9, 24) },
    { id: "i1", detectedAt: Date.UTC(2026, 9, 20) },
  ],
  title: "paperless: restart tika when it dies",
  runbookId: null,
  replay: null,
  ...overrides,
});

const session: SessionView = {
  user: { id: "u1", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "csrf",
  secondFactorDone: true,
};

// GET answers by path, other methods by "METHOD path".
function serve(answers: Record<string, unknown>) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.split("?")[0]!;
    const method = init?.method ?? "GET";
    const served: Record<string, unknown> = { [API_ROUTES.session]: session, ...answers };
    const answer = method === "GET" ? served[path] : served[`${method} ${path}`];
    return new Response(JSON.stringify(answer ?? []), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function show() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(SESSION_QUERY_KEY, session);
  const router = createMemoryRouter([{ path: PATHS.runbooks, element: <RunbooksPage /> }], {
    initialEntries: [PATHS.runbooks],
  });
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

describe("suggested runbooks", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("offers an admin a draft for a recurring escalation, then says how the draft did", async () => {
    const drafted = suggestion({ runbookId: "r1", replay: { id: "p1", status: "finished", matched: 3, incidents: 3 } });
    const answers: Record<string, unknown> = {
      [API_ROUTES.runbooks]: [],
      [API_ROUTES.runbookSuggestions]: [suggestion()],
      [`POST ${DRAFT}`]: drafted,
    };
    const fetch = serve(answers);
    show();
    const section = await screen.findByRole("region", { name: text.title });
    expect(within(section).getByText("paperless: restart tika when it dies")).toBeTruthy();
    // Each escalation behind it, linked.
    expect(within(section).getAllByRole("link")).toHaveLength(3);

    answers[API_ROUTES.runbookSuggestions] = [drafted];
    fireEvent.click(within(section).getByRole("button", { name: text.makeDraft }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(DRAFT, expect.objectContaining({ method: "POST" })));
    expect(await within(section).findByText(text.matched(3, 3))).toBeTruthy();
    expect(within(section).getByRole("link", { name: text.openDraft }).getAttribute("href")).toBe(
      apiPath(PATHS.runbook, { runbookId: "r1" }),
    );
    expect(within(section).getByRole("button", { name: text.tryAgain })).toBeTruthy();
  });

  it("says while the draft is being tried, then how it did", async () => {
    const trying = suggestion({ runbookId: "r1", replay: { id: "p1", status: "running", matched: 0, incidents: 3 } });
    const answers: Record<string, unknown> = { [API_ROUTES.runbooks]: [], [API_ROUTES.runbookSuggestions]: [trying] };
    serve(answers);
    show();
    expect(await screen.findByText(text.trying)).toBeTruthy();
    answers[API_ROUTES.runbookSuggestions] = [
      { ...trying, replay: { ...trying.replay!, status: "finished", matched: 1 } },
    ];
    expect(await screen.findByText(text.matched(1, 3), {}, { timeout: REPLAY_REFRESH_MILLISECONDS * 2 })).toBeTruthy();
  });
});

describe("a runbook's versions", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const version = (number: number, body: string, published: boolean) => ({
    id: `v${number}`,
    version: number,
    body,
    contentHash: String(number).repeat(64),
    createdBy: "admin",
    createdAt: Date.UTC(2026, 9, number),
    publishedAt: published ? Date.UTC(2026, 9, number) : null,
  });

  it("keeps a runbook's draft, and its save, to that runbook when the page moves to another", async () => {
    const runbookOf = (id: string, title: string, ...bodies: string[]) => ({
      id,
      scope: "global",
      pattern: null,
      title,
      archived: false,
      createdAt: Date.UTC(2026, 9, 1),
      publishedVersion: null,
      versions: bodies.map((body, index) => version(index + 1, body, false)),
    });
    const saving: { finish?: () => void } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = url.split("?")[0]!;
        const answers: Record<string, unknown> = {
          [API_ROUTES.session]: session,
          [apiPath(API_ROUTES.runbook, { runbookId: "r1" })]: runbookOf("r1", "Runbook A", "A as it was."),
          [apiPath(API_ROUTES.runbook, { runbookId: "r2" })]: runbookOf("r2", "Runbook B", "B as it is."),
        };
        if ((init?.method ?? "GET") === "POST") {
          await new Promise<void>((resolve) => {
            saving.finish = () => resolve();
          });
          answers[path] = runbookOf("r1", "Runbook A", "A as it was.", "A changed.");
        }
        return new Response(JSON.stringify(answers[path] ?? []), { headers: { "content-type": "application/json" } });
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(SESSION_QUERY_KEY, session);
    const router = createMemoryRouter([{ path: PATHS.runbook, element: <RunbookDetailPage /> }], {
      initialEntries: [apiPath(PATHS.runbook, { runbookId: "r1" })],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const editor = () => screen.getByRole("textbox", { name: TEXT.runbooks.body }) as HTMLTextAreaElement;

    const titled = (title: string) => screen.findByText(title, { selector: "[aria-current]" });
    expect(await titled("Runbook A")).toBeTruthy();
    fireEvent.change(editor(), { target: { value: "A changed." } });
    fireEvent.click(screen.getByRole("button", { name: TEXT.runbooks.newVersion }));
    await waitFor(() => expect(saving.finish).toBeDefined());
    await router.navigate(apiPath(PATHS.runbook, { runbookId: "r2" }));

    expect(await titled("Runbook B")).toBeTruthy();
    expect(editor().value).toBe("B as it is.");
    saving.finish!();
    await waitFor(() =>
      expect(queryClient.getQueryData<{ versions: unknown[] }>(["runbooks", "r1"])?.versions).toHaveLength(2),
    );
    expect(queryClient.getQueryData<{ title: string }>(["runbooks", "r2"])?.title).toBe("Runbook B");
    expect(screen.getByText("Runbook B", { selector: "[aria-current]" })).toBeTruthy();
  });

  it("keeps what was typed while a version was being saved, to save on its own, after that save or a failed one", async () => {
    const runbook = (...bodies: string[]) => ({
      id: "r1",
      scope: "global",
      pattern: null,
      title: "Runbook A",
      archived: false,
      createdAt: Date.UTC(2026, 9, 1),
      publishedVersion: null,
      versions: bodies.map((body, index) => version(index + 1, body, false)),
    });
    const RUNBOOK = apiPath(API_ROUTES.runbook, { runbookId: "r1" });
    const VERSIONS = apiPath(API_ROUTES.runbookVersions, { runbookId: "r1" });
    const saved: string[] = [];
    const answers: Record<string, () => Response | Promise<Response>> = {};
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === API_ROUTES.session) return json(session);
        if (url === RUNBOOK) return json(runbook("As it was."));
        if (url === VERSIONS && init?.method === "POST") {
          saved.push((JSON.parse(String(init.body)) as { body: string }).body);
          return answers.save!();
        }
        return json([]);
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(SESSION_QUERY_KEY, session);
    const router = createMemoryRouter([{ path: PATHS.runbook, element: <RunbookDetailPage /> }], {
      initialEntries: [apiPath(PATHS.runbook, { runbookId: "r1" })],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    const editor = async () =>
      (await screen.findByRole("textbox", { name: TEXT.runbooks.body })) as HTMLTextAreaElement;
    const saveButton = () => screen.getByRole("button", { name: TEXT.runbooks.newVersion });

    // A save that fails: what was typed meanwhile stays.
    let failSave!: () => void;
    answers.save = () => new Promise((resolve) => (failSave = () => resolve(json({ error: "internal" }, 500))));
    fireEvent.change(await editor(), { target: { value: "A." } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(failSave).toBeDefined());
    fireEvent.change(await editor(), { target: { value: "B, typed while A was saved." } });
    failSave();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect((await editor()).value).toBe("B, typed while A was saved.");

    // A save that goes through: what was typed meanwhile stays, and is saved on its own.
    let finishSave!: () => void;
    answers.save = () => new Promise((resolve) => (finishSave = () => resolve(json(runbook("As it was.", "C.")))));
    fireEvent.change(await editor(), { target: { value: "C." } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(saved).toHaveLength(2));
    fireEvent.change(await editor(), { target: { value: "D, typed while C was saved." } });
    finishSave();
    await waitFor(() => expect(screen.getByText("v2")).toBeTruthy());
    expect((await editor()).value).toBe("D, typed while C was saved.");
    answers.save = () => json(runbook("As it was.", "C.", "D, typed while C was saved."));
    fireEvent.click(saveButton());
    await waitFor(() => expect(saved).toEqual(["A.", "C.", "D, typed while C was saved."]));
  });

  it("says a published version stays as written, and starts a new draft from any version", async () => {
    serve({
      [apiPath(API_ROUTES.runbook, { runbookId: "r1" })]: {
        id: "r1",
        scope: "global",
        pattern: null,
        title: "Be careful with tika",
        archived: false,
        createdAt: Date.UTC(2026, 9, 1),
        publishedVersion: 1,
        versions: [version(1, "Restart tika first.", true), version(2, "Restart tika, then wait.", false)],
      },
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(SESSION_QUERY_KEY, session);
    const router = createMemoryRouter([{ path: PATHS.runbook, element: <RunbookDetailPage /> }], {
      initialEntries: [apiPath(PATHS.runbook, { runbookId: "r1" })],
    });
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText(TEXT.runbooks.keptAsWritten)).toBeTruthy();
    const editor = screen.getByRole("textbox", { name: TEXT.runbooks.body }) as HTMLTextAreaElement;
    expect(editor.value).toBe("Restart tika, then wait.");
    fireEvent.click(screen.getByRole("button", { name: TEXT.runbooks.startFrom(1) }));
    expect(editor.value).toBe("Restart tika first.");
  });
});
