import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  apiPath,
  type ContainerView,
  type HostView,
  type JobView,
  type SessionView,
} from "../../../src/shared/api.js";
import type { UpdatePhase } from "../../../src/shared/constants.js";
import { SESSION_QUERY_KEY, TEXT } from "../constants.js";
import { NewerVersions } from "./newer-versions.js";

const session: SessionView = {
  user: { id: "u1", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "csrf",
  secondFactorDone: true,
};
const IGNORED = apiPath(API_ROUTES.hostIgnoredVersions, { hostId: "h1" });

// A host that acts, whose runner changes tags.
const alder = (overrides: Partial<HostView> = {}): HostView =>
  ({
    id: "h1",
    label: "Alder",
    state: "online",
    dryRun: false,
    containerAccess: true,
    hostDeploy: true,
    tagChanges: true,
    ...overrides,
  }) as HostView;

const pinned = (name: string, image: string, newerTag: string, overrides: Partial<ContainerView> = {}) =>
  ({
    hostId: "h1",
    hostLabel: "Alder",
    name,
    image,
    composeProject: name,
    handsOff: null,
    update: { status: "current", checkedAt: 1, policy: "ask", remote: null, reason: null, newerTag, ignored: null },
    byItself: { restart: "restart", update: "ask", restartLock: null, updateLock: null },
    ...overrides,
  }) as ContainerView;

const APP = pinned("immich-server", "ghcr.io/immich-app/immich-server:v3.3.6", "v3.4.0");
const OTHER = pinned("paperless", "ghcr.io/paperless-ngx/paperless-ngx:2.14", "2.15");
const DATABASE = pinned("mealie-db", "postgres:16", "18", {
  byItself: { restart: "restart", update: "ask", restartLock: null, updateLock: "database" },
});
const LOOSE = pinned("tool", "example/tool:1.0", "1.1", { composeProject: null });

// The tag change Ollama asks of immich-server's runner, as the host's jobs list it, at the step its runner reports.
const tagChange = (id: string, status: JobView["status"], phase: UpdatePhase | null = null) =>
  ({
    id,
    action: "change_tag",
    status,
    hostId: "h1",
    containerName: "immich-server",
    progress: phase === null ? null : { phase, layers: [], downloaded: 0, total: null, bytesPerSecond: null, log: [] },
  }) as JobView;

// A version's move, looked up afresh each time as its line is drawn again: the step it says, and how far its bar is.
const moveOf = async (name: string) => {
  const label = { name: TEXT.containerImages.tagChangeOf(name) };
  await screen.findByRole("group", label);
  return {
    words: () => within(screen.getByRole("group", label)).getByRole("status").textContent,
    filled: () => screen.getByRole("group", label).querySelector(".bar-fill")?.getAttribute("width"),
  };
};

function serve(answers: { jobs: JobView[] } = { jobs: [] }) {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith(`${API_ROUTES.jobs}?`)) {
      return new Response(JSON.stringify(answers.jobs), { headers: { "content-type": "application/json" } });
    }
    const body = init?.method === "PUT" ? null : { updates: 0, packages: 0, incidents: 0, tags: 1 };
    return body === null
      ? new Response(null, { status: 204 })
      : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function show(containers: ContainerView[], host = alder()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(SESSION_QUERY_KEY, session);
  render(
    <QueryClientProvider client={queryClient}>
      <NewerVersions host={host} containers={containers} />
    </QueryClientProvider>,
  );
  return queryClient;
}

const sent = (fetch: ReturnType<typeof serve>, url: string, body: object) =>
  waitFor(() => expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ body: JSON.stringify(body) })));

