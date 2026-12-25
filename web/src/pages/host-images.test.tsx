import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  apiPath,
  type HostImagesView,
  type HostView,
  type JobView,
  type OldImageView,
  type SessionView,
} from "../../../src/shared/api.js";
import type { RegistryCredentialView } from "../../../src/shared/registry-credentials.js";
import { SESSION_QUERY_KEY, TEXT } from "../constants.js";
import { HostImages } from "./host-images.js";

const session: SessionView = {
  user: { id: "u1", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "csrf",
  secondFactorDone: true,
};
const IMAGES = apiPath(API_ROUTES.hostImages, { hostId: "h1" });
const HOST_ACTIONS = apiPath(API_ROUTES.hostActions, { hostId: "h1" });
const digest = (character: string) => `sha256:${character.repeat(64)}`;

const alder = (dryRun: boolean | null): HostView => ({
  id: "h1",
  label: "Alder",
  state: "online",
  tokenHint: "abcd",
  enrolledAt: Date.now(),
  lastHeartbeatAt: Date.now(),
  runnerVersion: "2.0.0",
  dryRun,
  eventStreamConnected: true,
  protectedContainers: [],
  restartBudget: {},
  containerAccess: null,
  health: null,
  metrics: null,
  containerCount: 13,
  runningCount: 13,
  problemCount: 0,
});

const image = (overrides: Partial<OldImageView>): OldImageView => ({
  id: digest("b"),
  tags: [],
  repository: null,
  sizeBytes: 100_000_000,
  createdAt: Date.now() - 30 * 86_400_000,
  keptByUpdate: false,
  unusedSince: Date.now() - 86_400_000,
  ...overrides,
});

// What an update left behind, one a newer pull took the name from, and one built on the host.
const KEPT = image({
  id: digest("a"),
  tags: ["ghcr.io/lmmendes/attic:2.7.0-autoheal-previous"],
  repository: "ghcr.io/lmmendes/attic",
  sizeBytes: 480_000_000,
  keptByUpdate: true,
});
const NAMELESS = image({ id: digest("b"), repository: "ghcr.io/immich-app/immich-server", sizeBytes: 1_200_000_000 });
const BUILT_HERE = image({ id: digest("c"), sizeBytes: 20_000_000 });

function serve(view: HostImagesView, credentials: RegistryCredentialView[] = [], control: unknown = []) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const reading = (init?.method ?? "GET") === "GET";
    const answers: Record<string, unknown> = {
      [apiPath(API_ROUTES.hostControl, { hostId: "h1" })]: control,
      [IMAGES]: view,
      [API_ROUTES.registryCredentials]: credentials,
    };
    const answer = reading ? (answers[url] ?? []) : { id: "j1", status: "pending" };
    return new Response(JSON.stringify(answer), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function show(element: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(SESSION_QUERY_KEY, session);
  render(<QueryClientProvider client={queryClient}>{element}</QueryClientProvider>);
}

// The question asked where the button is, and the answer given to it there.
function answer(question: string, said: string) {
  const asked = screen.getByRole("group", { name: question });
  fireEvent.click(within(asked).getByRole("button", { name: said }));
}

const removal = (fetch: ReturnType<typeof serve>, images: string[]) =>
  waitFor(() =>
    expect(fetch).toHaveBeenCalledWith(
      HOST_ACTIONS,
      expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "remove_images", images }) }),
    ),
  );

