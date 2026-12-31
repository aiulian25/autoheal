import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { sayYesToBand } from "../test-support/confirm-band.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  apiPath,
  type HostView,
  type IncidentSummaryView,
  type JobView,
  type TaskSummaryView,
} from "../../../src/shared/api.js";
import { TASK_ABOUT, TASK_TEXT, type TaskAbout } from "../../../src/shared/constants.js";
import { TEXT } from "../constants.js";
import {
  alder,
  diskNearlyFull,
  waitingImage,
  QUANTUM,
  board,
  RUNS,
  handedOver,
  heldPackages,
  needsYou,
  serve,
  renderAttention,
  TIKA,
  updateTask,
} from "../test-support/attention-page.js";

describe("updates on the attention page", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows Ollama's word on each update, and applies the ticked ones one at a time", async () => {
    const fetch = serve();
    renderAttention();

    const quantum = await screen.findByRole("checkbox", { name: "Update quantum" });
    const group = quantum.closest("article")!;
    const radicale = within(group).getByRole("checkbox", { name: "Update radicale" });
    expect((quantum as HTMLInputElement).checked).toBe(false);
    expect(within(quantum.closest("li")!).getByText("Ollama: safe to apply")).toBeTruthy();
    expect(within(radicale.closest("li")!).getByText("Ollama: hold it for you")).toBeTruthy();
    expect(within(group).getByText("One at a time. If one fails to come back healthy, the rest wait.")).toBeTruthy();

    fireEvent.click(quantum);
    fireEvent.click(within(group).getByRole("button", { name: "Update 1 container now" }));
    expect(fetch.mock.calls.some(([url, options]) => url === RUNS && options?.method === "POST")).toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm reviewed operation" }));

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        RUNS,
        expect.objectContaining({
          method: "POST",
          body: '{"names":["quantum"],"previews":{"quantum":"review-quantum"}}',
        }),
      ),
    );
    expect(await within(group).findByText("Updating quantum, 1 of 1…")).toBeTruthy();
    expect(within(quantum.closest("li")!).getByText("updating now…")).toBeTruthy();
    expect((radicale as HTMLInputElement).disabled).toBe(true);
  });

  it("lists only the updates their host still has waiting: one applied by hand meanwhile is no history to nag about", async () => {
    serve(
      board,
      { homeAssistant: null },
      { packages: [], automatic: [] },
      {
        [API_ROUTES.containers]: [
          QUANTUM,
          waitingImage("radicale", {
            update: { status: "current", checkedAt: Date.now(), policy: "ask", remote: null, reason: null },
          }),
        ],
      },
    );
    renderAttention();

    expect(await screen.findByRole("checkbox", { name: "Update quantum" })).toBeTruthy();
    expect(screen.queryByText("radicale")).toBeNull();
    expect(screen.getAllByRole("checkbox")).toHaveLength(1);
  });

  it("says what each update brings where its images say, and what updating does where they do not", async () => {
    serve();
    renderAttention();

    const quantum = (await screen.findByRole("checkbox", { name: "Update quantum" })).closest("li")!;
    expect(await within(quantum).findByText("v1.120.1 → v1.120.2")).toBeTruthy();
    expect(within(quantum).getByText("3 days ago")).toBeTruthy();
    expect(within(quantum).getByRole("link", { name: "release notes" }).getAttribute("href")).toBe(
      "https://github.com/example/quantum/releases?q=1.120.2",
    );
    const radicale = screen.getByRole("checkbox", { name: "Update radicale" }).closest("li")!;
    expect(within(radicale).getByText("Container image · recreated with its settings and volumes")).toBeTruthy();
  });

  it("lists Home Assistant's own updates with the rest, to install there", async () => {
    serve(board, {
      homeAssistant: {
        connected: true,
        system: {
          updates: [
            {
              title: "Home Assistant Core",
              installed: "2026.10.2",
              latest: "2026.10.3",
              releaseUrl: "https://www.home-assistant.io/changelogs/core-2026.10/#2026103",
            },
          ],
        },
      },
    });
    renderAttention();
    const group = (await screen.findByText("Install it in Home Assistant: Settings → System → Updates.")).closest(
      "article",
    )!;
    expect(within(group).getByRole("heading", { name: "Home Assistant" })).toBeTruthy();
    expect(within(group).getByText("Home Assistant Core")).toBeTruthy();
    expect(within(group).getByText(/2026\.10\.2 → 2026\.10\.3/)).toBeTruthy();
    expect(within(group).getByRole("link", { name: "release notes" }).getAttribute("href")).toBe(
      "https://www.home-assistant.io/changelogs/core-2026.10/#2026103",
    );
    expect(within(group).queryByRole("checkbox")).toBeNull();
  });

  it("restarts a container Ollama handed over, whatever it named, and approves the dependency it chose", async () => {
    // A model that hands an incident over may still name a target; "escalate" is no choice to send back.
    const named: IncidentSummaryView = { ...handedOver, target: "tika" };
    const dependency: IncidentSummaryView = {
      ...handedOver,
      id: "i2",
      containerName: "app",
      action: "restart_dependency",
      target: "db",
    };
    const fetch = serve({
      ...board,
      needsYou: [
        { kind: "incident", incident: named },
        { kind: "incident", incident: dependency },
      ],
    });
    renderAttention();
    const sent = (incidentId: string) =>
      fetch.mock.calls
        .filter(
          ([url, init]) => url === apiPath(API_ROUTES.incidentApproval, { incidentId }) && init?.method === "POST",
        )
        .map(([, init]) => init?.body);

    fireEvent.click(await screen.findByRole("button", { name: "Restart it" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve restart" }));
    await waitFor(() => expect(sent("i1")).toEqual(['{"choice":"restart"}']));
    await waitFor(() => expect(sent("i2")).toEqual(['{"choice":"restart_dependency","target":"db"}']));
  });

  it("puts a problem off for a day, and stops watching a container Ollama handed over", async () => {
    const fetch = serve(needsYou);
    renderAttention();
    const sent = (method: string, path: string) =>
      fetch.mock.calls.filter(([url, init]) => url === path && init?.method === method).map(([, init]) => init?.body);

    fireEvent.change(await screen.findByRole("combobox", { name: TEXT.tasks.snooze.label }), {
      target: { value: "day" },
    });
    await waitFor(() =>
      expect(sent("PATCH", apiPath(API_ROUTES.task, { taskId: "task-disk" }))).toEqual(['{"snoozed":"day"}']),
    );

    // It sets the container to Ignore and dismisses this incident: both said, and neither done before a yes.
    fireEvent.click(screen.getByRole("button", { name: "Stop watching this container" }));
    const question = screen.getByRole("group", { name: "Stop watching tika?" });
    expect(within(question).getByText("from now on: its failures are neither handled nor told")).toBeTruthy();
    expect(within(question).getByText("now: this incident is dismissed")).toBeTruthy();
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(sent("PUT", apiPath(API_ROUTES.containerControls, { hostId: "h1" }))).toEqual([]);
    expect(sent("POST", apiPath(API_ROUTES.incidentApproval, { incidentId: "i1" }))).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Stop watching this container" }));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Stop watching tika?" })).getByRole("button", { name: "Stop watching" }),
    );
    await waitFor(() =>
      expect(sent("POST", apiPath(API_ROUTES.incidentApproval, { incidentId: "i1" }))).toEqual([
        '{"choice":"dismiss"}',
      ]),
    );
    expect(sent("PUT", apiPath(API_ROUTES.containerControls, { hostId: "h1" }))).toEqual([
      '{"names":["tika"],"restart":"ignore"}',
    ]);
  });

  it("offers a problem's actions in its row: its way there, Done as a button, then how long to put it off", async () => {
    serve(needsYou);
    renderAttention();
    const row = (await screen.findByText("Alder's disk is 97% full")).closest("li")!;
    const open = within(row).getByRole("link", { name: /^Open / });
    const done = within(row).getByRole("button", { name: "Done" });
    const snooze = within(row).getByRole("combobox", { name: TEXT.tasks.snooze.label });
    expect([...open.parentElement!.children]).toEqual([open, done, snooze]);
    expect(done.classList.contains("quiet")).toBe(false);
    expect(within(row).getByText(TEXT.attention.tags.fix)).toBeTruthy();
  });

  it("leaves a stopped container stopped, and stops one Docker keeps starting again, following its stop", async () => {
    const approval = apiPath(API_ROUTES.incidentApproval, { incidentId: "i1" });
    const actions = apiPath(API_ROUTES.containerActions, { hostId: "h1", containerName: "tika" });
    const stop: JobView = {
      id: "j1",
      hostId: "h1",
      hostLabel: "Alder",
      containerName: "tika",
      action: "stop",
      status: "pending",
      requestedBy: "admin",
      taskId: null,
      createdAt: Date.now(),
      completedAt: null,
      outcome: null,
      output: null,
      packages: [],
      recoveryBackupId: null,
      tagChange: null,
      progress: null,
      stack: null,
    };
    const sentTo = (fetch: ReturnType<typeof serve>, path: string) =>
      fetch.mock.calls.filter(([url, init]) => url === path && init?.method === "POST").map(([, init]) => init?.body);

    const stopped = serve(needsYou);
    renderAttention();
    fireEvent.click(await screen.findByRole("button", { name: "Leave it stopped" }));
    await waitFor(() => expect(sentTo(stopped, approval)).toEqual(['{"choice":"dismiss"}']));
    expect(sentTo(stopped, actions)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Stop it" })).toBeNull();
    cleanup();

    // Dismissing it would only bring the question back at its next failure: the way out is to stop it.
    const refused = "Alder is in dry-run: tika was not stopped.";
    const looping = serve(
      needsYou,
      { homeAssistant: null },
      { packages: [], automatic: [] },
      {
        [API_ROUTES.containers]: [{ ...TIKA, state: "restarting" }],
        [actions]: stop,
        [API_ROUTES.jobs]: [{ ...stop, status: "failed", completedAt: Date.now(), outcome: refused }],
      },
    );
    renderAttention();
    fireEvent.click(await screen.findByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(sentTo(looping, actions)).toEqual(['{"action":"stop"}']));
    expect(await screen.findByText(refused)).toBeTruthy();
    expect(sentTo(looping, approval)).toEqual([]);
    expect(screen.queryByRole("button", { name: "Leave it stopped" })).toBeNull();
    await waitFor(() =>
      expect((screen.getByRole("button", { name: "Stop it" }) as HTMLButtonElement).disabled).toBe(false),
    );
  });
});

