import { TEXT } from "../constants.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  apiPath,
  type ContainerView,
  type HostNetworksView,
  type HostView,
  type JobView,
  type SessionView,
} from "../../../src/shared/api.js";
import type { NetworkReport } from "../../../src/shared/networks.js";
import { JOB_EXPIRED } from "../../../src/shared/constants.js";
import { JOB_REFRESH_MILLISECONDS, SESSION_QUERY_KEY } from "../constants.js";
import { HostNetworks, LeftBehindOffer, NetworksChip, NetworksHeading } from "./host-networks.js";

const session: SessionView = {
  user: { id: "u1", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "csrf",
  secondFactorDone: true,
};
const NETWORKS_URL = apiPath(API_ROUTES.hostNetworks, { hostId: "h1" });
const ACTIONS_URL = apiPath(API_ROUTES.hostActions, { hostId: "h1" });

const network = (overrides: Partial<NetworkReport>): NetworkReport => ({
  name: "wyrmrss_default",
  driver: "bridge",
  subnet: "192.168.96.0/20",
  gateway: "192.168.96.1",
  internal: false,
  project: "wyrmrss",
  projectHere: false,
  own: false,
  members: [],
  ...overrides,
});
const running = (name: string) => ({ name, running: true, address: "192.168.16.7" });
const NETWORKS = [
  network({ name: "npm", project: null, subnet: "192.168.16.0/20", members: [running("radicale")] }),
  network({}),
  network({ name: "by-hand", project: null }),
  network({ name: "linkwarden_default", project: "linkwarden", projectHere: true }),
  network({ name: "autoheal-runner_default", members: [{ name: "autoheal", running: false, address: "" }] }),
  network({ name: "autoheal_default", own: true, members: [running("autoheal-self")] }),
  network({ name: "bridge", project: null }),
];
const host = {
  id: "h1",
  label: "OrionBx3",
  dryRun: false,
  containerAccess: true,
} as HostView;
const job = (overrides: Partial<JobView>) =>
  ({ id: "j1", status: "pending", outcome: null, output: null, ...overrides }) as JobView;

let view: HostNetworksView;
let posts: { url: string; body: Record<string, unknown> }[];
// What the next requests sent are answered with, in turn, before the usual accepted job.
let postAnswers: (() => Response)[];
// The accepted job as it is found when looked at again by its id: still on its way, unless a test says otherwise.
const JOB_URL = apiPath(API_ROUTES.job, { jobId: "j1" });
let followed: () => Response;
const foundAs = (overrides: Partial<JobView>) => {
  followed = () => new Response(JSON.stringify(job(overrides)), { status: 200 });
};
const notFoundAgain = () => {
  followed = () => new Response(JSON.stringify({ error: "internal" }), { status: 500 });
};
// Long enough for the job to have been looked at again.
const FOLLOWED = 3 * JOB_REFRESH_MILLISECONDS;
const NEVER_TAKEN = `${JOB_EXPIRED} ${TEXT.actions.neverTaken}`;

beforeEach(() => {
  foundAs({});
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.open = true;
  };
  view = { networks: NETWORKS, lastJob: null };
  posts = [];
  postAnswers = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url === JOB_URL) return followed();
      if (init?.method === "POST") {
        posts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return postAnswers.shift()?.() ?? answer(job({}));
      }
      if (url === NETWORKS_URL) return answer(view);
      const containers = [
        { name: "radarr", handsOff: null },
        { name: "radicale", handsOff: null },
      ] as ContainerView[];
      return answer(url.startsWith(API_ROUTES.containers) ? containers : []);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const headed = (
  <>
    <NetworksHeading host={host} />
    <HostNetworks host={host} />
  </>
);

let client: QueryClient;
function show(element = headed) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(SESSION_QUERY_KEY, session);
  render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}
const row = (name: string) => screen.getByText(name).closest("tr")!;
// The question that waits for a yes, by what it asks.
const asked = (question: string) => screen.getByRole("group", { name: question });
const removal = (names: string[], evenIfStoppedNeedIt = false) => ({
  url: ACTIONS_URL,
  body: { action: "remove_networks", removal: { names, evenIfStoppedNeedIt } },
});