describe("a host's old images", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("says what each one is, and removes one from its row once asked", async () => {
    const fetch = serve({ images: [KEPT, NAMELESS, BUILT_HERE], lastRemoval: null });
    show(<HostImages host={alder(false)} />);

    expect(await screen.findByText("3 images, 1.7 GB")).toBeTruthy();
    expect(screen.getByText("ghcr.io/immich-app/immich-server, without a tag")).toBeTruthy();
    expect(screen.getAllByText("cccccccccccc")).toHaveLength(2);
    expect(screen.getByText(/kept for going back to it by hand/)).toBeTruthy();
    // So nobody removes by hand what goes without them.
    expect(screen.getByText(/With Clean up old images on, .* removed automatically after 3 days\.$/)).toBeTruthy();
    // When it was left unused, not when its publisher built it.
    expect(screen.getByRole("columnheader", { name: "Unused since" })).toBeTruthy();
    expect(screen.queryByRole("columnheader", { name: "Built" })).toBeNull();
    expect(screen.getAllByText("yesterday").length).toBeGreaterThan(0);
    expect(screen.queryByText("last month")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove ghcr.io/lmmendes/attic:2.7.0-autoheal-previous" }));

    // What goes and where, and beside the answers that an update kept it as the way back.
    const question = screen.getByRole("group", { name: `Remove image ${KEPT.tags[0]}?` });
    expect(within(question).getByText("goes: the image, 480 MB")).toBeTruthy();
    expect(within(question).getByText("on Alder")).toBeTruthy();
    expect(within(question).getByRole("note").textContent).toBe(TEXT.hostImages.ask.keptOne);
    expect(document.activeElement).toBe(within(question).getByRole("button", { name: "Cancel" }));
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
    fireEvent.click(within(question).getByRole("button", { name: "Remove image" }));
    await removal(fetch, [KEPT.id]);
  });

  it("says under each why it is still here and when it may first go, by the host's clean-up settings", async () => {
    const control = { imageCleanup: "weekly", nextCleanupAt: null, timeZone: "UTC" };
    serve({ images: [KEPT, BUILT_HERE], lastRemoval: null }, [], control);
    show(<HostImages host={alder(false)} />);

    const kept = (await screen.findByText(KEPT.tags[0]!)).closest("tr")!;
    expect(within(kept).getByText(/^(Kept for going back until|Its days for going back are over)/)).toBeTruthy();
    const ordinary = screen.getByRole("checkbox", { name: "Select cccccccccccc" }).closest("tr")!;
    expect(within(ordinary).getByText("Goes with the next scheduled clean-up, if still unused.")).toBeTruthy();
  });

  it("removes the selected ones, or all of them, only once asked", async () => {
    const fetch = serve({ images: [KEPT, NAMELESS, BUILT_HERE], lastRemoval: null });
    show(<HostImages host={alder(false)} />);

    fireEvent.click(
      await screen.findByRole("checkbox", { name: "Select ghcr.io/immich-app/immich-server, without a tag" }),
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "Select cccccccccccc" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove selected (2)" }));
    // None of the two was kept by an update: nothing to warn of.
    const two = screen.getByRole("group", { name: "Remove 2 images?" });
    expect(within(two).getByText("goes: 2 images, 1.2 GB in all")).toBeTruthy();
    expect(within(two).queryByRole("note")).toBeNull();
    answer("Remove 2 images?", "Remove 2 images");
    await removal(fetch, [NAMELESS.id, BUILT_HERE.id]);

    fireEvent.click(screen.getByRole("button", { name: "Remove all" }));
    const all = screen.getByRole("group", { name: "Remove 3 images?" });
    expect(within(all).getByText("goes: 3 images, 1.7 GB in all")).toBeTruthy();
    expect(within(all).getByRole("note").textContent).toBe("1 of them is kept from an update, for going back by hand.");
    fireEvent.keyDown(all, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Remove 3 images?" })).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select every image" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove selected (3)" }));
    answer("Remove 3 images?", "Remove 3 images");
    await removal(fetch, [KEPT.id, NAMELESS.id, BUILT_HERE.id]);
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
  });

  it("asks right under what was pressed: the buttons above the list, or the row of the one image", async () => {
    serve({ images: [KEPT, NAMELESS, BUILT_HERE], lastRemoval: null });
    show(<HostImages host={alder(false)} />);

    fireEvent.click(await screen.findByRole("button", { name: "Remove all" }));
    const all = screen.getByRole("group", { name: "Remove 3 images?" });
    expect(screen.getByRole("group", { name: TEXT.hostImages.actions }).nextElementSibling).toBe(all);
    expect(document.querySelector("tr.asked-first")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Remove cccccccccccc" }));
    const one = screen.getByRole("group", { name: "Remove image cccccccccccc?" });
    const row = screen.getByRole("button", { name: "Remove cccccccccccc" }).closest("tr");
    expect(row?.nextElementSibling?.contains(one)).toBe(true);
    expect(row?.className).toContain("asked-first");
    // One question at a time: the one above has gone.
    expect(screen.queryByRole("group", { name: /Remove 3 images/ })).toBeNull();
  });

  it("removes nothing on a host that only watches", async () => {
    serve({ images: [KEPT], lastRemoval: null });
    show(<HostImages host={alder(true)} />);
    expect(await screen.findByText("Nothing is removed while this host only watches.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Remove all" })).toBeNull();
  });

  it("says when there are none, when the runner does not list them, and how the last removal went", async () => {
    const pending = { action: "remove_images", status: "pending", requestedBy: "admin", createdAt: Date.now() };
    serve({ images: [], lastRemoval: { ...pending, completedAt: null, outcome: null, output: null } as JobView });
    show(<HostImages host={alder(false)} />);
    expect(await screen.findByText("None: every image on this host is used by a container.")).toBeTruthy();
    expect(screen.getByText("On its way to the host's runner…")).toBeTruthy();
    cleanup();

    serve({ images: null, lastRemoval: null });
    show(<HostImages host={alder(false)} />);
    expect(await screen.findByText(/Its runner has not listed them yet/)).toBeTruthy();
  });
});

it("says which private registries this host reads with a stored credential", async () => {
  serve({ images: [KEPT], lastRemoval: null }, [
    {
      id: "c1",
      registry: "ghcr.io",
      repository: "owner/app",
      username: "owner",
      hostIds: [],
      createdBy: "admin",
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: "c2",
      registry: "registry.example.com",
      repository: null,
      username: "other",
      hostIds: ["h2"],
      createdBy: "admin",
      createdAt: 1,
      updatedAt: 1,
    },
  ]);
  show(<HostImages host={alder(false)} />);

  expect(await screen.findByText("ghcr.io/owner/app")).toBeTruthy();
  expect(screen.queryByText(/registry.example.com/)).toBeNull();
});
