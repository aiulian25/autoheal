import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  apiPath,
  type BackupView,
  type RestorePreviewView,
  type SessionView,
  STORED_SECRET_KIND,
  type UnreadableSecretsView,
} from "../../../src/shared/api.js";
import { ERROR_TEXT, SESSION_QUERY_KEY, TEXT, UNREADABLE_ANSWER_TEXT } from "../constants.js";
import { BackupsPage } from "./backups-page.js";
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const session: SessionView = {
  user: { id: "u1", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "test",
  secondFactorDone: true,
};
const backup: BackupView = {
  fileName: "test.sqlite.age",
  createdAt: 1,
  createdBy: "admin",
  origin: "manual",
  schemaVersion: 1,
  appVersion: "2",
  sha256: "a".repeat(64),
  sizeBytes: 100,
  integrityCheck: "ok",
  offboxCopied: false,
  available: true,
};
const previewOf = (owner: Pick<RestorePreviewView, "owner" | "ownerChanges">): RestorePreviewView => ({
  restoreId: "00000000-0000-4000-8000-000000000001",
  source: "stored",
  fileName: backup.fileName,
  schemaVersion: 1,
  expiresAt: Date.now() + 60000,
  dataAsOf: 1,
  counts: { hosts: 0, incidents: 0, runbooks: 0 },
  hostsRestored: [],
  ...owner,
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

// The backups page, its restore asked for: the preview comes back, and its confirmation answers as `confirmed` says.
async function previewing(preview: RestorePreviewView, confirmed: () => Promise<Response> = async () => json({})) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path === API_ROUTES.session) return json(session);
      if (path === API_ROUTES.backups) return json([backup]);
      if (path === apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName })) return json(preview);
      const confirming = path === apiPath(API_ROUTES.restoreConfirm, { restoreId: preview.restoreId });
      if (init?.method === "POST" && confirming) return confirmed();
      return json([]);
    }),
  );
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queries.setQueryData(SESSION_QUERY_KEY, session);
  const router = createMemoryRouter([{ path: "/", element: <BackupsPage /> }]);
  render(
    <QueryClientProvider client={queries}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: TEXT.backups.restore }));
  await screen.findByRole("button", { name: TEXT.backups.confirm });
}

it("shows restore maintenance and preserves retry feedback when draining fails", async () => {
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previewing(previewOf({ owner: "admin", ownerChanges: false }), async () => {
    await paused;
    return json({ error: "restore_drain_busy" }, 503);
  });
  // The one who signs in now still does after: nothing to say.
  expect(screen.queryByText(TEXT.backups.owner("admin"))).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: TEXT.backups.confirm }));
  expect(await screen.findByText(TEXT.backups.restoring)).toBeTruthy();
  expect((screen.getByRole("button", { name: TEXT.backups.confirm }) as HTMLButtonElement).disabled).toBe(true);
  release();
  expect(await screen.findByText(ERROR_TEXT.restore_drain_busy)).toBeTruthy();
  await waitFor(() =>
    expect((screen.getByRole("button", { name: TEXT.backups.confirm }) as HTMLButtonElement).disabled).toBe(false),
  );
});

it("says before a restore who alone would sign in after it, when that is someone else", async () => {
  await previewing(previewOf({ owner: "cedar", ownerChanges: true }));
  expect(screen.getByText(TEXT.backups.owner("cedar"))).toBeTruthy();
});

it("offers no download or restore of a backup whose file is gone, and says so", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === API_ROUTES.session) return json(session);
      if (path === API_ROUTES.backups) return json([{ ...backup, available: false }]);
      return json([]);
    }),
  );
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queries.setQueryData(SESSION_QUERY_KEY, session);
  render(
    <QueryClientProvider client={queries}>
      <RouterProvider router={createMemoryRouter([{ path: "/", element: <BackupsPage /> }])} />
    </QueryClientProvider>,
  );
  expect(await screen.findByText(TEXT.backups.fileMissing)).toBeTruthy();
  expect(screen.queryByRole("button", { name: TEXT.backups.restore })).toBeNull();
  expect(screen.queryByRole("link", { name: TEXT.backups.download })).toBeNull();
});

it("opens no preview from an answer it cannot read, and says so", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === API_ROUTES.session) return json(session);
      if (path === API_ROUTES.backups) return json([backup]);
      if (path === apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName }))
        return new Response("<html>proxy</html>", { status: 200, headers: { "content-type": "text/html" } });
      return json([]);
    }),
  );
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queries.setQueryData(SESSION_QUERY_KEY, session);
  render(
    <QueryClientProvider client={queries}>
      <RouterProvider router={createMemoryRouter([{ path: "/", element: <BackupsPage /> }])} />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: TEXT.backups.restore }));
  expect(await screen.findByText(UNREADABLE_ANSWER_TEXT.write)).toBeTruthy();
  expect(screen.queryByRole("button", { name: TEXT.backups.confirm })).toBeNull();
});