describe("a host's networks", () => {
  it("lists what needs a person first, and says what each is", async () => {
    show();
    await screen.findByRole("region", { name: /Networks/ });

    const names = screen
      .getAllByRole("row")
      .slice(1)
      .map((each) => each.querySelector("td.mono")?.textContent);
    expect(names).toEqual([
      "wyrmrss_default",
      "by-hand",
      "linkwarden_default",
      "autoheal-runner_default",
      "npm",
      "autoheal_default",
      "bridge",
    ]);
    expect(within(row("wyrmrss_default")).getByText("Left behind · its containers are gone")).toBeTruthy();
    expect(within(row("by-hand")).getByText("Empty · nothing asks for it")).toBeTruthy();
    expect(within(row("linkwarden_default")).getByText("Empty · linkwarden is still here")).toBeTruthy();
    expect(within(row("autoheal-runner_default")).getByText("Kept for a stopped container")).toBeTruthy();
    expect(within(row("autoheal-runner_default")).getByText("autoheal · stopped")).toBeTruthy();
    expect(within(row("npm")).getByText("In use · 1")).toBeTruthy();
    expect(within(row("bridge")).getByText("Docker's own")).toBeTruthy();
    expect(within(row("autoheal_default")).getByText("Autoheal's own")).toBeTruthy();
  });

  it("filters, each chip counting what it shows", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Not used 3" }));
    expect(screen.queryByText("npm")).toBeNull();
    expect(screen.getByText("wyrmrss_default")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Docker's own 1" }));
    expect(screen.queryByText("wyrmrss_default")).toBeNull();
    expect(screen.getByText("bridge")).toBeTruthy();
    expect(screen.getByRole("button", { name: "In use 3" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "All 7" })).toBeTruthy();
  });

  it("cleans up what was left behind once it is said yes to, naming each, and leaves what an app still here made", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Clean up 2 left behind" }));
    const question = asked("Remove 2 networks?");
    expect(within(question).getByText("goes: wyrmrss_default and by-hand")).toBeTruthy();
    expect(within(question).getByText("on OrionBx3")).toBeTruthy();
    expect(within(question).getByText("nothing is on them")).toBeTruthy();
    expect(document.activeElement).toBe(within(question).getByRole("button", { name: "Cancel" }));
    expect(posts).toEqual([]);
    fireEvent.click(within(question).getByRole("button", { name: "Remove 2 networks" }));
    await waitFor(() => expect(posts).toEqual([removal(["wyrmrss_default", "by-hand"])]));
    expect(screen.queryByRole("group", { name: "Remove 2 networks?" })).toBeNull();
  });

  it("brings the bar with a tick, and only what can go has a tick", async () => {
    show();
    await screen.findByRole("region", { name: /Networks/ });
    expect(screen.queryByRole("group", { name: "Act on the ticked networks" })).toBeNull();
    expect(within(row("npm")).queryByRole("checkbox")).toBeNull();
    expect(within(row("bridge")).queryByRole("checkbox")).toBeNull();
    expect(within(row("autoheal-runner_default")).queryByRole("checkbox")).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Tick wyrmrss_default" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Tick linkwarden_default" }));
    const bar = screen.getByRole("group", { name: "Act on the ticked networks" });
    expect(bar.classList.contains("action-bar")).toBe(true);
    fireEvent.click(within(bar).getByRole("button", { name: "Remove 2" }));
    // Asked under the bar that acts on them; no row is marked.
    const question = asked("Remove 2 networks?");
    expect(bar.nextElementSibling).toBe(question);
    expect(document.querySelector("tr.asked-first")).toBeNull();
    expect(posts).toEqual([]);
    fireEvent.keyDown(question, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Remove 2 networks?" })).toBeNull();
    expect(posts).toEqual([]);

    fireEvent.click(within(bar).getByRole("button", { name: "Remove 2" }));
    fireEvent.click(within(asked("Remove 2 networks?")).getByRole("button", { name: "Remove 2 networks" }));
    await waitFor(() => expect(posts).toEqual([removal(["wyrmrss_default", "linkwarden_default"])]));
  });

  it("asks first about one a stopped container needs, and offers no bin where something runs or is locked", async () => {
    show();
    await screen.findByRole("region", { name: /Networks/ });
    const bin = (name: string) =>
      within(row(name)).queryByRole("button", { name: `Remove ${name}` }) as HTMLButtonElement | null;
    expect(bin("npm")?.disabled).toBe(true);
    expect(bin("bridge")).toBeNull();
    expect(bin("autoheal_default")).toBeNull();

    fireEvent.click(bin("autoheal-runner_default")!);
    // Under its own row, with what its going would cost beside the two answers.
    const question = asked("Remove network autoheal-runner_default?");
    expect(row("autoheal-runner_default").nextElementSibling?.contains(question)).toBe(true);
    expect(row("autoheal-runner_default").className).toContain("asked-first");
    expect(within(question).getByRole("note").textContent).toBe("autoheal would not start again without it.");
    expect(within(question).queryByText("nothing is on it")).toBeNull();
    expect(posts).toEqual([]);
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Remove network autoheal-runner_default?" })).toBeNull();
    expect(row("autoheal-runner_default").className).not.toContain("asked-first");

    fireEvent.click(bin("autoheal-runner_default")!);
    fireEvent.click(
      within(asked("Remove network autoheal-runner_default?")).getByRole("button", { name: "Remove network" }),
    );
    await waitFor(() => expect(posts).toEqual([removal(["autoheal-runner_default"], true)]));
  });

  it("asks under an empty one's row too, saying what it is, and removes it on a yes", async () => {
    show();
    await screen.findByRole("region", { name: /Networks/ });
    fireEvent.click(within(row("by-hand")).getByRole("button", { name: "Remove by-hand" }));
    const question = asked("Remove network by-hand?");
    expect(row("by-hand").nextElementSibling?.contains(question)).toBe(true);
    expect(within(question).getByText("goes: the network")).toBeTruthy();
    expect(within(question).getByText("nothing is on it")).toBeTruthy();
    expect(within(question).queryByRole("note")).toBeNull();
    expect(posts).toEqual([]);
    fireEvent.click(within(question).getByRole("button", { name: "Remove network" }));
    await waitFor(() => expect(posts).toEqual([removal(["by-hand"])]));
  });

  it("drops its question when something starts running on the network meanwhile", async () => {
    show();
    await screen.findByRole("region", { name: /Networks/ });
    fireEvent.click(within(row("by-hand")).getByRole("button", { name: "Remove by-hand" }));
    asked("Remove network by-hand?");
    view = {
      networks: NETWORKS.map((each) => (each.name === "by-hand" ? { ...each, members: [running("radarr")] } : each)),
      lastJob: null,
    };
    await client.invalidateQueries();
    await waitFor(() => expect(screen.queryByRole("group", { name: "Remove network by-hand?" })).toBeNull());
    expect(posts).toEqual([]);
  });

  it("opens one in place, moving containers on and off it live", async () => {
    show();
    await screen.findByRole("region", { name: /Networks/ });
    fireEvent.click(within(row("npm")).getByRole("button", { name: "Open npm" }));

    expect(screen.getByText("only on this one")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "radarr" }));
    fireEvent.click(screen.getByRole("button", { name: "Add 1" }));
    const joined = { name: "npm", joined: true };
    await waitFor(() => expect(posts.map(({ body }) => body)).toEqual([joined]));
    expect(posts[0]!.url).toBe(apiPath(API_ROUTES.containerNetwork, { hostId: "h1", containerName: "radarr" }));

    // Taking one off waits for a yes. This is radicale's only network, said beside the two answers.
    fireEvent.click(screen.getByRole("button", { name: "Take off" }));
    const question = asked("Disconnect radicale from npm?");
    expect(within(question).getByRole("note").textContent).toContain("radicale's only network");
    expect(question.className).toContain("ask-band-warning");
    expect(posts).toHaveLength(1);
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Disconnect radicale from npm?" })).toBeNull();
    expect(posts).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Take off" }));
    fireEvent.click(within(asked("Disconnect radicale from npm?")).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(posts.at(-1)?.body).toEqual({ name: "npm", joined: false }));
    expect(posts.at(-1)?.url).toBe(apiPath(API_ROUTES.containerNetwork, { hostId: "h1", containerName: "radicale" }));
  });

  it("says which networks a container stays on when it is taken off one of several", async () => {
    view = {
      networks: [
        network({ name: "npm", project: null, members: [running("radicale")] }),
        network({ name: "media", project: null, members: [running("radicale")] }),
      ],
      lastJob: null,
    };
    show();
    await screen.findByRole("region", { name: /Networks/ });
    fireEvent.click(within(row("npm")).getByRole("button", { name: "Open npm" }));
    fireEvent.click(screen.getByRole("button", { name: "Take off" }));
    const question = asked("Disconnect radicale from npm?");
    expect(within(question).getByText("stays on: media")).toBeTruthy();
    expect(within(question).queryByRole("note")).toBeNull();
  });

  it("changes nothing for one who may not, or on a host that only watches", async () => {
    show(
      <>
        <NetworksHeading host={host} />
        <HostNetworks host={{ ...host, dryRun: true }} />
      </>,
    );
    await screen.findByText("This host only watches, so its networks can be seen but not changed.");
    expect(screen.queryByRole("button", { name: "New network" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Clean up/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });

  it("says when its runner does not report them yet", async () => {
    view = { networks: null, lastJob: null };
    show();
    expect(await screen.findByText(/does not report its networks yet/)).toBeTruthy();
  });

  it("makes a new one, with only its name to type", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "New network" }));
    const create = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "npm" } });
    expect(screen.getByText("A network with that name is already here")).toBeTruthy();
    expect(create.disabled).toBe(true);

    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "media" } });
    expect(screen.getByText("Name is free")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "radarr" }));
    fireEvent.click(create);

    await waitFor(() =>
      expect(posts).toEqual([
        {
          url: ACTIONS_URL,
          body: {
            action: "create_network",
            network: {
              name: "media",
              driver: "bridge",
              internal: false,
              subnet: null,
              parent: null,
              containers: ["radarr"],
            },
          },
        },
      ]),
    );
  });

  it("checks addresses a person writes against what is there", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "New network" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "media" } });
    fireEvent.click(within(screen.getByRole("group", { name: "Addresses" })).getByRole("button", { name: "Other…" }));
    const range = screen.getByRole("textbox", { name: "Range" });
    const create = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;

    fireEvent.change(range, { target: { value: "nonsense" } });
    expect(screen.getByText("Write addresses like 172.40.0.0/16")).toBeTruthy();
    fireEvent.change(range, { target: { value: "192.168.16.0/24" } });
    expect(screen.getByText("Those addresses clash with npm")).toBeTruthy();
    expect(create.disabled).toBe(true);
    fireEvent.change(range, { target: { value: "172.40.0.0/16" } });
    expect(screen.getByText("Addresses do not clash with its other networks")).toBeTruthy();
    expect(create.disabled).toBe(false);
  });

  it("shows Docker's words when a removal fails, with the way to the network", async () => {
    // The host's newest job is by now another one, which went well: the removal is still told by its own.
    view = { networks: NETWORKS, lastJob: job({ id: "j2", status: "succeeded", outcome: "Made the network media." }) };
    foundAs({ status: "failed", outcome: "Could not remove npm. active endpoints" });
    show();
    await screen.findByRole("region", { name: /Networks/ });
    fireEvent.click(within(row("by-hand")).getByRole("button", { name: "Remove by-hand" }));
    fireEvent.click(within(asked("Remove network by-hand?")).getByRole("button", { name: "Remove network" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Could not remove npm. active endpoints");
    expect(screen.queryByText("Made the network media.")).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it("says a removal the runner never took changed nothing, and one it can no longer look at is not known", async () => {
    foundAs({ status: "expired" });
    show();
    await screen.findByRole("region", { name: /Networks/ });
    fireEvent.click(within(row("by-hand")).getByRole("button", { name: "Remove by-hand" }));
    fireEvent.click(within(asked("Remove network by-hand?")).getByRole("button", { name: "Remove network" }));
    expect((await screen.findByRole("alert")).textContent).toBe(NEVER_TAKEN);

    notFoundAgain();
    fireEvent.click(within(row("by-hand")).getByRole("button", { name: "Remove by-hand" }));
    fireEvent.click(within(asked("Remove network by-hand?")).getByRole("button", { name: "Remove network" }));
    expect(await screen.findByText(TEXT.actions.lost)).toBeTruthy();
    // Each was asked once, by a person: nothing was sent again on its own.
    expect(posts).toHaveLength(2);
  });

  describe("a new one, once it was asked for", () => {
    const askFor = async (name: string) => {
      show();
      fireEvent.click(await screen.findByRole("button", { name: "New network" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: name } });
      fireEvent.click(screen.getByRole("button", { name: "Create" }));
      await waitFor(() => expect(posts).toHaveLength(1));
    };
    const madeTitle = (name: string) => TEXT.hostNetworks.create.doneTitle(name, host.label);

    it("is not called made when the runner never took it, and can be asked for again by a person", async () => {
      foundAs({ status: "expired" });
      await askFor("media");

      expect((await screen.findByRole("alert")).textContent).toBe(NEVER_TAKEN);
      expect(screen.queryByText(madeTitle("media"))).toBeNull();
      expect(screen.queryByText(TEXT.hostNetworks.create.composeLine("media"))).toBeNull();
      expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false);
      expect(posts).toHaveLength(1);
    });

    it("names the network that was sent, whatever is typed while the host makes it", async () => {
      await askFor("media");
      fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "media-two" } });
      // Another job is the host's newest by the time this one ends.
      view = { networks: NETWORKS, lastJob: job({ id: "j2", status: "succeeded", outcome: "Removed by-hand." }) };
      foundAs({ status: "succeeded", outcome: "Made the network media.", output: "172.30.0.0/16" });

      expect(await screen.findByRole("heading", { name: madeTitle("media") }, { timeout: FOLLOWED })).toBeTruthy();
      expect(screen.getByText(TEXT.hostNetworks.create.composeLine("media"))).toBeTruthy();
      expect(screen.queryByText(/media-two/)).toBeNull();
      expect(posts).toHaveLength(1);
    });

    it("says it does not know when the job cannot be looked at again, and offers no second Create", async () => {
      notFoundAgain();
      await askFor("media");

      expect(await screen.findByText(TEXT.actions.lost)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Create" })).toBeNull();
      expect(screen.queryByText(madeTitle("media"))).toBeNull();
      expect(posts).toHaveLength(1);
    });
  });
});

