import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  apiPath,
  type ContainerView,
  type HostView,
  type JobView,
  type TaskSummaryView,
} from "../../../src/shared/api.js";
import { PATHS, TEXT } from "../constants.js";
import { timeAgo } from "../format.js";
import { HostContainers } from "./host-containers.js";
import { HostUpdates } from "../pages/host-updates.js";
import { NO_LOCKS, alder, container, CONTAINERS, serve, show, sent } from "../test-support/host-table.js";

// The terminal draws on a canvas jsdom lacks: in its place, what the row shows of it and its close button.
vi.mock("./shell-terminal.js", () => ({
  ContainerTerminal: ({ containerName, onClose }: { containerName: string; onClose: () => void }) => (
    <button type="button" onClick={onClose}>
      {`Close the shell in ${containerName}`}
    </button>
  ),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("what the images card says of its last checks", () => {
  const MINUTE = 60_000;
  const checked = (name: string, update: Partial<ContainerView["update"]> = {}) =>
    container({
      name,
      update: {
        status: "current",
        checkedAt: Date.now() - 40 * MINUTE,
        policy: "ask",
        remote: null,
        reason: null,
        ...update,
      },
    });
  const card = (containers: ContainerView[]) => {
    serve({ [API_ROUTES.containers]: containers });
    // No packages reported: this is about the images card alone.
    show(<HostUpdates host={{ ...alder(false), health: {} as HostView["health"] }} />);
  };
  const allCurrent = () => screen.queryByText(TEXT.containerImages.allCurrent, { exact: false });

  it("calls every image up to date only when each was checked and found so, and says how long ago", async () => {
    card([checked("attic"), checked("wiki", { checkedAt: Date.now() - 5 * MINUTE })]);

    const line = await screen.findByText(TEXT.containerImages.allCurrent, { exact: false });
    expect(line.textContent).toContain(timeAgo(Date.now() - 40 * MINUTE));
  });
  it("counts the images not checked yet and those whose last check got no answer, and claims nothing more", async () => {
    card([
      checked("attic", { status: null, checkedAt: null }),
      checked("wiki", { status: "unknown", reason: "not public on Docker Hub: private, or built on this host" }),
      checked("notes", { reason: "registry timed out" }),
      checked("db"),
    ]);

    expect(await screen.findByText(TEXT.containerImages.notChecked(1))).toBeTruthy();
    expect(screen.getByText(TEXT.containerImages.checkFailed(2))).toBeTruthy();
    expect(allCurrent()).toBeNull();
  });
  it("does not call images up to date when the last check of one of them got no answer", async () => {
    card([checked("attic"), checked("notes", { reason: "registry timed out" })]);

    expect(await screen.findByText(TEXT.containerImages.checkFailed(1))).toBeTruthy();
    expect(allCurrent()).toBeNull();
  });
  it("leaves the containers with updates off out, and says so when that is every one", async () => {
    card([checked("attic", { policy: "off", status: null, checkedAt: null }), checked("wiki", { policy: "off" })]);

    expect(await screen.findByText(TEXT.containerImages.allOff)).toBeTruthy();
    expect(allCurrent()).toBeNull();
  });
  it("says there is nothing to check on a host without containers", async () => {
    card([]);

    expect(await screen.findByText(TEXT.containerImages.noContainers)).toBeTruthy();
    expect(allCurrent()).toBeNull();
  });
  it("draws what waits as rows to tick, each with its state, under one tick for all and over its review", async () => {
    card([checked("attic", { status: "available" }), checked("wiki", { status: "available" })]);

    const title = await screen.findByRole("heading", { name: TEXT.containerImages.title });
    const head = title.closest("header")!;
    // Once the host's containers are read.
    expect((await within(head).findByText("2")).className).toBe("count-pill");
    expect(head.textContent).toContain(TEXT.updateCard.checked);
    expect(screen.getByText(TEXT.containerImages.recreates)).toBeTruthy();
    expect(screen.getByText(TEXT.containerImages.status)).toBeTruthy();

    const all = screen.getByRole<HTMLInputElement>("checkbox", { name: "Select all (2)" });
    expect(screen.getByText("2 of 2 selected")).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: TEXT.containerImages.selectOne("wiki") }));
    expect(all.indeterminate).toBe(true);
    expect(screen.getByRole("button", { name: "Review 1 container" })).toBeTruthy();
    fireEvent.click(all);
    expect(screen.getByRole("button", { name: "Review 2 containers" })).toBeTruthy();
    fireEvent.click(all);
    expect(screen.getByText("0 of 2 selected")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Review 0 containers" }).disabled).toBe(true);
  });

  it("does not call images up to date while a new one is out", async () => {
    card([checked("attic", { status: "available" }), checked("wiki")]);

    expect(await screen.findByText(TEXT.containerImages.review(1))).toBeTruthy();
    expect(allCurrent()).toBeNull();
  });
});

describe("a newer version of a container's tag", () => {
  it("says so in the Image column, where an up-to-date tag would, leading to the host's updates", async () => {
    const current = { status: "current" as const, checkedAt: 1, policy: "ask" as const, remote: null, reason: null };
    serve({
      [API_ROUTES.containers]: [
        container({ name: "notes", composeProject: null, update: { ...current, newerTag: "3.4.2" } }),
        container({ name: "wiki", composeProject: null, update: current }),
      ],
    });
    show(<HostContainers host={alder(false)} />);
    const notes = (await screen.findByRole("button", { name: "notes" })).closest("tr")!;
    const wiki = screen.getByRole("button", { name: "wiki" }).closest("tr")!;

    expect(within(notes).getByRole("link", { name: "3.4.2 out" }).getAttribute("href")).toBe("#updates");
    expect(within(wiki).getByText(TEXT.hostContainers.upToDate)).toBeTruthy();
  });
});

describe("a host's containers and what each does", () => {
  it("leads to the Updates for a container whose new image waits", async () => {
    serve({ [API_ROUTES.containers]: CONTAINERS });
    show(<HostContainers host={alder(false)} />);

    const bento = (await screen.findByRole("button", { name: "BentoPDF" })).closest("tr")!;
    expect(within(bento).getByRole("link", { name: "update ready" }).getAttribute("href")).toBe("#updates");
  });
  it("says why a new image cannot be applied on a host that only watches, and offers no way that fails", async () => {
    const waiting = container({
      name: "BentoPDF",
      handsOff: "dry_run",
      update: { status: "available", checkedAt: 1, policy: "ask", remote: null, reason: null },
    });
    serve({ [API_ROUTES.containers]: [waiting] });
    show(<HostContainers host={alder(true)} />);

    const bento = (await screen.findByRole("button", { name: "BentoPDF" })).closest("tr")!;
    expect(within(bento).getByText("update ready")).toBeTruthy();
    expect(within(bento).getByText("host only watches")).toBeTruthy();
    expect(within(bento).queryByRole("link", { name: "update ready" })).toBeNull();
    expect(within(bento).queryByRole("button", { name: "Update BentoPDF" })).toBeNull();
  });
  it("does not call images up to date in Updates when a host that only watches has a new one", async () => {
    const waiting = container({
      name: "BentoPDF",
      handsOff: "dry_run",
      update: { status: "available", checkedAt: 1, policy: "ask", remote: null, reason: null },
    });
    serve({ [API_ROUTES.containers]: [waiting] });
    // No packages reported: this is about the images card alone.
    show(<HostUpdates host={{ ...alder(true), health: {} as HostView["health"] }} />);

    expect(await screen.findByRole("heading", { name: "Container images" })).toBeTruthy();
    expect(
      await screen.findByText(
        "1 new image is out, but this host only watches. Set DRY_RUN=0 on it to update from here.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(TEXT.containerImages.allCurrent, { exact: false })).toBeNull();
  });
  it("says a new image Autoheal applies comes shortly, unless it waits for a person: then it leads to that task", async () => {
    const available = {
      status: "available" as const,
      checkedAt: 1,
      policy: "auto" as const,
      remote: null,
      reason: null,
    };
    const held: TaskSummaryView = {
      id: "t59",
      number: 59,
      title: "Update radicale on Alder",
      status: "todo",
      priority: "low",
      source: "detector",
      assignee: { kind: "user", id: "u1", name: "admin" },
      labels: ["update"],
      hostId: "h1",
      hostLabel: "Alder",
      resource: { kind: "container", id: "radicale", label: "radicale" },
      parentId: null,
      occurrences: 1,
      checkedOut: false,
      advice: "hold",
      heldBecause: null,
      about: null,
      snoozedUntil: null,
      incidentId: null,
      createdAt: 1,
      updatedAt: 1,
      lastSeenAt: 1,
      closedAt: null,
    };
    // Its last try failed, as its data could not be copied first.
    const notCopied: TaskSummaryView = {
      ...held,
      id: "t60",
      number: 60,
      title: "Update gitea on Alder",
      resource: { kind: "container", id: "gitea", label: "gitea" },
      advice: "update",
      heldBecause: "data_not_kept",
    };
    serve({
      [API_ROUTES.containers]: [
        container({
          name: "radicale",
          update: available,
          byItself: { restart: "restart", update: "apply", ...NO_LOCKS },
        }),
        container({
          name: "whoami",
          update: { ...available, policy: "always" },
          byItself: { restart: "repair", update: "always", ...NO_LOCKS },
        }),
        container({
          name: "gitea",
          update: { ...available, policy: "always" },
          byItself: { restart: "repair", update: "always", ...NO_LOCKS },
        }),
      ],
      [API_ROUTES.tasks]: [held, notCopied],
    });
    show(<HostContainers host={alder(false)} />);

    const radicale = (await screen.findByRole("button", { name: "radicale" })).closest("tr")!;
    const link = await within(radicale).findByRole("link", { name: "held for you" });
    expect(link.getAttribute("href")).toBe(apiPath(PATHS.task, { taskId: "t59" }));
    expect(within(radicale).queryByText("its data could not be copied first")).toBeNull();
    const whoami = screen.getByRole("button", { name: "whoami" }).closest("tr")!;
    expect(within(whoami).getByText("updating shortly")).toBeTruthy();
    const gitea = screen.getByRole("button", { name: "gitea" }).closest("tr")!;
    expect(within(gitea).getByRole("link", { name: "held for you" }).getAttribute("href")).toBe(
      apiPath(PATHS.task, { taskId: "t60" }),
    );
    expect(within(gitea).getByText("its data could not be copied first")).toBeTruthy();
  });
  it("says under a person's own update why the try it was handed over for failed", async () => {
    const available = {
      status: "available" as const,
      checkedAt: 1,
      policy: "ask" as const,
      remote: null,
      reason: null,
    };
    const tried: TaskSummaryView = {
      id: "t61",
      number: 61,
      title: "Update notes on Alder",
      status: "todo",
      priority: "low",
      source: "detector",
      assignee: { kind: "user", id: "u1", name: "admin" },
      labels: ["update"],
      hostId: "h1",
      hostLabel: "Alder",
      resource: { kind: "container", id: "notes", label: "notes" },
      parentId: null,
      occurrences: 1,
      checkedOut: false,
      advice: null,
      heldBecause: "data_not_kept",
      about: null,
      snoozedUntil: null,
      incidentId: null,
      createdAt: 1,
      updatedAt: 1,
      lastSeenAt: 1,
      closedAt: null,
    };
    serve({
      [API_ROUTES.containers]: [container({ name: "notes", composeProject: null, update: available })],
      [API_ROUTES.tasks]: [tried],
    });
    show(<HostContainers host={alder(false)} />);

    const notes = (await screen.findByRole("button", { name: "notes" })).closest("tr")!;
    expect(within(notes).getByRole("link", { name: "update ready" }).getAttribute("href")).toBe("#updates");
    expect(await within(notes).findByText("its data could not be copied first")).toBeTruthy();
  });
  it("says when a container's last check got no answer, and what the check before found", async () => {
    const answered = { status: "current" as const, checkedAt: 1, policy: "ask" as const, remote: null };
    serve({ [API_ROUTES.containers]: [container({ update: { ...answered, reason: "registry timed out" } })] });
    show(<HostContainers host={alder(false)} />);

    const attic = (await screen.findByRole("button", { name: "attic" })).closest("tr")!;
    expect(within(attic).getByText(TEXT.hostContainers.wasUpToDate)).toBeTruthy();
    expect(within(attic).getByText(TEXT.hostContainers.lastCheckFailed("registry timed out"))).toBeTruthy();
    expect(within(attic).queryByText(TEXT.hostContainers.upToDate)).toBeNull();
  });
  it("says why a container's image could not be checked", async () => {
    serve({
      [API_ROUTES.containers]: [
        container({
          update: {
            status: "unknown",
            checkedAt: 1,
            policy: "ask",
            remote: null,
            reason: "not public on Docker Hub: private, or built on this host",
          },
        }),
      ],
    });
    show(<HostContainers host={alder(false)} />);

    const attic = (await screen.findByRole("button", { name: "attic" })).closest("tr")!;
    expect(within(attic).getByText("could not check")).toBeTruthy();
    expect(within(attic).getByText("not public on Docker Hub: private, or built on this host")).toBeTruthy();
  });
  it("shows what each row's job is doing, an update's pull under its row, and each kind of container apart", async () => {
    const job = (overrides: Partial<JobView>): JobView => ({
      id: "j1",
      hostId: "h1",
      hostLabel: "Alder",
      containerName: "attic",
      action: "restart",
      status: "pending",
      requestedBy: "admin",
      taskId: null,
      createdAt: Date.now(),
      completedAt: null,
      outcome: null,
      output: null,
      recoveryBackupId: null,
      tagChange: null,
      packages: [],
      progress: null,
      stack: null,
      ...overrides,
    });
    const pulling = job({
      id: "j2",
      containerName: "BentoPDF",
      action: "update",
      status: "delivered",
      progress: {
        phase: "pulling",
        layers: [
          { id: "4f4fb700ef54", state: "downloading", current: 50_000_000, total: 100_000_000 },
          { id: "1a2b3c4d5e6f", state: "present", current: 0, total: null },
        ],
        downloaded: 50_000_000,
        total: 100_000_000,
        bytesPerSecond: 10_000_000,
        log: ["4f4fb700ef54: Downloading [====>] 50MB/100MB"],
      },
    });
    serve({ [API_ROUTES.containers]: CONTAINERS, [API_ROUTES.jobs]: [pulling, job({})] });
    show(<HostContainers host={alder(false)} />);

    const attic = (await screen.findByRole("button", { name: "attic" })).closest("tr")!;
    expect(await within(attic).findByText("restarting…")).toBeTruthy();
    expect(attic.getAttribute("aria-busy")).toBe("true");
    const bento = screen.getByRole("button", { name: "BentoPDF" }).closest("tr")!;
    expect(within(bento).getByText("pulling 50%")).toBeTruthy();

    const stream = screen.getByRole("region", { name: "How the update of BentoPDF goes" });
    expect(within(stream).getByText("pulling the new image")).toBeTruthy();
    for (const fact of ["10 MB/s", "50 MB of 100 MB", "5 seconds left", "1 of 2 layers"]) {
      expect(within(stream).getByText(fact)).toBeTruthy();
    }
    fireEvent.click(within(stream).getByRole("button", { name: "Show details" }));
    const layers = within(stream).getAllByRole("listitem");
    expect(layers.slice(0, 2).map((layer) => layer.textContent)).toEqual([
      "4f4fb700ef54100 MBdownloading 50%",
      "1a2b3c4d5e6falready here",
    ]);
    expect(within(stream).getByText("4f4fb700ef54: Downloading [====>] 50MB/100MB")).toBeTruthy();

    // Each kind with how many it holds; one with none is not offered.
    const kinds = screen.getByRole("group", { name: "Show containers" });
    expect(
      within(kinds)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toEqual(["All 4", "Running 4", "Update ready 1", "In progress 2", "Networks 0", "Volumes 0"]);
    fireEvent.click(within(kinds).getByRole("button", { name: "In progress 2" }));
    expect(screen.queryByRole("button", { name: "attic-postgres" })).toBeNull();
    expect(screen.getByRole("button", { name: "attic" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "BentoPDF" })).toBeTruthy();
  });
});

it("shows a stack's recreate in one line under its stack, keeps its rows, then says how it went", async () => {
  const stackJob = (overrides: Partial<JobView>): JobView => ({
    id: "s1",
    hostId: "h1",
    hostLabel: "Alder",
    containerName: "",
    action: "stack_up",
    status: "delivered",
    requestedBy: "admin",
    taskId: null,
    createdAt: Date.now(),
    completedAt: null,
    outcome: null,
    output: null,
    recoveryBackupId: null,
    tagChange: null,
    packages: [],
    progress: { phase: "recreating", layers: [], downloaded: 0, total: null, bytesPerSecond: null, log: [] },
    stack: "attic",
    ...overrides,
  });
  const routes: Record<string, unknown> = {
    [API_ROUTES.containers]: CONTAINERS,
    [API_ROUTES.jobs]: [stackJob({})],
  };
  serve(routes);
  const client = show(<HostContainers host={alder(false)} />);

  const attic = (await screen.findByRole("button", { name: "attic" })).closest("tr")!;
  const database = screen.getByRole("button", { name: "attic-postgres" }).closest("tr")!;
  expect(within(attic).getByText("recreating from its Compose file")).toBeTruthy();
  expect(within(database).getByText("recreating from its Compose file")).toBeTruthy();
  expect(attic.getAttribute("aria-busy")).toBe("true");
  // One line for the stack, not one under each of its containers.
  const lines = screen.getAllByRole("region", { name: /How the update of/ });
  expect(lines).toHaveLength(1);
  expect(within(lines[0]!).getByText("recreating from its Compose file")).toBeTruthy();

  routes[API_ROUTES.jobs] = [
    stackJob({ status: "succeeded", progress: null, completedAt: Date.now(), outcome: "attic is up." }),
  ];
  await act(() => client.invalidateQueries());
  expect(await screen.findByText("recreated")).toBeTruthy();
  expect(screen.getByText("attic is up.")).toBeTruthy();
  expect(screen.queryByRole("region", { name: /How the update of/ })).toBeNull();
});

it("offers confirmed rollback recovery without a parked row and hides unsafe starts", async () => {
  const recovering = container({ name: "attic", state: "exited", recovery: { owner: "attic" } });
  const path = apiPath(API_ROUTES.containerActions, { hostId: "h1", containerName: "attic" });
  const fetch = serve({
    [API_ROUTES.containers]: [recovering],
    [`POST ${path}`]: { id: "recovery-job", status: "pending" },
    [`POST ${apiPath(API_ROUTES.operationPreview, { hostId: "h1", containerName: "attic" })}`]: {
      id: "review-rollback",
      hostId: "h1",
      containerName: "attic",
      action: "roll_back",
      expiresAt: Date.now() + 60_000,
      answer: {
        ok: true,
        fingerprint: "a".repeat(64),
        members: [{ name: "attic", protected: false }],
        resources: [],
        refusals: [],
      },
    },
  });
  show(<HostContainers host={alder(false)} />);
  const resume = await screen.findByRole("button", {
    name: TEXT.hostContainers.rowAction(TEXT.actions.names.roll_back, "attic"),
  });
  expect(
    screen.queryByRole("button", { name: TEXT.hostContainers.rowAction(TEXT.actions.names.start, "attic") }),
  ).toBeNull();
  expect(screen.getByText(TEXT.actions.recovery("attic"))).toBeTruthy();
  fireEvent.click(resume);
  fireEvent.click(
    within(screen.getByRole("group", { name: "Roll attic back?" })).getByRole("button", {
      name: "Roll attic back",
    }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Confirm reviewed operation" }));
  await sent(fetch, path, "POST", { action: "roll_back", previewId: "review-rollback" });
});

describe("a row's update icon", () => {
  const BOX = TEXT.hostContainers.updateBox;
  const ICON = BOX.icon("BentoPDF");
  const reviewPath = apiPath(API_ROUTES.operationPreview, { hostId: "h1", containerName: "BentoPDF" });
  const review = (answer: object) => ({
    id: "review-update",
    hostId: "h1",
    containerName: "BentoPDF",
    action: "update",
    expiresAt: Date.now() + 60_000,
    answer: { ok: true, fingerprint: "a".repeat(64), members: [], resources: [], refusals: [], ...answer },
  });
  const members = (...names: string[]) => names.map((name) => ({ name, protected: false }));

  it("shows beside the name only where there is an update, and nothing goes out before the box's Update", async () => {
    const fetch = serve({
      [API_ROUTES.containers]: CONTAINERS,
      [`POST ${reviewPath}`]: review({ members: members("BentoPDF", "attic") }),
      [`POST ${apiPath(API_ROUTES.containerUpdates, { hostId: "h1" })}`]: null,
    });
    show(<HostContainers host={alder(false)} />);
    const icon = await screen.findByRole("button", { name: ICON });
    expect(icon.closest(".name-cell")).toBeTruthy();
    for (const other of ["attic", "attic-postgres", "autoheal"]) {
      expect(screen.queryByRole("button", { name: BOX.icon(other) })).toBeNull();
    }

    fireEvent.click(icon);
    const box = await screen.findByRole("dialog", { name: BOX.title("BentoPDF") });
    expect(await within(box).findByText(BOX.alsoHeld("attic"))).toBeTruthy();
    const updates = apiPath(API_ROUTES.containerUpdates, { hostId: "h1" });
    expect(fetch).not.toHaveBeenCalledWith(updates, expect.objectContaining({ method: "POST" }));

    fireEvent.click(within(box).getByRole("button", { name: BOX.confirm }));
    await sent(fetch, updates, "POST", {
      names: ["BentoPDF"],
      previews: { BentoPDF: "review-update" },
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps Update off while the host checks, and says why it refuses", async () => {
    serve({
      [API_ROUTES.containers]: CONTAINERS,
      [`POST ${reviewPath}`]: review({ refusals: ["BentoPDF is kept hands-off."] }),
    });
    show(<HostContainers host={alder(false)} />);
    fireEvent.click(await screen.findByRole("button", { name: ICON }));
    const box = await screen.findByRole("dialog");
    const update = within(box).getByRole("button", { name: BOX.confirm }) as HTMLButtonElement;
    expect(update.disabled).toBe(true);
    expect(await within(box).findByText("BentoPDF is kept hands-off.")).toBeTruthy();
    expect(update.disabled).toBe(true);
  });

  it.each([
    ["Cancel", () => fireEvent.click(screen.getByRole("button", { name: BOX.cancel }))],
    ["Escape", () => fireEvent.keyDown(document, { key: "Escape" })],
    ["a click elsewhere", () => fireEvent.mouseDown(document.body)],
  ])("closes on %s, sending nothing", async (_how, close) => {
    const fetch = serve({
      [API_ROUTES.containers]: CONTAINERS,
      [`POST ${reviewPath}`]: review({ members: members("BentoPDF") }),
    });
    show(<HostContainers host={alder(false)} />);
    fireEvent.click(await screen.findByRole("button", { name: ICON }));
    await screen.findByRole("dialog");
    close();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fetch).not.toHaveBeenCalledWith(
      apiPath(API_ROUTES.containerUpdates, { hostId: "h1" }),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("is not there for a container Autoheal may not touch", async () => {
    serve({
      [API_ROUTES.containers]: [
        container({
          name: "kept",
          handsOff: "protected",
          update: { status: "available", checkedAt: 1, policy: "ask", remote: null, reason: null },
        }),
      ],
    });
    show(<HostContainers host={alder(false)} />);
    await screen.findByRole("button", { name: "kept" });
    expect(screen.queryByRole("button", { name: BOX.icon("kept") })).toBeNull();
  });

  it("names the versions in the status column when the images say them", async () => {
    serve({
      [API_ROUTES.containers]: [
        container({
          name: "BentoPDF",
          version: "1.7.0",
          update: {
            status: "available",
            checkedAt: 1,
            policy: "ask",
            remote: { version: "1.8.0" } as never,
            reason: null,
          },
        }),
      ],
    });
    show(<HostContainers host={alder(false)} />);
    expect(await screen.findByRole("link", { name: "1.7.0 → 1.8.0" })).toBeTruthy();
  });
});