describe("one restore review at a time", () => {
  // The page, with how the dashboard answers each step: by path and method, a Response or one held until let go.
  const showWith = (answer: (path: string, method: string) => Promise<Response> | null) => {
    const fetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === API_ROUTES.session) return json(session);
      if (path === API_ROUTES.backups) return json([backup]);
      return answer(path, init?.method ?? "GET") ?? json([]);
    });
    vi.stubGlobal("fetch", fetch);
    const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queries.setQueryData(SESSION_QUERY_KEY, session);
    render(
      <QueryClientProvider client={queries}>
        <RouterProvider router={createMemoryRouter([{ path: "/", element: <BackupsPage /> }])} />
      </QueryClientProvider>,
    );
    return fetch;
  };
  const STORED = apiPath(API_ROUTES.backupRestore, { fileName: backup.fileName });
  const uploaded = {
    ...previewOf({ owner: "admin", ownerChanges: false }),
    restoreId: "00000000-0000-4000-8000-0000000000aa",
    source: "upload" as const,
    fileName: null,
  };

  it("hides an uploaded review once a stored one is asked for, asks nothing more meanwhile, and shows neither when that fails", async () => {
    let stored!: (response: Response) => void;
    const fetch = showWith((path) => {
      if (path === API_ROUTES.restoreUpload) return Promise.resolve(json(uploaded));
      if (path === STORED) return new Promise((resolve) => (stored = resolve));
      return null;
    });
    const input = (await screen.findByLabelText(TEXT.backups.uploadLabel)) as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(["x"], "old.sqlite.age")] } });
    fireEvent.click(screen.getByRole("button", { name: TEXT.backups.uploadButton }));
    await screen.findByRole("button", { name: TEXT.backups.confirm });

    fireEvent.click(screen.getByRole("button", { name: TEXT.backups.restore }));
    await waitFor(() => expect(stored).toBeDefined());
    expect(screen.queryByRole("button", { name: TEXT.backups.confirm })).toBeNull();
    const again = screen.getByRole<HTMLButtonElement>("button", { name: TEXT.backups.restore });
    expect(again.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: TEXT.backups.uploadButton }).disabled).toBe(true);

    stored(json({ error: "backup_unreadable" }, 422));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: TEXT.backups.confirm })).toBeNull();
    expect(fetch.mock.calls.filter(([path]) => path === STORED)).toHaveLength(1);
  });

  it("keeps a review whose cancel failed, saying why, and lets it go once a cancel goes through", async () => {
    let cancels = 0;
    const preview = previewOf({ owner: "admin", ownerChanges: false });
    showWith((path, method) => {
      if (path === STORED) return Promise.resolve(json(preview));
      if (method === "DELETE") {
        cancels += 1;
        return Promise.resolve(
          cancels === 1 ? json({ error: "restore_busy" }, 409) : new Response(null, { status: 204 }),
        );
      }
      return null;
    });
    fireEvent.click(await screen.findByRole("button", { name: TEXT.backups.restore }));
    fireEvent.click(await screen.findByRole("button", { name: TEXT.backups.cancel }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    // Still there once everything the failed cancel set off has run.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(screen.getAllByRole("alert").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: TEXT.backups.confirm })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: TEXT.backups.cancel }));
    await waitFor(() => expect(screen.queryByRole("button", { name: TEXT.backups.confirm })).toBeNull());
  });

  // FIX-165: a review nobody can confirm any more, or that the dashboard no longer has, can still be left.
  describe("leaving a review", () => {
    const methodsAsked = (fetch: ReturnType<typeof showWith>, method: string) =>
      fetch.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === method);
    // Another card on the page says its own piece about this stand-in server: only what leaving adds is counted.
    const alerts = () => screen.queryAllByRole("alert").length;
    const reviewAgain = async () => {
      fireEvent.click(await screen.findByRole("button", { name: TEXT.backups.restore }));
      return screen.findByRole("button", { name: TEXT.backups.confirm });
    };

    it("lets one whose time ran out go at once, though the dashboard says it has none, and a new one can be asked for", async () => {
      const preview = { ...previewOf({ owner: "admin", ownerChanges: false }), expiresAt: Date.now() - 1 };
      const fetch = showWith((path, method) => {
        if (path === STORED) return Promise.resolve(json(preview));
        return method === "DELETE" ? Promise.resolve(json({ error: "restore_not_found" }, 404)) : null;
      });
      await reviewAgain();
      await screen.findByText(TEXT.backups.reviewExpired);
      const before = alerts();

      fireEvent.click(screen.getByRole("button", { name: TEXT.backups.cancel }));

      await waitFor(() => expect(screen.queryByRole("button", { name: TEXT.backups.confirm })).toBeNull());
      expect(alerts()).toBe(before);
      // Asked for again without reloading the page, and nothing was ever restored.
      expect(await reviewAgain()).toBeTruthy();
      expect(methodsAsked(fetch, "POST").filter(([path]) => String(path).endsWith("/confirm"))).toEqual([]);
    });

    it("lets one still in its time go when the dashboard says it no longer has it", async () => {
      const preview = previewOf({ owner: "admin", ownerChanges: false });
      showWith((path, method) => {
        if (path === STORED) return Promise.resolve(json(preview));
        return method === "DELETE" ? Promise.resolve(json({ error: "restore_not_found" }, 404)) : null;
      });
      await reviewAgain();
      const before = alerts();

      fireEvent.click(screen.getByRole("button", { name: TEXT.backups.cancel }));

      await waitFor(() => expect(screen.queryByRole("button", { name: TEXT.backups.confirm })).toBeNull());
      expect(alerts()).toBe(before);
    });

    it("keeps one still in its time when the dashboard is busy, to try again", async () => {
      const preview = previewOf({ owner: "admin", ownerChanges: false });
      showWith((path, method) => {
        if (path === STORED) return Promise.resolve(json(preview));
        return method === "DELETE" ? Promise.resolve(json({ error: "restore_busy" }, 409)) : null;
      });
      await reviewAgain();

      const before = alerts();
      fireEvent.click(screen.getByRole("button", { name: TEXT.backups.cancel }));

      await waitFor(() => expect(alerts()).toBe(before + 1));
      expect(screen.getByRole("button", { name: TEXT.backups.confirm })).toBeTruthy();
    });
  });

  it("takes no confirmation of a review whose time has run out", async () => {
    const preview = { ...previewOf({ owner: "admin", ownerChanges: false }), expiresAt: Date.now() - 1 };
    showWith((path) => (path === STORED ? Promise.resolve(json(preview)) : null));
    fireEvent.click(await screen.findByRole("button", { name: TEXT.backups.restore }));

    expect(await screen.findByText(TEXT.backups.reviewExpired)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: TEXT.backups.confirm }).disabled).toBe(true);
  });
});