describe("the button beside the containers' filters", () => {
  const chip = (onOpen = vi.fn()) => <NetworksChip hostId="h1" active={false} onOpen={onOpen} />;

  it("says what was left behind, and opens on it", async () => {
    const onOpen = vi.fn();
    show(chip(onOpen));
    fireEvent.click(await screen.findByRole("button", { name: "Networks 2 left behind" }));
    expect(onOpen).toHaveBeenCalledWith(true);
  });

  it("counts them when nothing was left behind", async () => {
    view = { networks: [network({ project: "x", projectHere: true })], lastJob: null };
    const onOpen = vi.fn();
    show(chip(onOpen));
    fireEvent.click(await screen.findByRole("button", { name: "Networks 1" }));
    expect(onOpen).toHaveBeenCalledWith(false);
  });
});

describe("opened from the button", () => {
  it("goes straight to what was left behind when asked", async () => {
    show(<HostNetworks host={host} leftAsked={1} />);
    const chosen = await screen.findByRole("button", { name: /^Not used/ });
    expect(chosen.getAttribute("aria-pressed")).toBe("true");
  });

  it("shows only what Find holds, and says when that is nothing", async () => {
    show(<HostNetworks host={host} find="no such network" />);
    expect(await screen.findByText(TEXT.hostNetworks.nothingFound)).toBeTruthy();
  });
});