describe("a host whose runner is held back, on the attention page", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const tagChange = { operation: "job:j1:change_tag", target: "gitea", step: 7, at: Date.UTC(2026, 9, 4, 6, 20) };
  const heldBack = {
    ...alder,
    kind: "ssh",
    state: "silent",
    ssh: { state: "connected", since: Date.now(), reason: "1 unfinished operation", interrupted: [tagChange] },
  } as HostView;
  const silent: TaskSummaryView = {
    ...diskNearlyFull,
    id: "task-silent",
    title: TASK_TEXT.runnerHeldBack("Alder"),
    about: TASK_ABOUT.runnerSilent,
    resource: { kind: "host", id: "h1", label: "Alder" },
  };
  // Another problem on the same host: what holds its runner back is told once, on the card its silence opened.
  const shown = {
    ...board,
    needsYou: [
      { kind: "task" as const, task: silent },
      { kind: "task" as const, task: diskNearlyFull },
    ],
  };
  const clear = apiPath(API_ROUTES.sshHostInterrupted, { hostId: "h1" });

  it("says so on its card and its host's, names what holds it, and lets an admin clear it right there", async () => {
    const fetch = serve(shown, undefined, undefined, { [API_ROUTES.hosts]: [heldBack] });
    renderAttention();

    const card = (await screen.findByText(TASK_TEXT.runnerHeldBack("Alder"))).closest("article")!;
    expect(within(card).getByText("change_tag on gitea (step 7, 2026-10-04 06:20)")).toBeTruthy();
    expect(screen.getAllByText("change_tag on gitea (step 7, 2026-10-04 06:20)")).toHaveLength(1);
    // The way to the host is its card's head: the row about the host itself says it no second time.
    expect(within(card).getAllByRole("link", { name: "Open Alder" })).toHaveLength(1);
    expect(screen.getByRole("link", { name: new RegExp(TEXT.hosts.heldBack) })).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: TEXT.heldBack.clear }));
    sayYesToBand();
    await waitFor(() =>
      expect(fetch.mock.calls.some(([url, init]) => url === clear && init?.method === "DELETE")).toBe(true),
    );
  });
});

