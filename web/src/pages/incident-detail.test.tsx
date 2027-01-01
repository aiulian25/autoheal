import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  apiPath,
  type IncidentDetailView,
  type ReplayRunView,
  type RunbookView,
  type SessionView,
} from "../../../src/shared/api.js";
import { MILLISECONDS_PER_DAY } from "../../../src/shared/constants.js";
import { DELIVERY_RETENTION_MILLISECONDS } from "../../../src/shared/notification-deliveries.js";
import { PATHS, SESSION_QUERY_KEY, TEXT } from "../constants.js";
import { IncidentDetailPage } from "./incident-page.js";

const HOSTILE = '<script>alert("pwned")</script><img src=x onerror=alert(1)>';

const incident: IncidentDetailView = {
  id: "6f1c9a1e-0000-4000-8000-000000000000",
  hostId: "h1",
  hostLabel: "HP",
  containerName: "paperless",
  image: "paperless:2",
  trigger: "die",
  status: "awaiting_approval",
  decidedBy: "model",
  action: "escalate",
  target: "paperless",
  verdict: "needs you",
  detectedAt: Date.now(),
  updatedAt: Date.now(),
  diagnosis: `The model says: ${HOSTILE}`,
  outcome: "Needs you, nothing was changed.",
  promptHash: "a".repeat(64),
  modelName: "qwen3:4b-instruct",
  modelDigest: null,
  reasoning: null,
  report: {
    stateSummary: "status=exited",
    healthOutputs: [],
    knownContainers: ["paperless", "tika", "npm"],
    protectedContainers: ["npm"],
    logs: `GET /search?q=${HOSTILE}`,
    logsProblem: null,
    composeProject: null,
    neighbours: [],
  },
  trace: [{ id: 1, kind: "reported", payload: { host: "HP" }, createdAt: Date.now() }],
  approvals: [],
  earlier: [],
  evidence: [],
  usage: [],
};

const session: SessionView = {
  user: { id: "u1", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "csrf",
  secondFactorDone: true,
};

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

const version = (id: string, number: number, publishedAt: number | null) => ({
  id,
  version: number,
  body: "DRAFT RULE",
  contentHash: "c".repeat(64),
  createdBy: "admin",
  createdAt: 1,
  publishedAt,
});

// One runbook a person is still editing, one that is all published.
const runbooks: RunbookView[] = [
  {
    id: "r1",
    scope: "global",
    pattern: null,
    title: "Restart a crashed web app once",
    archived: false,
    createdAt: 1,
    publishedVersion: 2,
    versions: [version("v2", 2, 1), version("v3", 3, null)],
  },
  {
    id: "r2",
    scope: "global",
    pattern: null,
    title: "Never restart a database",
    archived: false,
    createdAt: 1,
    publishedVersion: 1,
    versions: [version("v1", 1, 1)],
  },
];

const started = { id: "replay-1" } as ReplayRunView;

// The incident by its path, the session, and no hosts or containers: what the page needs, nothing more.
function renderIncident(shown: IncidentDetailView = incident, more: Record<string, unknown> = {}) {
  const answers: Record<string, unknown> = {
    [API_ROUTES.session]: session,
    [apiPath(API_ROUTES.incident, { incidentId: incident.id })]: shown,
    [API_ROUTES.runbooks]: runbooks,
    [API_ROUTES.notificationDeliveries]: { events: [], pendingCount: 0, overflowCount: 0, lastOverflowAt: null },
    ...more,
  };
  // An answer may be a Response of its own, for one the dashboard gives badly.
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST" && url === API_ROUTES.replays) return json(started);
    const answer = answers[url.split("?")[0]!];
    if (typeof answer === "function") return (answer as () => Response)();
    return json(answer ?? []);
  });
  vi.stubGlobal("fetch", fetch);
  const queryClient = new QueryClient();
  queryClient.setQueryData(SESSION_QUERY_KEY, session);
  const router = createMemoryRouter(
    [
      { path: PATHS.incident, element: <IncidentDetailPage /> },
      { path: PATHS.replay, element: <p>the replay</p> },
    ],
    { initialEntries: [`/incidents/${incident.id}`] },
  );
  const rendered = render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { ...rendered, fetch, router };
}