describe("newer versions on a host's page", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("hands one to the Ollama agent, or the ticked ones together", async () => {
    const fetch = serve();
    show([APP, OTHER, LOOSE]);

    fireEvent.click(screen.getByRole("button", { name: "Hand the new version of immich-server to Ollama" }));
    const one = { hostId: "h1", container: "immich-server", tag: "v3.4.0" };
    await sent(fetch, API_ROUTES.agentDispatch, { updates: [], packages: [], incidents: [], tags: [one] });
    expect(await screen.findByText("Handed 1 to Ollama.")).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Tick the new version of immich-server" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Tick the new version of paperless" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Tick the new version of tool" }));
    const bar = screen.getByRole("group", { name: "Newer TAG versions" });
    // Only what the agent can move and does not have yet goes: immich-server is with it, tool has no Compose file.
    fireEvent.click(within(bar).getByRole("button", { name: "Hand 1 to Ollama" }));
    const other = { hostId: "h1", container: "paperless", tag: "2.15" };
    await sent(fetch, API_ROUTES.agentDispatch, { updates: [], packages: [], incidents: [], tags: [other] });
  });

  it("greys a version once handed, saying it is with Ollama, and leaves the others to hand", async () => {
    serve();
    show([APP, OTHER]);

    fireEvent.click(screen.getByRole("button", { name: "Hand the new version of immich-server to Ollama" }));

    const handed = await screen.findByRole("button", { name: "The new version of immich-server is with Ollama" });
    expect((handed as HTMLButtonElement).disabled).toBe(true);
    expect(handed.textContent).toBe(TEXT.containerImages.withOllama);
    const other = screen.getByRole("button", { name: "Hand the new version of paperless to Ollama" });
    expect((other as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a version as with Ollama while its tag change is on its way, as on opening the page again", async () => {
    serve({ jobs: [tagChange("j1", "delivered")] });
    show([APP]);

    const button = await screen.findByRole("button", { name: "The new version of immich-server is with Ollama" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("offers a version again once Ollama gives it back, whatever tag changes ended before it was handed", async () => {
    // An earlier try, given back before this hand-over: it says nothing of this one.
    const answers = { jobs: [tagChange("j1", "failed")] };
    serve(answers);
    const queryClient = show([APP]);
    await waitFor(() => expect(queryClient.getQueryData(["jobs", "h1"])).toEqual(answers.jobs));

    fireEvent.click(screen.getByRole("button", { name: "Hand the new version of immich-server to Ollama" }));
    const handed = { name: "The new version of immich-server is with Ollama" };
    expect(await screen.findByRole("button", handed)).toBeTruthy();
    answers.jobs = [tagChange("j1", "failed"), tagChange("j2", "pending")];
    await queryClient.invalidateQueries({ queryKey: ["jobs"] });
    expect(screen.getByRole("button", handed)).toBeTruthy();

    answers.jobs = [tagChange("j1", "failed"), tagChange("j2", "failed")];
    await queryClient.invalidateQueries({ queryKey: ["jobs"] });
    const again = await screen.findByRole("button", { name: "Hand the new version of immich-server to Ollama" });
    expect((again as HTMLButtonElement).disabled).toBe(false);
  });

  it.each([
    ["before its runner reports a step", null, TEXT.containerImages.aboutToStart, "10%"],
    ["stopping it", "stopping", TEXT.updateStream.phases.stopping, "30%"],
    ["keeping its data aside", "keeping_data", TEXT.updateStream.phases.keeping_data, "50%"],
    ["recreating it", "recreating", TEXT.updateStream.phases.recreating, "70%"],
    ["checking it holds", "checking", TEXT.updateStream.phases.checking, "90%"],
    ["putting the old one back", "undoing", TEXT.updateStream.phases.undoing, "100%"],
  ] as const)(
    "shows a move %s at its place on the bar, and no line for the others",
    async (_step, phase, words, filled) => {
      serve({ jobs: [tagChange("j1", "delivered", phase)] });
      show([APP, OTHER]);
      const move = await moveOf("immich-server");
      expect(move.words()).toBe(words);
      expect(move.filled()).toBe(filled);
      expect(screen.queryByRole("group", { name: TEXT.containerImages.tagChangeOf("paperless") })).toBeNull();
    },
  );

  it("says a version handed from here is about to start before its tag change is asked for", async () => {
    serve();
    show([APP]);
    fireEvent.click(screen.getByRole("button", { name: "Hand the new version of immich-server to Ollama" }));
    expect((await moveOf("immich-server")).words()).toBe(TEXT.containerImages.aboutToStart);
  });

  it("says a move that went well moved, still with Ollama until the next report", async () => {
    const answers = { jobs: [tagChange("j1", "delivered", "checking")] };
    serve(answers);
    const queryClient = show([APP]);
    const move = await moveOf("immich-server");
    answers.jobs = [tagChange("j1", "succeeded")];
    await queryClient.invalidateQueries({ queryKey: ["jobs"] });
    await waitFor(() => expect(move.words()).toBe(TEXT.updateStream.finished.change_tag));
    expect(move.filled()).toBe("100%");
    expect(screen.queryByRole("button", { name: "Hand the new version of immich-server to Ollama" })).toBeNull();
  });

  describe("a version whose last try did not move it", () => {
    const LAST_TRY = { name: TEXT.containerImages.lastTryOf("immich-server") };
    const ended = (ending: string | null, outcome: string | null, tag = "v3.4.0", id = "j1") =>
      ({ ...tagChange(id, "failed"), outcome, tagChange: { tag, ending } }) as JobView;
    const BLOCKED =
      "Its data cannot be copied aside first (it holds more than 100,000 files and folders in one mount: the copy's " +
      "limit on entries, in what it mounts at /srv), so nothing was stopped and nothing was changed.";

    it.each([
      ["blocked, with nothing changed", "blocked", BLOCKED, "Not moved to v3.4.0, nothing changed.", "text-warning"],
      [
        "recovered, with everything put back",
        "recovered",
        "immich-server did not come back well on the new version. The files, the data and the containers were put back on v3.3.6.",
        "Not moved to v3.4.0, put back as it was.",
        "text-warning",
      ],
      [
        "left needing a person",
        "needs_you",
        "It did not come back well on the new version, and putting it back failed too. Look at it now.",
        "Not moved to v3.4.0, and it needs you.",
        "text-danger",
      ],
      [
        "ended by a runner that does not say how",
        null,
        "The tag was not changed.",
        "Not moved to v3.4.0.",
        "text-warning",
      ],
    ] as const)(
      "says it was %s, with the version asked for and its host's reason",
      async (_kind, ending, outcome, label, tone) => {
        serve({ jobs: [ended(ending, outcome)] });
        show([APP, OTHER]);

        const line = await screen.findByRole("group", LAST_TRY);
        expect(line.textContent).toBe(`${label} ${outcome}`);
        expect(within(line).getByText(label).className).toBe(tone);
        // Offered again, and the others say nothing.
        const again = screen.getByRole("button", { name: "Hand the new version of immich-server to Ollama" });
        expect((again as HTMLButtonElement).disabled).toBe(false);
        expect(screen.queryByRole("group", { name: TEXT.containerImages.lastTryOf("paperless") })).toBeNull();
      },
    );

    it("shows it as it ends while the page watches, in place of the bar", async () => {
      const answers = { jobs: [tagChange("j1", "delivered", "checking")] };
      serve(answers);
      const queryClient = show([APP]);
      await moveOf("immich-server");
      answers.jobs = [ended("blocked", BLOCKED)];
      await queryClient.invalidateQueries({ queryKey: ["jobs"] });

      expect((await screen.findByRole("group", LAST_TRY)).textContent).toContain("the copy's limit on entries");
      expect(screen.queryByRole("group", { name: TEXT.containerImages.tagChangeOf("immich-server") })).toBeNull();
    });

    it("says nothing of a try at another version, of one a later try followed, or of one with no reason kept", async () => {
      const answers = { jobs: [ended("blocked", BLOCKED, "v3.3.9")] };
      serve(answers);
      const queryClient = show([APP]);
      await waitFor(() => expect(queryClient.getQueryData(["jobs", "h1"])).toEqual(answers.jobs));
      expect(screen.queryByRole("group", LAST_TRY)).toBeNull();

      // One that went well since, seen on opening the page again: the failure before it is no longer the last.
      const well = { ...tagChange("j3", "succeeded"), tagChange: { tag: "v3.4.0", ending: "moved" } };
      answers.jobs = [well as JobView, ended("blocked", BLOCKED)];
      await queryClient.invalidateQueries({ queryKey: ["jobs"] });
      await waitFor(() => expect(queryClient.getQueryData(["jobs", "h1"])).toEqual(answers.jobs));
      expect(screen.queryByRole("group", LAST_TRY)).toBeNull();

      // The newest comes first: a try on its way hides the failure before it.
      const later = { ...tagChange("j2", "delivered", "stopping"), tagChange: { tag: "v3.4.0", ending: null } };
      answers.jobs = [later as JobView, ended("blocked", BLOCKED)];
      await queryClient.invalidateQueries({ queryKey: ["jobs"] });
      await moveOf("immich-server");
      expect(screen.queryByRole("group", LAST_TRY)).toBeNull();

      answers.jobs = [ended("needs_you", null)];
      await queryClient.invalidateQueries({ queryKey: ["jobs"] });
      const line = await screen.findByRole("group", LAST_TRY);
      expect(line.textContent).toBe(`Not moved to v3.4.0, and it needs you. ${TEXT.updateStream.didNotFinish}`);
    });
  });

  it("never offers a database's new major version, nor one its files do not hold, and says why", () => {
    serve();
    show([DATABASE, LOOSE]);
    const offered = (name: string) =>
      (screen.getByRole("button", { name: `Hand the new version of ${name} to Ollama` }) as HTMLButtonElement).disabled;
    expect(offered("mealie-db")).toBe(true);
    expect(offered("tool")).toBe(true);
    expect(screen.getByText(/needs a dump and a restore/)).toBeTruthy();
    expect(screen.getByText(/not started from a Compose file/)).toBeTruthy();
  });

  it("offers nothing to hand over where the host's runner cannot change a tag", () => {
    serve();
    show([APP], alder({ tagChanges: false }));
    const button = screen.getByRole("button", { name: "Hand the new version of immich-server to Ollama" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("ignores one version or every one, and lists what is ignored with a way back", async () => {
    const fetch = serve();
    const ignoredEvery = pinned("cache", "redis:7", "8", {
      update: {
        status: "current",
        checkedAt: 1,
        policy: "ask",
        remote: null,
        reason: null,
        newerTag: "8",
        ignored: "*",
      },
    });
    show([DATABASE, ignoredEvery]);

    fireEvent.click(screen.getByRole("button", { name: "Ignore new versions of mealie-db" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Ignore every new version of mealie-db/ }));
    await sent(fetch, IGNORED, { changes: [{ container: "mealie-db", version: "*" }] });

    fireEvent.click(screen.getByRole("button", { name: "Ignore new versions of mealie-db" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Ignore 18/ }));
    await sent(fetch, IGNORED, { changes: [{ container: "mealie-db", version: "18" }] });

    expect(screen.getByText("Ignored (1)").closest("summary")).not.toBeNull();
    expect(screen.getByText("every new version")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop ignoring new versions of cache" }));
    await sent(fetch, IGNORED, { changes: [{ container: "cache", version: null }] });
  });

  it("offers the ticked ones the same two choices as one row's menu, every new version included", async () => {
    const fetch = serve();
    show([APP, DATABASE]);
    fireEvent.click(screen.getByRole("checkbox", { name: "Tick the new version of immich-server" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Tick the new version of mealie-db" }));
    fireEvent.click(screen.getByRole("button", { name: "Ignore 2" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Ignore every new version of the 2 ticked/ }));
    await sent(fetch, IGNORED, {
      changes: [
        { container: "immich-server", version: "*" },
        { container: "mealie-db", version: "*" },
      ],
    });
  });

  it("links each newer version to its release notes where its image names a known source, and others to nothing", () => {
    const sourced = pinned("immich-server", "ghcr.io/immich-app/immich-server:v3.3.6", "v3.4.0", {
      source: "https://github.com/immich-app/immich",
    });
    serve();
    show([sourced, LOOSE]);
    const link = screen.getByRole("link", { name: TEXT.updates.releaseNotesOf("immich-server", "v3.4.0") });
    expect(link.getAttribute("href")).toBe("https://github.com/immich-app/immich/releases?q=3.4.0");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    // The tool's image names no source: its row has no link.
    expect(screen.getAllByRole("link")).toEqual([link]);
  });
});