describe("what a host's packages ask of a person, on the attention page", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const packageTask = (id: string, title: string, about: TaskAbout | null): TaskSummaryView => ({
    ...diskNearlyFull,
    id: `task-${id}`,
    title,
    labels: ["packages"],
    priority: "low",
    resource: null,
    about,
  });
  const reboot = packageTask("reboot", "Alder needs a reboot", TASK_ABOUT.reboot);
  const release = packageTask("release", "Ubuntu 20.04 on Alder gets no security fixes any more", TASK_ABOUT.lifecycle);
  const upgrades = packageTask("upgrades", "OS updates on Alder: 2", TASK_ABOUT.osUpdates);
  const stray = packageTask("stray", "Something else about Alder's packages", null);
  const needing = (...tasks: TaskSummaryView[]) => ({
    ...board,
    noticed: [],
    needsYou: tasks.map((task) => ({ kind: "task" as const, task })),
  });

  it("shows a reboot and a release's end with their host's updates, so all that is counted is there to see", async () => {
    serve(needing(reboot, release));
    renderAttention();
    expect(await screen.findByText(reboot.title)).toBeTruthy();
    expect(screen.getByText(release.title)).toBeTruthy();
    expect(screen.getByText(TEXT.attention.lede(2, 1, 0))).toBeTruthy();
  });

  it("lets a host's package list stand for its updates task, and shows that task itself while the list is empty", async () => {
    serve(needing(upgrades), undefined, heldPackages);
    renderAttention();
    expect(await screen.findByText(TEXT.attention.packageUpdates(2))).toBeTruthy();
    expect(screen.queryByText("netdata-dashboard")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: TEXT.attention.reviewCount(2) }));
    expect(await screen.findByText("netdata-dashboard")).toBeTruthy();
    expect(screen.queryByText(upgrades.title)).toBeNull();
    cleanup();

    serve(needing(upgrades));
    renderAttention();
    expect(await screen.findByText(upgrades.title)).toBeTruthy();
  });

  it("puts a package task no group draws among the problems to fix", async () => {
    serve(needing(stray));
    renderAttention();
    const row = (await screen.findByText(stray.title)).closest("li")!;
    expect(within(row).getByText(TEXT.attention.tags.fix)).toBeTruthy();
  });
});