describe("incident detail", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows log lines and the diagnosis as text, never as markup", async () => {
    const { container } = renderIncident();
    expect(await screen.findByText(`GET /search?q=${HOSTILE}`)).toBeTruthy();
    expect(screen.getByText(`The model says: ${HOSTILE}`)).toBeTruthy();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img[src=x]")).toBeNull();
  });

  it("says that Docker could not give the log lines, and why, with no empty box in their place", async () => {
    const logsProblem = "Docker answered HTTP 501: configured logging driver does not support reading";
    const { container } = renderIncident({ ...incident, report: { ...incident.report!, logs: "", logsProblem } });
    expect(await screen.findByText(new RegExp(`without its log lines.*${logsProblem}`))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Read the whole report" }));
    expect(screen.getByRole("heading", { name: "State" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Every log line it sent" })).toBeNull();
    expect([...container.querySelectorAll("pre")].filter((box) => box.textContent === "")).toEqual([]);
  });

  it("shows how the model reasoned when asked, as text, and offers nothing where it did not think", async () => {
    const reasoning = `The logs show ${HOSTILE}`;
    const { container } = renderIncident({ ...incident, reasoning });
    const toggle = await screen.findByRole("button", { name: "See how the model reasoned" });
    expect(screen.queryByText(reasoning)).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toBe("Hide how the model reasoned");
    expect(screen.getByText(reasoning)).toBeTruthy();
    expect(screen.getByText(/may quote the container's log lines, which are untrusted/)).toBeTruthy();
    expect(container.querySelector("script")).toBeNull();
    cleanup();

    renderIncident();
    expect(await screen.findByRole("button", { name: "See the prompt and answer" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "See how the model reasoned" })).toBeNull();
  });

  it("lists the container's earlier incidents, leads to all of them, and shows what else the model was told", async () => {
    const earlier = { ...incident, id: "e1", verdict: "restarted", detectedAt: Date.now() - 86_400_000 };
    const evidence =
      "Earlier incidents of this container on this host, newest first:\n- 2026-10-20 11:59 UTC, die: restart";
    renderIncident({ ...incident, earlier: [earlier], evidence: [evidence] });
    const card = (await screen.findByRole("heading", { name: "Earlier incidents of this container" })).closest(
      "section",
    )!;
    expect(within(card).getByRole("link", { name: "restarted" }).getAttribute("href")).toBe("/incidents/e1");
    expect(within(card).getByRole("link", { name: "All incidents of paperless" }).getAttribute("href")).toBe(
      "/incidents?hostId=h1&containerName=paperless",
    );

    fireEvent.click(screen.getByRole("button", { name: "See the prompt and answer" }));
    const told = screen.getByRole("heading", { name: "Also given to the model" }).nextElementSibling;
    expect(told?.textContent).toBe(evidence);
    cleanup();

    renderIncident();
    await screen.findByRole("button", { name: "See the prompt and answer" });
    expect(screen.queryByRole("heading", { name: "Earlier incidents of this container" })).toBeNull();
  });

  it("charts the container's last half hour when it was measured, and leaves it out otherwise", async () => {
    const reading = (at: number, memoryPercent: number) => ({
      at,
      cpuPercent: 4,
      cpuLimitCores: null,
      throttledPercent: null,
      memoryBytes: 1_000_000,
      memoryPercent,
      memoryLimitBytes: 2_000_000,
      cacheBytes: 0,
      readBytesPerSecond: 0,
      writeBytesPerSecond: 0,
      receiveBytesPerSecond: null,
      transmitBytesPerSecond: null,
      droppedPackets: null,
      processes: null,
    });
    renderIncident({ ...incident, usage: [reading(1, 50), reading(2, 99)] });
    const usage = (await screen.findByRole("heading", { name: "Its last half hour before Autoheal looked" })).closest(
      "section",
    )!;
    expect(within(usage).getByText("Memory")).toBeTruthy();
    cleanup();

    renderIncident({ ...incident, usage: [reading(1, 50)] });
    await screen.findByRole("button", { name: "See the prompt and answer" });
    expect(screen.queryByRole("heading", { name: "Its last half hour before Autoheal looked" })).toBeNull();
  });

  it("shows the rest of its compose project in the whole report, and the last lines of one that was down", async () => {
    const neighbours = [
      { name: "paperless-db", status: "Exited (0) 12 minutes ago", logs: "database system is shut down" },
      { name: "paperless-redis", status: "Up 3 hours", logs: null },
    ];
    renderIncident({ ...incident, report: { ...incident.report!, composeProject: "paperless", neighbours } });
    fireEvent.click(await screen.findByRole("button", { name: "Read the whole report" }));
    expect(
      screen.getByRole("heading", { name: "The rest of its compose project, paperless, as Docker showed it" }),
    ).toBeTruthy();
    expect(screen.getByText("paperless-db").closest("li")?.textContent).toContain("Exited (0) 12 minutes ago");
    expect(screen.getByText("database system is shut down")).toBeTruthy();
    expect(screen.getByText("paperless-redis").closest("li")?.querySelector("pre")).toBeNull();
  });

  it("offers the decision, and never a protected container", async () => {
    renderIncident();
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("paperless on HP");
    expect(await screen.findByRole("button", { name: "Approve restart" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Restart a dependency instead" }));
    const options = (await screen.findAllByRole("option")).map((option) => option.textContent);
    expect(options).toEqual(["tika"]);
  });

  describe("the guard checks", () => {
    const checks = TEXT.incidentPage.checks;
    const hp = (restartBudget: Record<string, number>) => [{ id: "h1", label: "HP", restartBudget }];
    const guardList = async () => {
      const label = await screen.findByText(TEXT.incidentPage.guardChecks);
      return label.closest<HTMLElement>(".guard")!;
    };

    it("says a dependency it would restart is protected, with that one's budget, and claims no passed guard", async () => {
      renderIncident(
        {
          ...incident,
          action: "restart_dependency",
          target: "npm",
          outcome: "Refused to restart npm: it is protected on this host.",
        },
        { [API_ROUTES.hosts]: hp({ npm: 3, paperless: 0 }) },
      );
      const guard = await guardList();
      expect(within(guard).getByText(checks.protected).closest("li")!.className).toContain("text-warning");
      expect(await within(guard).findByText(checks.restartsUsedBy("npm", 3))).toBeTruthy();
      expect(screen.queryByText(TEXT.incidentPage.guardPassed)).toBeNull();
    });

    it("says when the container's own restarts are used up, and what is not known without its report or host", async () => {
      renderIncident(
        { ...incident, action: "restart", target: "paperless" },
        { [API_ROUTES.hosts]: hp({ paperless: 3 }) },
      );
      const guard = await guardList();
      expect((await within(guard).findByText(checks.restartsUsed(3))).closest("li")!.className).toContain(
        "text-warning",
      );
      cleanup();

      renderIncident({ ...incident, action: "restart", target: "paperless", report: null });
      const unknown = await guardList();
      expect(within(unknown).getByText(checks.protectionUnknown)).toBeTruthy();
      expect(within(unknown).getByText(checks.restartsUnknown)).toBeTruthy();
    });

    it("says the guard let a restart through once it ran", async () => {
      renderIncident(
        {
          ...incident,
          status: "resolved",
          action: "restart",
          target: "paperless",
          verdict: "restarted",
          outcome: "Restarted paperless.",
        },
        { [API_ROUTES.hosts]: hp({ paperless: 1 }) },
      );
      expect(await screen.findByText(TEXT.incidentPage.guardPassed)).toBeTruthy();
    });
  });

  describe("while it waits for a person, what became of its alerts", () => {
    const alerts = TEXT.incidentPage.alerts;
    const names = TEXT.services.names;
    const delivery = (channel: "gotify" | "ntfy", status: string, id: string) => ({
      id,
      channel,
      stage: 0,
      status,
      attempts: 1,
      nextAttemptAt: null,
      lastAttemptAt: Date.now(),
      acceptedAt: status === "accepted" ? Date.now() : null,
      failureCode: status === "failed" ? "provider_rejected" : null,
    });
    const inbox = (...deliveries: ReturnType<typeof delivery>[]) => ({
      events: [
        {
          id: "e1",
          kind: "incident",
          hostId: "h1",
          resourceKind: "incident",
          resourceId: incident.id,
          priority: "high",
          createdAt: Date.now(),
          acknowledgedAt: null,
          acknowledgedBy: null,
          escalationAt: null,
          deliveries,
        },
      ],
      pendingCount: 0,
      overflowCount: 0,
      lastOverflowAt: null,
    });
    const deliveries = API_ROUTES.notificationDeliveries;

    it("says each outcome by its channels, and never that a phone showed it", async () => {
      renderIncident(incident, {
        [deliveries]: inbox(delivery("gotify", "accepted", "d1"), delivery("ntfy", "queued", "d2")),
      });
      expect(await screen.findByText(alerts.accepted(names.gotify))).toBeTruthy();
      expect(screen.getByText(alerts.waiting(names.ntfy))).toBeTruthy();
      cleanup();

      renderIncident(incident, {
        [deliveries]: inbox(delivery("gotify", "failed", "d1"), delivery("ntfy", "cancelled", "d2")),
      });
      expect(await screen.findByText(alerts.failed(names.gotify))).toBeTruthy();
      expect(screen.getByText(alerts.cancelled(names.ntfy))).toBeTruthy();
    });

    // FIX-185: an empty list is no record, which is not the same as no alert.
    it("says no record is kept, never that none went out, and that it cannot say when its records cannot be read", async () => {
      const nothingKept = { events: [], pendingCount: 0, overflowCount: 0, lastOverflowAt: null };
      renderIncident(incident, { [deliveries]: nothingKept });
      expect(await screen.findByText(alerts.noRecord)).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/no alert went out/i);
      cleanup();

      // One that has waited past the time records are kept: its alert was sent, and its record cleared since.
      const waitedDays = 31;
      const old = { ...incident, detectedAt: Date.now() - waitedDays * MILLISECONDS_PER_DAY };
      renderIncident(old, { [deliveries]: nothingKept });
      expect(
        await screen.findByText(alerts.recordsGone(DELIVERY_RETENTION_MILLISECONDS / MILLISECONDS_PER_DAY)),
      ).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/no alert went out|may not have gone out/i);
      cleanup();

      // With its record still kept, an old one says what the record says.
      renderIncident(old, { [deliveries]: inbox(delivery("gotify", "accepted", "d1")) });
      expect(await screen.findByText(alerts.accepted(names.gotify))).toBeTruthy();
      cleanup();

      renderIncident(incident, { [deliveries]: () => new Response("<html>bad gateway</html>", { status: 502 }) });
      expect(await screen.findByText(alerts.unknown)).toBeTruthy();
    });
  });

  it("says what became of a person's restart that did not hold, while it waits for them again", async () => {
    const outcome = "Restarted paperless, but it stopped again (exit 1); escalating.";
    renderIncident({
      ...incident,
      outcome,
      approvals: [{ id: "a1", choice: "restart", target: null, note: null, decidedBy: "admin", decidedAt: Date.now() }],
    });
    expect((await screen.findAllByText(outcome)).length).toBeGreaterThan(0);
    expect(screen.queryByText("Ollama found no safe fix, so it is yours to decide.")).toBeNull();
    expect(screen.getByRole("region", { name: "What happened, step by step" })).toBeTruthy();
  });

  it("shows Ollama's repair: while it looks into it, then what it found and how to fix it once the repair did not work", async () => {
    const restarted = { ...incident, action: "restart" as const };
    const looking = [
      ...incident.trace,
      { id: 2, kind: "repair_started", payload: { offered: ["recreate", "report"] }, createdAt: Date.now() },
    ];
    renderIncident({ ...restarted, status: "approved", trace: looking });
    expect(await screen.findByText("Ollama is looking into it")).toBeTruthy();
    expect(
      screen.getByText("A restart did not hold. It may recreate it from its settings or write you a report."),
    ).toBeTruthy();
    cleanup();

    const plan = { repair: "recreate", findings: "A stale pid file.", cause: "Killed mid-run.", jobId: "j1" };
    const steps = [`Remove /run/paperless.pid ${HOSTILE}`, "Start it again."];
    const { container } = renderIncident({
      ...restarted,
      trace: [
        ...looking,
        { id: 3, kind: "repair_planned", payload: { ...plan, steps }, createdAt: Date.now() },
        {
          id: 4,
          kind: "repair_finished",
          payload: { succeeded: false, outcome: "Recreated paperless, but it exited with code 1." },
          createdAt: Date.now(),
        },
      ],
    });
    expect(await screen.findByText("Ollama's repair did not hold")).toBeTruthy();
    expect(screen.getByText("It chose to recreate it from its settings.")).toBeTruthy();
    expect(screen.getByText("Recreated paperless, but it exited with code 1.")).toBeTruthy();
    expect(screen.getByText("A stale pid file.")).toBeTruthy();
    expect(screen.getByText("Killed mid-run.")).toBeTruthy();
    const listed = [...container.querySelectorAll(".repair-steps li")].map((item) => item.textContent);
    expect(listed).toEqual(steps);
    expect(container.querySelector("script")).toBeNull();
  });

  it("replays this incident against a draft a person is still editing, and opens the replay", async () => {
    const { fetch, router } = renderIncident();
    fireEvent.click(await screen.findByRole("button", { name: "Replay against a draft" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Replay with Restart a crashed web app once, draft version 3" }),
    );
    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        API_ROUTES.replays,
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ draftVersionIds: ["v3"], incidentIds: [incident.id] }),
        }),
      ),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe("/replays/replay-1"));
    expect(screen.queryByRole("button", { name: /Never restart a database/ })).toBeNull();
  });
});
