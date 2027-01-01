import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES, type HostPackagesView, type HostView, type JobView } from "../../../src/shared/api.js";
import { HOST_PACKAGE_COMMANDS } from "../../../src/shared/constants.js";
import type { PackageFacts } from "../../../src/shared/protocol.js";
import { timeOfDay } from "../format.js";
import { TEXT } from "../constants.js";
import { HostPackages, RebootWarning } from "./host-packages.js";

const facts = (overrides: Partial<PackageFacts> = {}): PackageFacts => ({
  setting: "apply",
  unsupported: null,
  unattendedUpgrades: false,
  rebootPackages: [],
  kernelWaiting: "6.8.0-90-generic",
  timeZone: "Europe/Lisbon",
  recentChanges: [
    {
      endedAt: Date.now() - 3_600_000,
      byUnattendedUpgrades: true,
      upgraded: [{ name: "curl", version: "8.5.0-2ubuntu10.6" }],
      upgradedCount: 1,
      installed: [],
      removed: [],
    },
  ],
  ...overrides,
});

const view = (overrides: Partial<HostPackagesView> = {}): HostPackagesView => ({
  hostId: "h1",
  rebootRequired: false,
  rebootUnconfirmed: false,
  lifecycle: {
    release: "Ubuntu 24.04",
    status: "supported",
    securityUntil: "2029-05-31",
    extendedUntil: "2034-04-25",
    datesAsOf: "2026-10-22",
  },
  facts: facts(),
  checkedAt: Date.now(),
  refreshed: true,
  refreshProblem: null,
  needsRepair: false,
  packages: [
    {
      name: "openssl",
      installed: "3.0.13-1",
      candidate: "3.0.13-2",
      security: true,
      kind: "routine",
      held: false,
      summary: "Secure Sockets Layer toolkit - cryptographic utility",
      source: "noble-security",
    },
    {
      name: "docker-ce",
      installed: "5:28.5.0",
      candidate: "5:28.5.1",
      security: false,
      kind: "container_runtime",
      held: true,
      summary: "Docker: the open-source application container engine",
      source: "Docker CE",
    },
  ],
  keptBack: [],
  removable: [],
  automatic: ["openssl"],
  unattended: [],
  forPerson: ["docker-ce"],
  running: null,
  recent: [],
  window: { securityInWindow: true, windowStart: "03:00", windowEnd: "05:00" },
  ...overrides,
});

const job = (overrides: Partial<JobView> = {}): JobView => ({
  id: "j1",
  hostId: "h1",
  hostLabel: "Alder",
  containerName: "",
  action: "upgrade_packages",
  status: "pending",
  requestedBy: "admin",
  taskId: null,
  createdAt: Date.now(),
  completedAt: null,
  outcome: null,
  output: null,
  recoveryBackupId: null,
  tagChange: null,
  packages: ["openssl"],
  progress: null,
  stack: null,
  ...overrides,
});

// What the API answers: the host's packages as `served.view` has them now, and a job for each request.
function serve(packages: HostPackagesView, hosts: readonly Partial<HostView>[] = []) {
  const served = { view: packages };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const read = url === API_ROUTES.hosts ? hosts : served.view;
    const body = init?.method === "POST" ? job(JSON.parse(String(init.body))) : read;
    if (init?.method === "POST") {
      served.view = { ...served.view, running: body as JobView, recent: [body as JobView, ...served.view.recent] };
    }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, served };
}

function show(packages: HostPackagesView, element?: ReactNode, hosts: readonly Partial<HostView>[] = []) {
  const answers = serve(packages, hosts);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const rendered = render(
    <QueryClientProvider client={queryClient}>{element ?? <HostPackages hostId="h1" />}</QueryClientProvider>,
  );
  // The host's packages as they are now, as the page's next refresh would bring them.
  const refresh = async (changed: HostPackagesView) => {
    answers.served.view = changed;
    await act(() => queryClient.invalidateQueries());
  };
  return { ...answers, refresh, queryClient, ...rendered };
}

const posted = (fetch: ReturnType<typeof serve>["fetch"]) =>
  fetch.mock.calls.filter(([, init]) => init?.method === "POST").map(([, init]) => JSON.parse(String(init?.body)));

// The yes to the band an install asks in, which names the host and exactly how many packages go in.
const sayInstall = () =>
  fireEvent.click(
    within(screen.getByRole("group", { name: /^Install .* listed packages? on / })).getByRole("button", {
      name: /^Install (all )?\d+$/,
    }),
  );

// The card's one button, whatever number it names.
const REVIEW = /^Review \d+ packages?$/;