describe("arranging the attention page", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.localStorage.clear();
  });

  const { onItNow, healed, comingUp } = TEXT.attention;
  const sideCards = () => [...document.querySelectorAll(".attention-side h2")].map((heading) => heading.textContent);

  it("hides a card for this browser alone, and brings it back from the hidden cards line", async () => {
    serve();
    renderAttention();
    await screen.findByRole("heading", { name: healed });
    // Nothing to arrange shows until asked for.
    expect(screen.queryByRole("group", { name: TEXT.arrange.controls(healed) })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: TEXT.arrange.start }));
    fireEvent.click(screen.getByRole("button", { name: TEXT.arrange.hideCard(healed) }));
    expect(screen.queryByRole("heading", { name: healed })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: TEXT.arrange.done }));

    // As after a reload: this browser keeps it hidden.
    cleanup();
    renderAttention();
    await screen.findByRole("heading", { name: onItNow });
    expect(screen.queryByRole("heading", { name: healed })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: TEXT.arrange.show(healed) }));
    expect(await screen.findByRole("heading", { name: healed })).toBeTruthy();
    expect(window.localStorage.length).toBe(0);
  });

  it("puts a pinned card first in its column after a reload, and leaves what needs a person in its place", async () => {
    serve(needsYou);
    renderAttention();
    await screen.findByRole("heading", { name: comingUp });
    expect(sideCards()).toEqual([onItNow, healed, comingUp]);
    fireEvent.click(screen.getByRole("button", { name: TEXT.arrange.start }));
    // The three cards beside what needs a person; what needs a person has no controls.
    expect(screen.getAllByRole("group", { name: /^Arrange / })).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: TEXT.arrange.pinCard(comingUp) }));
    expect(sideCards()).toEqual([comingUp, onItNow, healed]);

    cleanup();
    renderAttention();
    await screen.findByRole("heading", { name: comingUp });
    expect(sideCards()).toEqual([comingUp, onItNow, healed]);
  });
});