describe("the offer after removing an app's containers", () => {
  it("names only what those containers' projects left, and removes it in one more click", async () => {
    view = { networks: [network({}), network({ name: "other_default", project: "other" })], lastJob: null };
    show(<LeftBehindOffer hostId="h1" projects={["wyrmrss"]} />);
    expect(await screen.findByText("They left a network behind: wyrmrss_default.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove it too" }));
    await waitFor(() => expect(posts).toEqual([removal(["wyrmrss_default"])]));
    expect(screen.queryByText(/They left/)).toBeNull();
  });

  // FIX-265: a removal refused, or answered by no readable reply, leaves the offer with the reason, to try again.
  it.each([
    ["refused", () => new Response(JSON.stringify({ error: "host_revoked" }), { status: 409 })],
    ["answered with a page", () => new Response("<html>bad gateway</html>", { status: 502 })],
  ])("stays, saying why, when the removal is %s, and removes on a second try", async (_how, answer) => {
    view = { networks: [network({})], lastJob: null };
    postAnswers = [answer];
    show(<LeftBehindOffer hostId="h1" projects={["wyrmrss"]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Remove it too" }));

    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("They left a network behind: wyrmrss_default.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Keep it" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove it too" }));
    await waitFor(() => expect(screen.queryByText(/They left/)).toBeNull());
    expect(posts).toEqual([removal(["wyrmrss_default"]), removal(["wyrmrss_default"])]);
  });

  it("goes away when kept", async () => {
    show(<LeftBehindOffer hostId="h1" projects={["wyrmrss"]} />);
    fireEvent.click(await screen.findByRole("button", { name: "Keep it" }));
    expect(screen.queryByText(/They left/)).toBeNull();
    expect(posts).toEqual([]);
  });
});