describe("a host's packages, as drawn, with the details a click away", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lists each update with what it is, and opens its version, source and who installs it", async () => {
    show(view());

    expect(
      await screen.findByText(
        "Security fixes go in on their own in the nightly window, 03:00 to 05:00. The rest waits for you.",
      ),
    ).toBeTruthy();
    const openssl = screen.getByRole("button", { name: "openssl" }).closest("li")!;
    // As drawn: its versions under its name, and its kind at the end of its row.
    expect(within(openssl).getByText("3.0.13-1 → 3.0.13-2")).toBeTruthy();
    expect(within(openssl).getByText("Security").className).toContain("security");
    expect(openssl.textContent).not.toContain("Secure Sockets Layer toolkit");
    fireEvent.click(within(openssl).getByRole("button", { name: "openssl" }));
    expect(openssl.textContent).toContain("Secure Sockets Layer toolkit - cryptographic utility");
    expect(within(openssl).getByText("Noble-security").className).toBe("security-source");
    expect(openssl.textContent).toContain("routine · Autoheal, tonight");

    const docker = screen.getByRole("button", { name: "docker-ce" }).closest("li")!;
    expect(within(docker).getByText("Standard").className).not.toContain("security");
    expect(docker.textContent).toContain("held for you");
    fireEvent.click(within(docker).getByRole("button", { name: "docker-ce" }));
    expect(docker.textContent).toContain("container runtime · you");
    expect(within(docker).getByText("Docker CE").className).toBe("muted");
  });

  it("tells an SSH host's admin to choose its setting on its own card, where a runner host's says its .env", async () => {
    const off = view({ facts: facts({ setting: "off" }) });
    show(off, undefined, [{ id: "h1", kind: "ssh" }]);
    expect(await screen.findByText(TEXT.hostPackages.allowedOverSsh.off)).toBeTruthy();
    cleanup();
    show(off, undefined, [{ id: "h1", kind: "runner" }]);
    expect(await screen.findByText(TEXT.hostPackages.allowed.off)).toBeTruthy();
  });

  it("says the window's line as drawn when everything listed goes in tonight", async () => {
    show(view({ packages: view().packages.slice(0, 1), forPerson: [] }));

    expect(
      await screen.findByText("Installed in the nightly window, 03:00 to 05:00. Security fixes go in on their own."),
    ).toBeTruthy();
  });

  it("starts as drawn: how many wait and how many are security fixes, and its one button names the ticked", async () => {
    const { fetch } = show(view());

    const title = await screen.findByRole("heading", { name: "Host packages" });
    const head = title.closest("header")!;
    expect(within(head).getByText("2").className).toBe("count-pill");
    // HPU-001: each package once, security a mark on it, and when they were confirmed.
    expect(head.textContent).toContain("2 available · 1 security · Checked");
    expect(within(head).getByRole("button", { name: "Review 2 packages" })).toBeTruthy();
    expect(title.closest("section")!.className).toContain("waiting");
    expect(screen.getByText("2 of 2 selected")).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Select docker-ce" }));
    expect(screen.getByText("1 of 2 selected")).toBeTruthy();
    fireEvent.click(within(head).getByRole("button", { name: "Review 1 package" }));
    sayInstall();
    await waitFor(() => expect(posted(fetch)).toHaveLength(1));
  });

  it("ticks or unticks every package with the one tick over them", async () => {
    show(view());
    const all = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Select all (2)" });
    const one = () => screen.getByRole<HTMLInputElement>("checkbox", { name: "Select openssl" });
    expect(all.checked).toBe(true);

    fireEvent.click(one());
    expect(all.checked).toBe(false);
    expect(all.indeterminate).toBe(true);
    // Some ticked: the one tick ticks the rest.
    fireEvent.click(all);
    expect(one().checked).toBe(true);
    expect(screen.getByText("2 of 2 selected")).toBeTruthy();

    fireEvent.click(all);
    expect(one().checked).toBe(false);
    expect(screen.getByText("0 of 2 selected")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true);
  });

  it("has no warm colour, count or button once nothing waits, and says so under its title", async () => {
    show(view({ packages: [] }));
    const title = await screen.findByRole("heading", { name: "Host packages" });
    expect(title.closest("section")!.className).not.toContain("waiting");
    expect(title.closest("header")!.textContent).toContain(TEXT.hostPackages.noneAtCheck);
    expect(title.closest("header")!.querySelector(".count-pill")).toBeNull();
    expect(screen.queryByRole("button", { name: REVIEW })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("ticks every update to begin with, and installs exactly the ones still ticked", async () => {
    const { fetch } = show(view());

    expect(await screen.findByRole("button", { name: REVIEW })).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select docker-ce" }));
    // Only what Autoheal would put in tonight is left: putting it in now is the other way.
    fireEvent.click(screen.getByRole("button", { name: REVIEW }));
    sayInstall();

    await waitFor(() => expect(posted(fetch)).toEqual([{ action: "upgrade_packages", packages: ["openssl"] }]));
  });

  it("disables every host package mutation immediately, through acceptance and the running job", async () => {
    const { fetch } = show(
      view({ rebootRequired: true, removable: [{ name: "old-library", installed: "1" }] }),
      <>
        <RebootWarning hostId="h1" hostLabel="Alder" />
        <HostPackages hostId="h1" />
      </>,
    );
    const respond = fetch.getMockImplementation()!;
    let accept!: () => void;
    const pending = new Promise<void>((resolve) => {
      accept = resolve;
    });
    fetch.mockImplementation(async (url, init) => {
      if (init?.method === "POST") await pending;
      return respond(url, init);
    });
    const install = await screen.findByRole<HTMLButtonElement>("button", { name: REVIEW });
    fireEvent.click(install);
    sayInstall();
    await waitFor(() => expect(install.disabled).toBe(true));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Reboot now" }).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Repair dpkg" })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Remove unused (1)" }).disabled).toBe(true);
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Select openssl" }).disabled).toBe(true);
    fireEvent.click(install);
    expect(posted(fetch)).toHaveLength(1);
    await act(async () => accept());
    await screen.findByText("Now updating openssl docker-ce ..");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Return to package list" }).disabled).toBe(true);
    expect(screen.getByText(/You can leave this page/)).toBeTruthy();
  });

  it("keeps an accepted update locked after navigating away before its response, then unlocks after the recheck", async () => {
    const { fetch, queryClient, rerender, refresh } = show(view());
    const respond = fetch.getMockImplementation()!;
    let accept!: () => void;
    const pending = new Promise<void>((resolve) => {
      accept = resolve;
    });
    fetch.mockImplementation(async (url, init) => {
      if (init?.method === "POST") await pending;
      return respond(url, init);
    });
    const page = (visible: boolean) => (
      <QueryClientProvider client={queryClient}>
        {visible ? <HostPackages hostId="h1" /> : <p>Another page</p>}
      </QueryClientProvider>
    );
    fireEvent.click(await screen.findByRole("button", { name: REVIEW }));
    sayInstall();
    await waitFor(() => expect(posted(fetch)).toHaveLength(1));
    rerender(page(false));
    expect(fetch.mock.calls.find(([, init]) => init?.method === "POST")?.[1]?.signal).toBeUndefined();
    rerender(page(true));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true));
    rerender(page(false));
    await act(async () => accept());
    rerender(page(true));
    await screen.findByText("Now updating openssl docker-ce ..");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true);

    const finished = job({ status: "succeeded", completedAt: Date.now(), packages: ["openssl", "docker-ce"] });
    const checking = job({ id: "j2", action: "check_packages", packages: [] });
    await refresh(view({ running: checking, recent: [checking, finished] }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true);
    await refresh(view({ recent: [{ ...checking, status: "succeeded" }, finished] }));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(false));
    expect(posted(fetch)).toHaveLength(1);
  });

  it.each(["pending", "delivered"] as const)(
    "recovers a %s job from server state on a fresh page and unlocks after failure",
    async (status) => {
      const running = job({ status });
      const { refresh } = show(view({ running, recent: [running] }));
      await screen.findByText("Now updating openssl ..");
      expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true);
      await refresh(
        view({ recent: [{ ...running, status: "failed", outcome: "The package manager refused the update." }] }),
      );
      await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(false));
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "Return to package list" }).disabled).toBe(false);
    },
  );

  it("observes an accepted job after its POST response is lost instead of offering another update", async () => {
    const { fetch } = show(view());
    const respond = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, init) => {
      const response = await respond(url, init);
      if (init?.method === "POST") throw new TypeError("Connection closed after acceptance");
      return response;
    });
    fireEvent.click(await screen.findByRole("button", { name: REVIEW }));
    sayInstall();
    await screen.findByText("Now updating openssl docker-ce ..");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true);
    expect(posted(fetch)).toHaveLength(1);
  });

  it("keeps controls locked when both acceptance and status responses are lost, until fresh status confirms completion", async () => {
    const { fetch, queryClient, refresh, served } = show(view());
    const respond = fetch.getMockImplementation()!;
    let offline = false;
    fetch.mockImplementation(async (url, init) => {
      if (offline) throw new TypeError("Offline");
      const response = await respond(url, init);
      if (init?.method === "POST") {
        offline = true;
        throw new TypeError("Response lost");
      }
      return response;
    });
    fireEvent.click(await screen.findByRole("button", { name: REVIEW }));
    sayInstall();
    await screen.findByRole("alert");
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true);
    offline = false;
    await refresh(served.view);
    await screen.findByText("Now updating openssl docker-ce ..");
    expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true);
    await refresh(view({ recent: [job({ status: "succeeded" })] }));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(false));
    expect(posted(fetch)).toHaveLength(1);
  });

  it("shows the update as a terminal does: what it updates, the command, the output as it grows, how it ended", async () => {
    const { refresh } = show(view());

    fireEvent.click(await screen.findByRole("button", { name: REVIEW }));

    sayInstall();
    expect(await screen.findByText("Now updating openssl docker-ce ..")).toBeTruthy();
    const command = HOST_PACKAGE_COMMANDS.apt.upgrade(["openssl", "docker-ce"]).join(" ");
    expect(screen.getByText(`Installing package(s) with command ${command} ..`)).toBeTruthy();
    expect(screen.getByText("Waiting for the host's runner to start it…").className).toBe("log terminal");

    const started = job({
      status: "delivered",
      packages: ["openssl", "docker-ce"],
      output: "Unpacking openssl (3.0.13-2) ...",
    });
    await refresh(view({ running: started, recent: [started] }));
    expect((await screen.findByText("Unpacking openssl (3.0.13-2) ...")).tagName).toBe("PRE");

    const finished = {
      ...started,
      status: "succeeded" as const,
      completedAt: Date.now(),
      outcome: "Upgraded openssl, docker-ce.",
    };
    const recheck = job({
      id: "j2",
      action: "check_packages",
      requestedBy: "Autoheal",
      packages: [],
      createdAt: Date.now() + 1,
    });
    await refresh(view({ running: recheck, recent: [recheck, finished] }));
    expect(await screen.findByText(".. install complete Upgraded openssl, docker-ce.")).toBeTruthy();
    expect(screen.getByText("Re-fetching available packages ..")).toBeTruthy();

    await refresh(view({ packages: [], recent: [{ ...recheck, status: "succeeded" }, finished] }));
    expect(await screen.findByText("Re-fetching available packages .. done")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Return to package list" }));
    expect(await screen.findByText(TEXT.hostPackages.noneAtCheck)).toBeTruthy();
  });

  describe("a check after a finished package job that did not end well", () => {
    const CONFIRMED = Date.now() - 2 * 60 * 60 * 1000;
    const started = job({ status: "delivered", packages: ["openssl"] });
    const finished = {
      ...started,
      status: "succeeded" as const,
      completedAt: Date.now(),
      outcome: "Upgraded openssl.",
    };
    const after = (over: Partial<JobView>) =>
      job({
        id: "j2",
        action: "check_packages",
        requestedBy: "Autoheal",
        packages: [],
        createdAt: Date.now() + 1,
        ...over,
      });
    // The run is followed from when it is seen running, and the check comes once it has ended.
    const shownWith = async (check: JobView, overrides: Partial<HostPackagesView> = {}) => {
      const { refresh } = show(view({ running: started, recent: [started] }));
      await screen.findByRole("group", { name: TEXT.hostPackages.run.title });
      await refresh(view({ checkedAt: CONFIRMED, recent: [check, finished], ...overrides }));
      return within(screen.getByRole("group", { name: TEXT.hostPackages.run.title }));
    };

    it("keeps the install result without claiming a locked refresh finished", async () => {
      const problem = "Could not get lock /var/lib/apt/lists/lock";
      const run = await shownWith(after({ status: "succeeded" }), { refreshed: false, refreshProblem: problem });
      expect(await screen.findByText(TEXT.hostPackages.notRefreshed(problem))).toBeTruthy();
      expect(run.queryByText(TEXT.hostPackages.run.refetched)).toBeNull();
      expect(run.getByText(".. install complete Upgraded openssl.")).toBeTruthy();
    });

    it.each([
      ["failed", after({ status: "failed", outcome: "It failed: apt-get update exited with 100." })],
      ["was never taken", after({ status: "expired" })],
    ])(
      "is not called done when it %s, says why and how old the list is, and leaves the job's own result",
      async (_how, check) => {
        const run = await shownWith(check);
        const said = (await run.findByText(/^A check of the available packages after this/)).textContent!;

        expect(run.queryByText("Re-fetching available packages .. done")).toBeNull();
        expect(said).toContain(
          check.status === "expired"
            ? TEXT.hostPackages.run.refetchExpired
            : TEXT.hostPackages.run.refetchFailed("It failed: apt-get update exited with 100."),
        );
        expect(said).toContain(`${TEXT.hostPackages.run.lastConfirmed} 2 hours ago.`);
        expect(run.getByText(".. install complete Upgraded openssl.")).toBeTruthy();
      },
    );
  });

  it("follows an update Autoheal started, and says how one failed", async () => {
    const nightly = job({ status: "delivered", requestedBy: "Autoheal", output: "Unpacking openssl ..." });
    const { refresh } = show(view({ running: nightly, recent: [nightly] }));

    expect(await screen.findByText("Now updating openssl ..")).toBeTruthy();
    await refresh(
      view({
        recent: [
          {
            ...nightly,
            status: "failed",
            outcome: "It failed: E: Sub-process /usr/bin/dpkg returned an error code (1)",
          },
        ],
      }),
    );
    expect(await screen.findByText(/^\.\. It failed: E: Sub-process/)).toBeTruthy();
    expect(screen.queryByText(/^Now updating/)).toBeNull();
  });

  it("lets a person tick and install where the host lists its updates", async () => {
    const { fetch } = show(view({ facts: facts({ setting: "check" }), automatic: [] }));
    expect(await screen.findByText(/Tick what to install and install it from here/)).toBeTruthy();
    expect(screen.getAllByRole("checkbox").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: REVIEW }));
    sayInstall();
    await waitFor(() => expect(posted(fetch)).toHaveLength(1));
    expect(posted(fetch)[0]).toMatchObject({ action: "upgrade_packages" });
  });

  it("tells installing a selection from installing every listed package, and asks before a repair", async () => {
    const { fetch, refresh } = show(view());
    fireEvent.click(await screen.findByRole("button", { name: REVIEW }));
    const all = screen.getByRole("group", { name: /^Install all 2 listed packages on / });
    expect(within(all).getByText(TEXT.hostPackages.ask.everyOne)).toBeTruthy();
    fireEvent.click(within(all).getByRole("button", { name: "Cancel" }));
    expect(posted(fetch)).toEqual([]);

    fireEvent.click(screen.getByRole("checkbox", { name: "Select openssl" }));
    fireEvent.click(screen.getByRole("button", { name: REVIEW }));
    const some = screen.getByRole("group", { name: /^Install 1 of the 2 listed packages on / });
    expect(within(some).getByText("goes in: docker-ce")).toBeTruthy();
    expect(within(some).getByText("left for later: 1 not ticked")).toBeTruthy();
    fireEvent.click(within(some).getByRole("button", { name: "Cancel" }));

    await refresh(view({ needsRepair: true }));
    await screen.findByRole("button", { name: "Repair dpkg" });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: REVIEW }).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Repair dpkg" }));
    const repair = screen.getByRole("group", { name: /^Repair dpkg on / });
    expect(within(repair).getByRole("note").textContent).toBe(TEXT.hostPackages.ask.repairMeans);
    expect(posted(fetch)).toEqual([]);
    fireEvent.click(within(repair).getByRole("button", { name: "Repair dpkg" }));
    await waitFor(() => expect(posted(fetch)).toEqual([{ action: "repair_packages", packages: [] }]));
  });

  it("offers to remove what nothing needs any more, naming it first", async () => {
    const { fetch } = show(view({ removable: [{ name: "linux-image-6.8.0-85-generic", installed: "6.8.0-85.85" }] }));

    expect(await screen.findByText(/No longer needed \(1\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove unused (1)" }));

    const question = screen.getByRole("group", { name: /^Remove 1 unused package from/ });
    expect(question.className).toContain("ask-band-danger");
    expect(within(question).getByText("goes: linux-image-6.8.0-85-generic 6.8.0-85.85")).toBeTruthy();
    expect(posted(fetch)).toEqual([]);
    fireEvent.click(within(question).getByRole("button", { name: "Remove 1" }));
    await waitFor(() => expect(posted(fetch)).toEqual([{ action: "autoremove_packages", packages: [] }]));
  });

  // HPU-007: each check Autoheal asked says why, beside what it did; a person's says who instead.
  it("says why Autoheal asked each package check in its history", async () => {
    const check = (id: string, checkCause: JobView["checkCause"]) =>
      job({ id, action: "check_packages", status: "succeeded", requestedBy: "Autoheal", packages: [], checkCause });
    show(view({ recent: [check("j3", "lists_changed"), check("j2", "routine"), check("j1", null)] }));
    fireEvent.click(await screen.findByRole("button", { name: "What changed this week" }));
    const history = screen.getByLabelText(TEXT.hostPackages.recentJobs);
    expect(history.textContent).toContain(TEXT.hostPackages.checkCause.lists_changed);
    expect(history.textContent).toContain(TEXT.hostPackages.checkCause.routine);
    expect(history.textContent).not.toContain(TEXT.hostPackages.checkCause.nightly);
  });

  it("keeps this week's changes and the release's support behind a link, and warns when support is short or over", async () => {
    show(view());
    fireEvent.click(await screen.findByRole("button", { name: "What changed this week" }));
    expect(screen.getByText(/upgraded curl 8.5.0-2ubuntu10.6/)).toBeTruthy();
    expect(
      screen.getByText(/^Ubuntu 24\.04 gets security fixes until .*2029\. Support dates as of .*2026\.$/),
    ).toBeTruthy();
    cleanup();

    show(
      view({
        lifecycle: {
          release: "Proxmox VE 8",
          status: "unsupported",
          securityUntil: "2026-08-31",
          extendedUntil: null,
          datesAsOf: "2026-10-22",
        },
      }),
    );
    const warning = await screen.findByText(
      /^Proxmox VE 8 gets no security fixes any more: move to a newer release\. Support dates as of .*2026\.$/,
    );
    expect(warning.className).toBe("notice error");
  });

  it("speaks of dnf-automatic on a dnf host, and leaves out apt's history", async () => {
    show(
      view({
        facts: facts({ manager: "dnf", unattendedUpgrades: true, recentChanges: [] }),
        automatic: [],
        unattended: ["openssl"],
      }),
    );

    expect(await screen.findByText(/dnf-automatic installs updates here by itself/)).toBeTruthy();
    const openssl = screen.getByRole("button", { name: "openssl" }).closest("li")!;
    fireEvent.click(within(openssl).getByRole("button", { name: "openssl" }));
    expect(openssl.textContent).toContain("dnf-automatic");
    fireEvent.click(screen.getByRole("button", { name: "What changed this week" }));
    expect(screen.queryByText("What apt changed this week")).toBeNull();
  });

  it("says how to let Autoheal list the updates where the host's .env keeps its packages off", async () => {
    show(view({ facts: facts({ setting: "off" }), checkedAt: null, packages: [], automatic: [], forPerson: [] }));

    expect(await screen.findByText(/add HOST_PACKAGES=check to this host's .env/)).toBeTruthy();
    expect(screen.queryByText("Not checked yet.")).toBeNull();
    expect(screen.queryByRole("button", { name: /Install/ })).toBeNull();
  });

  it("dates an active APT refresh from delivery and keeps stale results explicit", async () => {
    const started = Date.now() - 10000;
    const checking = job({
      action: "check_packages",
      status: "delivered",
      packages: [],
      createdAt: started - 60000,
      deliveredAt: started,
    });
    const { refresh } = show(view({ running: checking, recent: [checking] }));
    expect(await screen.findByText("Refreshing package lists · Started at " + timeOfDay(started))).toBeTruthy();
    await refresh(
      view({
        packages: [],
        refreshed: false,
        refreshProblem: "Could not get lock /var/lib/apt/lists/lock",
        checkedAt: Date.now() - 7200000,
      }),
    );
    expect(await screen.findByText(/Could not get lock/)).toBeTruthy();
    expect(screen.getByText("2 hours ago")).toBeTruthy();
    expect(screen.queryByText(TEXT.hostPackages.noneAtCheck)).toBeNull();
    expect(screen.queryByText(/Refreshing package lists/)).toBeNull();
  });

  it("says when the host's first check is under way", async () => {
    const checking = job({ action: "check_packages", status: "delivered", requestedBy: "Autoheal", packages: [] });
    show(view({ checkedAt: null, packages: [], automatic: [], forPerson: [], running: checking, recent: [checking] }));

    expect(await screen.findByText("Checking this host's packages for the first time…")).toBeTruthy();
  });

  it("says why when the host's packages are out of reach", async () => {
    show(view({ facts: facts({ unsupported: "no_systemd" }), packages: [], automatic: [], forPerson: [] }));
    expect(
      await screen.findByText("This host was not booted by systemd, which runs Autoheal's package jobs."),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Install/ })).toBeNull();
  });
});

// HPU-001: no all-clear for an old or incomplete result, each package counted once, and one check at a time.
describe("what the card says of how current its packages are", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  const HOUR = 60 * 60 * 1000;
  const pkg = (name: string) => ({
    name,
    installed: "1",
    candidate: "2",
    security: true,
    kind: "routine" as const,
    held: false,
    summary: null,
    source: "noble-updates, noble-security",
  });
  const LIBTIRPC = [pkg("libtirpc-common"), pkg("libtirpc3t64")];
  const HWE = ["linux-generic-hwe-24.04", "linux-headers-generic-hwe-24.04", "linux-image-generic-hwe-24.04"].map(pkg);
  const quiet = { automatic: [], forPerson: [], unattended: [] };
  const head = async () => (await screen.findByRole("heading", { name: "Host packages" })).closest("header")!;

  it("says when an eleven-hour-old empty result was obtained, never that the host is up to date now (E02)", async () => {
    show(view({ packages: [], ...quiet, checkedAt: Date.now() - 11 * HOUR }));
    const line = (await head()).textContent!;
    expect(line).toContain(TEXT.hostPackages.noneAtCheck);
    expect(line).toContain("Checked 11 hours ago");
    expect(line).not.toMatch(/up to date/);
  });

  it("shows three held packages as three, with nothing to tick or install (E03)", async () => {
    show(view({ packages: [], keptBack: HWE, ...quiet }));
    const line = (await head()).textContent!;
    expect(line).toContain("3 available · 3 security · 3 not offered yet");
    expect(line).not.toContain(TEXT.hostPackages.noneAtCheck);
    for (const { name } of HWE) expect(screen.getByText(name)).toBeTruthy();
    expect(screen.queryByRole("button", { name: REVIEW })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("shows all five of two offered and three held, and lets the owner review at most the two (E04-05)", async () => {
    show(view({ packages: LIBTIRPC, keptBack: HWE, unattended: LIBTIRPC.map(({ name }) => name), automatic: [] }));
    const line = (await head()).textContent!;
    expect(line).toContain("5 available · 5 security · 3 not offered yet");
    fireEvent.click(screen.getByText(TEXT.hostPackages.keptBack(3)));
    for (const { name } of [...LIBTIRPC, ...HWE]) expect(screen.getByText(name)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Review 2 packages" })).toBeTruthy();
    expect(screen.getAllByRole("checkbox", { name: /^Select (?!all)/ })).toHaveLength(2);
  });

  it.each([
    ["lists that failed to refresh (E06-08)", { refreshed: false, refreshProblem: "Temporary failure resolving" }],
    ["an audit it could not read", { auditUnknown: true }],
  ])("gives no zero for %s, and says why first", async (_case, overrides) => {
    show(view({ packages: [], ...quiet, ...overrides }));
    const line = (await head()).textContent!;
    expect(line).not.toContain(TEXT.hostPackages.noneAtCheck);
    expect(line).toMatch(/could not be refreshed|unverified/);
  });

  it("keeps a check that failed in sight, though the one before it went well", async () => {
    const failed = job({
      id: "c2",
      action: "check_packages",
      status: "failed",
      packages: [],
      outcome: "the runner could not reach the host",
      completedAt: Date.now() - 60_000,
    });
    show(view({ packages: [], ...quiet, checkedAt: Date.now() - 3 * HOUR, recent: [failed] }));
    const line = (await head()).textContent!;
    expect(line).toContain("The last check failed (the runner could not reach the host)");
    expect(line).not.toContain(TEXT.hostPackages.noneAtCheck);
  });

  it("says a silent host's counts are what it last said", async () => {
    show(view({ packages: [], ...quiet }), undefined, [{ id: "h1", label: "Alder", state: "silent" }]);
    expect((await head()).textContent).toContain(TEXT.hostPackages.standing.offline);
  });

  // HPU-002: what the server says of the evidence it kept.
  it("says a failed refresh at its own time, beside the real age of the lists kept", async () => {
    show(
      view({
        ...quiet,
        checkedAt: Date.now() - 5 * HOUR,
        refreshed: false,
        refreshProblem: "Temporary failure resolving",
        attemptedAt: Date.now() - 60_000,
        attemptProblem: "Temporary failure resolving",
        coverage: "complete",
      }),
    );
    const line = (await head()).textContent!;
    expect(line).toContain("(tried 1 minute ago)");
    expect(line).toContain("Checked 5 hours ago");
  });

  it("gives no zero for evidence of unknown completeness, nor while a change awaits its check", async () => {
    show(view({ packages: [], ...quiet, coverage: null }));
    expect((await head()).textContent).toContain(TEXT.hostPackages.standing.unconfirmed);
    expect((await head()).textContent).not.toContain(TEXT.hostPackages.noneAtCheck);
    cleanup();
    show(view({ packages: [], ...quiet, coverage: "complete", verifying: ["curl"] }));
    expect((await head()).textContent).toContain(TEXT.hostPackages.standing.verifying);
    expect((await head()).textContent).not.toContain(TEXT.hostPackages.noneAtCheck);
  });

  // HPU-004: when the sources were last refreshed, apart from a check of the lists alone, and when the next is due.
  it("says when the sources were refreshed and when the next check is due, and an overdue one as outdated", async () => {
    show(
      view({
        packages: [],
        ...quiet,
        checkedAt: Date.now() - 2 * 60_000,
        sourcesRefreshedAt: Date.now() - 3 * HOUR,
        nextCheckAt: Date.now() + 58 * 60_000,
        coverage: "complete",
      }),
    );
    const line = (await head()).textContent!;
    expect(line).toContain("Sources refreshed 3 hours ago");
    expect(line).toContain("next check in 58 minutes");
    cleanup();
    show(view({ packages: [], ...quiet, nextCheckAt: Date.now() - 20 * 60_000, coverage: "complete" }));
    expect((await head()).textContent).toContain(TEXT.hostPackages.standing.outdated);
    expect((await head()).textContent).not.toContain(TEXT.hostPackages.noneAtCheck);
  });

  it("asks for one check however often it is pressed, and holds it while that check runs", async () => {
    const { fetch } = show(view({ packages: [], ...quiet }));
    const check = await screen.findByRole<HTMLButtonElement>("button", { name: TEXT.hostPackages.checkNow });
    fireEvent.click(check);
    fireEvent.click(check);
    await waitFor(() => expect(posted(fetch)).toEqual([{ action: "check_packages", packages: [] }]));
    await waitFor(() => expect(check.disabled).toBe(true));
    fireEvent.click(check);
    expect(posted(fetch)).toHaveLength(1);
  });
});

describe("the reboot warning", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const warning = () => <RebootWarning hostId="h1" hostLabel="Alder" />;

  it("says a reboot waits, and reboots once asked twice", async () => {
    const { fetch } = show(view({ rebootRequired: true, facts: facts({ rebootPackages: ["libc6"] }) }), warning());

    expect(await screen.findByText(/^Warning! Recent package updates/)).toBeTruthy();
    expect(screen.getByText("It waits for libc6. Kernel 6.8.0-90-generic starts at the next boot.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reboot now" }));

    const question = screen.getByRole("group", { name: "Reboot Alder now?" });
    expect(within(question).getByRole("note").textContent).toBe(TEXT.hostPackages.ask.rebootMeans);
    expect(posted(fetch)).toEqual([]);
    fireEvent.click(within(question).getByRole("button", { name: "Reboot now" }));
    await waitFor(() => expect(posted(fetch)).toEqual([{ action: "reboot", packages: [], onlyIfNeeded: true }]));
  });

  it("offers no reboot while its host restarts, says what the host said, and goes once the host is clean", async () => {
    const { refresh } = show(view({ rebootRequired: true }), warning());
    fireEvent.click(await screen.findByRole("button", { name: "Reboot now" }));
    const underWay = job({ action: "reboot", status: "succeeded", createdAt: Date.now() + 1 });
    const recent = [{ ...underWay, outcome: "Rebooting the host now." }];
    await refresh(view({ rebootRequired: true, rebootUnconfirmed: true, recent }));
    expect(await screen.findByText("Waiting for host check")).toBeTruthy();
    expect(screen.getByText(/^Warning! Recent package updates/)).toBeTruthy();
    expect(screen.getByText("Rebooting the host now.")).toBeTruthy();
    expect(screen.queryByText(/starts at the next boot/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Reboot now" })).toBeNull();
    expect(screen.queryByRole("group", { name: /Reboot Alder now\?/ })).toBeNull();

    // Its files still name a kernel: only its word counts.
    await refresh(view());
    await waitFor(() => expect(screen.queryByText(/^Warning!/)).toBeNull());
  });

  it("shows whenever the host says one is needed, and hides when asked", async () => {
    show(view({ rebootRequired: true, facts: facts({ kernelWaiting: null }) }), warning());

    expect(await screen.findByText(/^Warning! Recent package updates/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide alert" }));
    expect(screen.queryByText(/^Warning!/)).toBeNull();
  });

  it("keeps the last reboot result across package checks", async () => {
    const checkedAt = Date.now() - 60_000;
    const refused = job({
      id: "reboot-now",
      action: "reboot",
      status: "failed",
      createdAt: checkedAt + 1,
      outcome: "Not rebooting: a Proxmox backup is running on this node.",
    });
    const older = job({
      id: "reboot-before",
      action: "reboot",
      status: "succeeded",
      createdAt: checkedAt - 1,
      outcome: "Rebooting the host now.",
    });
    show(view({ rebootRequired: true, checkedAt, recent: [refused, older] }), warning());
    expect(await screen.findByText("Not rebooting: a Proxmox backup is running on this node.")).toBeTruthy();
    cleanup();

    show(view({ rebootRequired: true, checkedAt, recent: [older] }), warning());
    expect(await screen.findByText(/^Warning! Recent package updates/)).toBeTruthy();
    expect(screen.getByText("Rebooting the host now.")).toBeTruthy();
  });

  it("says nothing while no reboot waits", async () => {
    const { fetch } = show(view({ facts: facts({ kernelWaiting: null }) }), warning());
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    expect(screen.queryByText(/^Warning!/)).toBeNull();
  });
});