describe("what waits for a look, what was put off, and a quiet day, on the attention page", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const device = (id: string, label: string): TaskSummaryView => ({
    ...diskNearlyFull,
    id: `task-${id}`,
    title: `${label} is unavailable`,
    priority: "medium",
    hostId: null,
    hostLabel: null,
    resource: { kind: "watched", id, label },
  });
  const devices = [
    device("garage", "Garage door sensor"),
    device("kitchen", "Kitchen light strip"),
    device("office", "Office air monitor"),
    device("porch", "Porch light"),
  ];
  const sent = (fetch: ReturnType<typeof serve>, taskId: string) =>
    fetch.mock.calls
      .filter(([url, init]) => url === apiPath(API_ROUTES.task, { taskId }) && init?.method === "PATCH")
      .map(([, init]) => init?.body);

  it("lists what waits for a look by place, three at a time, with Done and Snooze in each row", async () => {
    const fetch = serve({ ...board, noticed: devices.map((task) => ({ kind: "task" as const, task })) });
    renderAttention();
    const card = (await screen.findByRole("heading", { name: "Home Assistant" })).closest("article")!;
    expect(within(card).getAllByRole("link", { name: /is unavailable$/ })).toHaveLength(3);
    fireEvent.click(within(card).getByRole("button", { name: TEXT.attention.lookAt.more(1, "Porch light") }));
    expect(within(card).getAllByRole("link", { name: /is unavailable$/ })).toHaveLength(4);
    expect(screen.getByText(TEXT.attention.lede(0, 0, 4))).toBeTruthy();
    expect(screen.queryByRole("heading", { name: TEXT.attention.allClear.title })).toBeNull();

    const garage = within(card).getByRole("link", { name: "Garage door sensor is unavailable" }).closest("li")!;
    fireEvent.click(within(garage).getByRole("button", { name: TEXT.attention.done }));
    await waitFor(() => expect(sent(fetch, "task-garage")).toEqual(['{"status":"done"}']));
    const porch = within(card).getByRole("link", { name: "Porch light is unavailable" }).closest("li")!;
    fireEvent.change(within(porch).getByRole("combobox", { name: TEXT.tasks.snooze.label }), {
      target: { value: "1_month" },
    });
    await waitFor(() => expect(sent(fetch, "task-porch")).toEqual(['{"snoozed":"1_month"}']));
  });

  it("folds what was put off into one line, opened in place to wake one", async () => {
    const snoozed = { ...devices[0]!, snoozedUntil: Date.UTC(2027, 4, 2) };
    const fetch = serve({ ...board, noticed: [{ kind: "task", task: snoozed }] });
    renderAttention();
    const fold = (await screen.findByText(TEXT.attention.snoozed(1))).closest("details")!;
    expect(fold.open).toBe(false);
    expect(screen.queryByRole("heading", { name: "Home Assistant" })).toBeNull();
    fold.open = true;
    fireEvent.click(within(fold).getByRole("button", { name: TEXT.tasks.wake }));
    await waitFor(() => expect(sent(fetch, "task-garage")).toEqual(['{"snoozed":false}']));
  });

  // The containers asked for: a 500, or no answer at all.
  const containersAnswer = (answer: () => Promise<Response>) => {
    const answering = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      String(url).split("?")[0] === API_ROUTES.containers ? answer() : answering(url, init),
    );
  };
  const waiting = {
    needsYou: [{ kind: "task" as const, task: updateTask("quantum", null) }],
    autoheal: [],
    noticed: [],
    done: [],
  };

  it("says nothing is clear while the containers cannot be read, and still shows the update that waits", async () => {
    serve(waiting);
    containersAnswer(async () => new Response("<html>bad gateway</html>", { status: 502 }));
    renderAttention();

    expect(await screen.findByText(TEXT.attention.incomplete)).toBeTruthy();
    expect(await screen.findByRole("alert")).toBeTruthy();
    const alderCard = screen.getByRole("heading", { name: "Alder" }).closest("article")!;
    expect(within(alderCard).getByText("quantum")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: TEXT.attention.allClear.title })).toBeNull();
  });

  it("says nothing is clear while the containers have not answered, the board empty or not", async () => {
    serve({ needsYou: [], autoheal: [], noticed: [], done: [] });
    containersAnswer(() => new Promise<Response>(() => undefined));
    renderAttention();

    expect(await screen.findByText(TEXT.attention.incomplete)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: TEXT.attention.allClear.title })).toBeNull();
  });

  it("keeps a task a person labelled update as work to do, and Home Assistant's updates while it does not say", async () => {
    const byHand = {
      ...updateTask("notes", null),
      id: "task-by-hand",
      title: "Plan the move to v3",
      source: "manual" as const,
      resource: { kind: "container" as const, id: "tika", label: "tika" },
    };
    const home = {
      ...updateTask("core", null),
      id: "task-home",
      title: "2 Home Assistant updates",
      hostId: null,
      hostLabel: null,
      resource: { kind: "home_assistant" as const, id: "updates", label: "Home Assistant updates" },
    };
    serve({
      needsYou: [
        { kind: "task", task: byHand },
        { kind: "task", task: home },
      ],
      autoheal: [],
      noticed: [],
      done: [],
    });
    renderAttention();

    expect(await screen.findByText("Plan the move to v3")).toBeTruthy();
    expect(screen.getByText("2 Home Assistant updates")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: TEXT.attention.allClear.title })).toBeNull();
  });

  it("counts what needs a person past the first the board gives, and leads to the board for the rest", async () => {
    serve({
      needsYou: [],
      autoheal: [],
      noticed: [],
      done: [],
      totals: { needsYou: 32, autoheal: 0, noticed: 2, done: 0 },
    });
    renderAttention();

    const more = await screen.findByRole("link", { name: TEXT.attention.moreOnBoard(32) });
    expect(more.getAttribute("href")).toBe("/board");
    expect(screen.getByRole("link", { name: TEXT.attention.allItems(34) })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: TEXT.attention.allClear.title })).toBeNull();
  });

  it("says all is clear on one calm card when nothing needs a person and nothing waits for a look", async () => {
    serve({ needsYou: [], autoheal: [], noticed: [], done: [] }, undefined, undefined, {
      [API_ROUTES.containers]: [TIKA],
    });
    renderAttention();
    const clear = (await screen.findByRole("heading", { name: TEXT.attention.allClear.title })).closest("section")!;
    expect(clear.textContent).toContain(TEXT.attention.allClear.nothing);
    expect(clear.textContent).toContain("host packages tonight at 03:00");
    expect(screen.queryByText(TEXT.attention.needsYou.label)).toBeNull();
  });
});