// FIX-247: what the passphrase no longer opens is said where backups are kept, kind by kind, and only while it is so.
it("says, kind by kind, what the backup passphrase no longer opens, and nothing when all opens", async () => {
  let unreadable: UnreadableSecretsView = [
    { kind: STORED_SECRET_KIND.registry, count: 2 },
    { kind: STORED_SECRET_KIND.applicationBackupKey, count: 1 },
  ];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === API_ROUTES.session) return json(session);
      if (path === API_ROUTES.backups) return json([backup]);
      if (path === API_ROUTES.unreadableSecrets) return json(unreadable);
      return json([]);
    }),
  );
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queries.setQueryData(SESSION_QUERY_KEY, session);
  const router = createMemoryRouter([{ path: "/", element: <BackupsPage /> }]);
  render(
    <QueryClientProvider client={queries}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );

  const notice = (await screen.findByText(TEXT.backups.unreadableTitle)).closest(".notice")!;
  expect(notice.textContent).toContain(TEXT.backups.unreadableKind(STORED_SECRET_KIND.registry, 2));
  expect(notice.textContent).toContain(TEXT.backups.unreadableKind(STORED_SECRET_KIND.applicationBackupKey, 1));

  unreadable = [];
  await queries.invalidateQueries();
  await waitFor(() => expect(screen.queryByText(TEXT.backups.unreadableTitle)).toBeNull());
});

// FIX-260: before a person's own backup pushes out their oldest, the page names it; nightly ones never count to it.
it("names the person's oldest backup that making one now removes, only once they have as many as are kept", async () => {
  const own = (index: number): BackupView => ({
    ...backup,
    fileName: `autoheal-202612${String(index + 10).padStart(2, "0")}-120000-0000000${index % 10}.sqlite.age`,
    createdAt: 1_000 + index,
  });
  let listed: BackupView[] = [
    ...Array.from({ length: 14 }, (_, index) => ({
      ...own(index),
      fileName: own(index).fileName.replace("-120000-", "-030000-"),
      origin: "scheduled" as const,
    })),
    ...Array.from({ length: 13 }, (_, index) => own(index)),
  ].reverse();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path === API_ROUTES.session) return json(session);
      if (path === API_ROUTES.backups) return json(listed);
      return json([]);
    }),
  );
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queries.setQueryData(SESSION_QUERY_KEY, session);
  const router = createMemoryRouter([{ path: "/", element: <BackupsPage /> }]);
  render(
    <QueryClientProvider client={queries}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByText(own(0).fileName, { exact: false });
  expect(screen.queryByText(/Making one now removes/)).toBeNull();

  listed = [own(13), ...listed];
  await queries.invalidateQueries();
  expect(await screen.findByText(TEXT.backups.replaces(own(0).fileName))).toBeTruthy();
});