describe("a host's reboot and packages, from their rows on the attention page", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const reboot: TaskSummaryView = {
    ...diskNearlyFull,
    id: "task-reboot",
    title: "Alder needs a reboot",
    labels: ["packages"],
    priority: "low",
    resource: null,
    about: TASK_ABOUT.reboot,
  };
  const askedFor = (fetch: ReturnType<typeof serve>) =>
    fetch.mock.calls
      .filter(([url, init]) => url === apiPath(API_ROUTES.hostActions, { hostId: "h1" }) && init?.method === "POST")
      .map(([, init]) => init?.body);
  const shown = { ...board, needsYou: [{ kind: "task" as const, task: reboot }] };
  const WAITING = "Waiting for host check";
  const rebootButton = () => screen.queryByRole("button", { name: TEXT.hostPackages.rebootNow });
  // The host says it needs one: a newer kernel, and the package that asked for it.
  const needy = {
    ...heldPackages,
    rebootRequired: true,
    rebootUnconfirmed: false,
    facts: { ...heldPackages.facts, rebootPackages: ["linux-base"], kernelWaiting: "6.8.0-90-generic" },
  };

  it("reboots a host from its row once a person says yes, where its .env allows it", async () => {
    const fetch = serve(shown, undefined, needy);
    renderAttention();
    fireEvent.click(await screen.findByRole("button", { name: TEXT.hostPackages.rebootNow }));
    expect(screen.getByText("It waits for linux-base. Kernel 6.8.0-90-generic starts at the next boot.")).toBeTruthy();
    expect(screen.queryByText(WAITING)).toBeNull();
    expect(askedFor(fetch)).toEqual([]);
    fireEvent.click(
      within(screen.getByRole("group", { name: /^Reboot .* now\?$/ })).getByRole("button", { name: "Reboot now" }),
    );
    await waitFor(() => expect(askedFor(fetch)).toEqual(['{"action":"reboot","packages":[],"onlyIfNeeded":true}']));
  });

  it("says the host itself asks for it, where it names neither a package nor a kernel", async () => {
    serve(shown, undefined, { ...needy, facts: { ...heldPackages.facts, rebootPackages: [], kernelWaiting: null } });
    renderAttention();
    expect(await screen.findByText("The host says it needs one, without naming what for.")).toBeTruthy();
    expect(rebootButton()).toBeTruthy();
  });

  it.each([
    ["no longer says it needs one", { rebootRequired: false, rebootUnconfirmed: false }],
    ["has yet to say whether it still does", { rebootRequired: true, rebootUnconfirmed: true }],
    ["has said nothing it can be held to", { rebootRequired: false, rebootUnconfirmed: true }],
  ])("offers no reboot while its host %s, whatever its task is still called", async (_why, word) => {
    serve(shown, undefined, { ...needy, ...word });
    renderAttention();
    const row = (await screen.findByText(WAITING)).closest("li")!;
    expect(within(row).getByText(reboot.title)).toBeTruthy();
    expect(rebootButton()).toBeNull();
    expect(screen.queryByText(/starts at the next boot/)).toBeNull();
    expect(within(row).getByRole("combobox", { name: TEXT.tasks.snooze.label })).toBeTruthy();
  });

  it("says in the host's head that a reboot waits by the same word as the row", async () => {
    for (const [rebootRequired, rebootUnconfirmed, said] of [
      [true, false, true],
      [true, true, false],
      [false, false, false],
    ] as const) {
      serve(shown, undefined, { ...needy, rebootRequired, rebootUnconfirmed });
      renderAttention();
      const card = (await screen.findByText(said ? /starts at the next boot/ : WAITING)).closest("article")!;
      expect(card.querySelector(".place-head")!.textContent?.includes(TEXT.attention.rebootWaiting)).toBe(said);
      cleanup();
    }
  });

  it("asks no longer, and says why, when its host stopped needing it before the yes", async () => {
    const packages = { ...needy };
    const fetch = serve(shown, undefined, packages);
    const answer = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, init) => {
      if (init?.method !== "POST") return answer(url, init);
      packages.rebootUnconfirmed = true;
      return new Response(JSON.stringify({ error: "reboot_not_confirmed" }), { status: 409 });
    });
    renderAttention();
    fireEvent.click(await screen.findByRole("button", { name: TEXT.hostPackages.rebootNow }));
    fireEvent.click(
      within(screen.getByRole("group", { name: /^Reboot .* now\?$/ })).getByRole("button", { name: "Reboot now" }),
    );
    expect(await screen.findByText(/^Not rebooted: this host does not say now that it needs it\./)).toBeTruthy();
    expect(await screen.findByText(WAITING)).toBeTruthy();
    expect(rebootButton()).toBeNull();
  });

  it("lists one that waits for its host among what to look at, with nothing to press but Done and Snooze", async () => {
    const waiting = { ...reboot, awaitingHost: true };
    serve({ ...board, noticed: [{ kind: "task", task: waiting }] }, undefined, { ...needy, rebootUnconfirmed: true });
    renderAttention();
    const row = (await screen.findByText(WAITING)).closest("li")!;
    expect(within(row).getByRole("link", { name: reboot.title })).toBeTruthy();
    expect(within(row).getByRole("button", { name: TEXT.attention.done })).toBeTruthy();
    expect(rebootButton()).toBeNull();
    expect(screen.getByText(TEXT.attention.lede(0, 1, 1))).toBeTruthy();
  });

  it("installs every package its host lists from the packages' row", async () => {
    const fetch = serve(board, undefined, heldPackages);
    renderAttention();
    fireEvent.click(await screen.findByRole("button", { name: TEXT.hostPackages.installNow }));
    // The list is closed: the question names the host, says both packages go in, and that none was looked at.
    const question = screen.getByRole("group", { name: /^Install all 2 listed packages on / });
    expect(within(question).getByText(TEXT.hostPackages.ask.everyOne)).toBeTruthy();
    expect(within(question).getByRole("note").textContent).toBe(TEXT.hostPackages.ask.notOpened);
    expect(askedFor(fetch)).toEqual([]);
    fireEvent.click(within(question).getByRole("button", { name: "Install all 2" }));
    await waitFor(() =>
      expect(askedFor(fetch)).toEqual([
        '{"action":"upgrade_packages","packages":["netdata-dashboard","netdata-user"]}',
      ]),
    );
  });
});
