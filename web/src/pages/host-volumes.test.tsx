import { TEXT } from "../constants.js";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  apiPath,
  type HostView,
  type HostVolumesView,
  type JobView,
  type SessionView,
} from "../../../src/shared/api.js";
import type { VolumeLookAnswer, VolumeReport } from "../../../src/shared/volumes.js";
import { JOB_EXPIRED } from "../../../src/shared/constants.js";
import { JOB_REFRESH_MILLISECONDS, SESSION_QUERY_KEY } from "../constants.js";
import { HostVolumes, VolumesChip, VolumesHeading, VolumesLeftOffer } from "./host-volumes.js";

const session: SessionView = {
  user: { id: "u1", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "csrf",
  secondFactorDone: true,
};
const VOLUMES_URL = apiPath(API_ROUTES.hostVolumes, { hostId: "h1" });
const ACTIONS_URL = apiPath(API_ROUTES.hostActions, { hostId: "h1" });
const LOOK_URL = apiPath(API_ROUTES.hostVolumeLook, { hostId: "h1" });

const volume = (overrides: Partial<VolumeReport>): VolumeReport => ({
  name: "936121521c033724",
  driver: "local",
  sizeBytes: 0,
  createdAt: "2026-10-04T10:00:00Z",
  nameless: true,
  project: null,
  projectHere: false,
  own: false,
  ownedBy: null,
  members: [],
  ...overrides,
});
const VOLUMES = [
  volume({}),
  volume({ name: "charon_data", nameless: false, project: "charon", sizeBytes: 1_200_000_000 }),
  volume({ name: "old-backups", nameless: false }),
  volume({ name: "other-tool-cache", nameless: false, ownedBy: "Other Tool" }),
  volume({ name: "uncounted", sizeBytes: null }),
  volume({
    name: "quantum-data",
    nameless: false,
    members: [{ name: "quantum", running: false, destination: "/data" }],
  }),
  volume({
    name: "922ba92fe26f",
    sizeBytes: 239_500_000,
    members: [{ name: "handbrake", running: true, destination: "/output" }],
  }),
  volume({ name: "autoheal-guard-370", nameless: false, own: true }),
];
const host = { id: "h1", label: "OrionBx3", dryRun: false, containerAccess: true } as HostView;
const job = (overrides: Partial<JobView>) =>
  ({ id: "j1", status: "pending", outcome: null, output: null, ...overrides }) as JobView;

let view: HostVolumesView;
let look: VolumeLookAnswer;
let posts: { url: string; body: Record<string, unknown> }[];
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
  view = { volumes: VOLUMES, lastJob: null };
  look = { error: null, entries: [], partial: false };
  posts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      if (url === JOB_URL) return followed();
      if (url === LOOK_URL) return answer(look);
      if (init?.method === "POST") {
        posts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return answer(job({}));
      }
      return answer(url === VOLUMES_URL ? view : []);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const headed = (
  <>
    <VolumesHeading host={host} />
    <HostVolumes host={host} />
  </>
);

let client: QueryClient;
function show(element = headed) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(SESSION_QUERY_KEY, session);
  render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}
const ready = () => screen.findByRole("region", { name: /Volumes/ });
const row = (text: string) => screen.getByText(text).closest("tr")!;
// The question that waits for a yes, by what it asks.
const asked = (question: string) => screen.getByRole("group", { name: question });
const removal = (names: string[], evenWithData = false) => ({
  url: ACTIONS_URL,
  body: { action: "remove_volumes", volumeRemoval: { names, evenWithData } },
});

describe("a host's volumes", () => {
  it("says what each is, with a short name for a nameless one and the folder it serves", async () => {
    show();
    await ready();

    expect(within(row("936121521c03")).getByText("Left behind · empty, its container is gone")).toBeTruthy();
    expect(within(row("charon_data")).getByText("Left behind · its containers are gone")).toBeTruthy();
    expect(within(row("charon_data")).getByText("1.2 GB")).toBeTruthy();
    expect(within(row("old-backups")).getByText("Not used · has a name, so someone may want it")).toBeTruthy();
    expect(within(row("other-tool-cache")).getByText("Other Tool's · leave it to Other Tool")).toBeTruthy();
    expect(within(row("uncounted".slice(0, 12))).getByText("not counted yet")).toBeTruthy();
    expect(within(row("quantum-data")).getByText("Kept for a stopped container")).toBeTruthy();
    expect(within(row("922ba92fe26f")).getByText("/output")).toBeTruthy();
    expect(within(row("autoheal-guard-370")).getByText("Autoheal's own · its safety records")).toBeTruthy();
  });

  it("filters, each chip counting what it shows", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Autoheal's own 1" }));
    expect(screen.queryByText("charon_data")).toBeNull();
    expect(screen.getByText("autoheal-guard-370")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Not used 5" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "In use 2" })).toBeTruthy();
  });

  it("cleans up in one click only what is nameless and known to be empty, without a yes", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Clean up 1 empty" }));
    await waitFor(() => expect(posts).toEqual([removal(["936121521c033724"])]));
    expect(screen.queryByRole("group", { name: /^Remove/ })).toBeNull();
  });

  it("asks before removing data, saying how much, and only then says yes to the host", async () => {
    show();
    await ready();
    fireEvent.click(within(row("charon_data")).getByRole("button", { name: "Remove charon_data" }));

    // Under its own row, which is marked: what goes, whose it was and where, and that nothing brings it back.
    const question = asked("Remove volume charon_data?");
    expect(row("charon_data").nextElementSibling?.contains(question)).toBe(true);
    expect(row("charon_data").className).toContain("asked-first");
    expect(within(question).getByText("goes: its 1.2 GB")).toBeTruthy();
    expect(within(question).getByText("Compose: charon · on OrionBx3")).toBeTruthy();
    expect(within(question).getByRole("note").textContent).toBe("What it holds cannot be brought back.");
    expect(document.activeElement).toBe(within(question).getByRole("button", { name: "Cancel" }));
    expect(posts).toEqual([]);
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Remove volume charon_data?" })).toBeNull();
    expect(row("charon_data").className).not.toContain("asked-first");
    expect(posts).toEqual([]);

    fireEvent.click(within(row("charon_data")).getByRole("button", { name: "Remove charon_data" }));
    fireEvent.click(
      within(asked("Remove volume charon_data?")).getByRole("button", { name: "Remove volume and its data" }),
    );
    await waitFor(() => expect(posts).toEqual([removal(["charon_data"], true)]));
  });

  it("still offers a look inside from the question, which stays while the volume is read", async () => {
    look = {
      error: null,
      partial: false,
      entries: [{ path: "config.json", folder: false, sizeBytes: 1, modifiedAt: 1 }],
    };
    show();
    await ready();
    fireEvent.click(within(row("charon_data")).getByRole("button", { name: "Remove charon_data" }));
    fireEvent.click(within(asked("Remove volume charon_data?")).getByRole("button", { name: "Look inside" }));
    const files = await screen.findByRole("group", { name: "What the volume holds" });
    expect(within(files).getByText("config.json")).toBeTruthy();
    expect(asked("Remove volume charon_data?")).toBeTruthy();
    expect(posts).toEqual([]);
  });

  it("drops its question when a container is attached to the volume meanwhile", async () => {
    show();
    await ready();
    fireEvent.click(within(row("charon_data")).getByRole("button", { name: "Remove charon_data" }));
    asked("Remove volume charon_data?");
    view = {
      volumes: VOLUMES.map((each) =>
        each.name === "charon_data"
          ? { ...each, members: [{ name: "charon", running: true, destination: "/data" }] }
          : each,
      ),
      lastJob: null,
    };
    await client.invalidateQueries();
    await waitFor(() => expect(screen.queryByRole("group", { name: "Remove volume charon_data?" })).toBeNull());
    expect(posts).toEqual([]);
  });

  it("asks too about what was never counted, what has a name, and another tool's", async () => {
    show();
    await ready();
    const ask = (name: string, label: string) => {
      fireEvent.click(within(row(label)).getByRole("button", { name: `Remove ${name}` }));
      const question = asked(`Remove volume ${name}?`);
      const said = { text: question.textContent, yes: within(question).getAllByRole("button").at(-1)!.textContent };
      fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
      return said;
    };
    const uncounted = ask("uncounted", "uncounted");
    expect(uncounted.text).toContain("goes: what it holds, which has not been counted");
    expect(uncounted.text).toContain("What it holds cannot be brought back.");
    expect(uncounted.yes).toBe("Remove volume and its data");
    const emptyNamed = ask("old-backups", "old-backups");
    expect(emptyNamed.text).toContain("goes: the volume, which is empty");
    expect(emptyNamed.text).toContain("It is empty, but someone may want it.");
    expect(emptyNamed.yes).toBe("Remove volume");
    expect(ask("other-tool-cache", "other-tool-cache").text).toContain("Other Tool made it and may need it.");
    expect(posts).toEqual([]);
  });

  it("offers no bin where a container is attached, nor anything on Autoheal's own", async () => {
    show();
    await ready();
    const bin = (name: string, label = name) =>
      within(row(label)).queryByRole("button", { name: `Remove ${name}` }) as HTMLButtonElement | null;
    expect(bin("quantum-data")?.disabled).toBe(true);
    expect(bin("922ba92fe26f")?.disabled).toBe(true);
    expect(bin("autoheal-guard-370")).toBeNull();
    expect(within(row("autoheal-guard-370")).queryByRole("checkbox")).toBeNull();
    expect(within(row("autoheal-guard-370")).queryByRole("button", { name: /Look inside/ })).toBeNull();
    expect(within(row("other-tool-cache")).queryByRole("checkbox")).toBeNull();
    expect(within(row("quantum-data")).queryByRole("checkbox")).toBeNull();
  });

  it("brings the bar with a tick, asking only if something ticked is not known to be empty", async () => {
    show();
    await ready();
    fireEvent.click(screen.getByRole("checkbox", { name: "Tick 936121521c033724" }));
    const bar = screen.getByRole("group", { name: "Act on the ticked volumes" });
    expect(bar.classList.contains("action-bar")).toBe(true);
    expect(within(bar).getByText("all empty, no question")).toBeTruthy();

    fireEvent.click(screen.getByRole("checkbox", { name: "Tick charon_data" }));
    expect(within(bar).queryByText("all empty, no question")).toBeNull();
    fireEvent.click(within(bar).getByRole("button", { name: "Remove 2" }));
    // Asked under the bar that acts on them; no row is marked, and there is no single volume to look inside.
    const question = asked("Remove 2 volumes?");
    expect(bar.nextElementSibling).toBe(question);
    expect(document.querySelector("tr.asked-first")).toBeNull();
    expect(within(question).getByText("goes: 936121521c033724 and charon_data")).toBeTruthy();
    expect(within(question).getByText("goes: 1.2 GB in the 2 counted")).toBeTruthy();
    expect(within(question).getByText("on OrionBx3")).toBeTruthy();
    expect(within(question).queryByRole("button", { name: "Look inside" })).toBeNull();
    expect(posts).toEqual([]);
    fireEvent.keyDown(question, { key: "Escape" });
    expect(screen.queryByRole("group", { name: "Remove 2 volumes?" })).toBeNull();

    fireEvent.click(within(bar).getByRole("button", { name: "Remove 2" }));
    fireEvent.click(
      within(asked("Remove 2 volumes?")).getByRole("button", { name: "Remove 2 volumes and their data" }),
    );
    // The yes to their data is for the one shown with data: the one shown empty goes only if still empty.
    await waitFor(() =>
      expect(posts.map(({ body }) => body.volumeRemoval)).toEqual([
        { names: ["936121521c033724", "charon_data"], evenWithData: false, withData: ["charon_data"] },
      ]),
    );
  });

  it("agrees to an empty volume going as empty, never to whatever it holds by then", async () => {
    show();
    await ready();
    fireEvent.click(within(row("old-backups")).getByRole("button", { name: "Remove old-backups" }));
    fireEvent.click(within(asked("Remove volume old-backups?")).getByRole("button", { name: "Remove volume" }));
    await waitFor(() => expect(posts).toEqual([removal(["old-backups"])]));
  });

  it("says what is known of several and how many were never counted, apart: not counted is not nothing", async () => {
    show();
    await ready();
    for (const name of ["charon_data", "uncounted"])
      fireEvent.click(screen.getByRole("checkbox", { name: `Tick ${name}` }));
    const bar = screen.getByRole("group", { name: "Act on the ticked volumes" });
    fireEvent.click(within(bar).getByRole("button", { name: "Remove 2" }));
    const question = asked("Remove 2 volumes?");
    expect(within(question).getByText("goes: 1.2 GB in the one counted")).toBeTruthy();
    expect(within(question).getByText("goes: what 1 other holds, not counted")).toBeTruthy();
    expect(within(question).getByRole("note").textContent).toBe("What they hold cannot be brought back.");
  });

  it("opens one in place, and looks inside only when asked, one folder at a time", async () => {
    look = {
      error: null,
      partial: true,
      entries: [
        { path: "sessions", folder: true, sizeBytes: 0, modifiedAt: 1 },
        { path: "sessions/one", folder: false, sizeBytes: 2048, modifiedAt: 2 },
        { path: "config.json", folder: false, sizeBytes: 1024, modifiedAt: 3 },
      ],
    };
    show();
    await ready();
    fireEvent.click(within(row("922ba92fe26f")).getByRole("button", { name: "Open 922ba92fe26f" }));
    expect(screen.getByText("running")).toBeTruthy();
    expect(vi.mocked(fetch).mock.calls.some(([url]) => url === LOOK_URL)).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Look inside" }));
    const files = await screen.findByRole("group", { name: "What the volume holds" });
    expect(within(files).getByText("config.json")).toBeTruthy();
    expect(within(files).getByText(/only the first part was read/)).toBeTruthy();
    expect(within(files).queryByText("one")).toBeNull();

    fireEvent.click(within(files).getByRole("button", { name: "Open sessions" }));
    expect(within(files).getByText("one")).toBeTruthy();
    expect(within(files).queryByText("config.json")).toBeNull();
    fireEvent.click(within(files).getByRole("button", { name: "Up a folder" }));
    expect(within(files).getByText("config.json")).toBeTruthy();
  });

  describe("with nothing listed inside one", () => {
    const lookedInto = async () => {
      show();
      await ready();
      fireEvent.click(within(row("charon_data")).getByRole("button", { name: "Look inside charon_data" }));
    };

    it("says it is empty only when all of it was read", async () => {
      look = { error: null, entries: [], partial: false };
      await lookedInto();

      expect(await screen.findByText(TEXT.hostVolumes.lookEmpty)).toBeTruthy();
      expect(screen.queryByRole("button", { name: TEXT.hostVolumes.lookAgain })).toBeNull();
    });

    it("says it was not read, not that it is empty, when the read was cut short, and shows what a fresh look finds", async () => {
      look = { error: null, entries: [], partial: true };
      await lookedInto();

      expect(await screen.findByText(new RegExp(`^${TEXT.hostVolumes.lookNotRead}`))).toBeTruthy();
      expect(screen.queryByText(TEXT.hostVolumes.lookEmpty)).toBeNull();

      look = {
        error: null,
        partial: false,
        entries: [{ path: "db.sqlite", folder: false, sizeBytes: 4096, modifiedAt: 1 }],
      };
      fireEvent.click(screen.getByRole("button", { name: TEXT.hostVolumes.lookAgain }));
      expect(await screen.findByText("db.sqlite")).toBeTruthy();
      expect(screen.queryByText(new RegExp(`^${TEXT.hostVolumes.lookNotRead}`))).toBeNull();
    });
  });

  it("says why it could not look inside", async () => {
    look = { error: "Reaching inside containers and volumes is off in this host's .env.", entries: [], partial: false };
    show();
    await ready();
    fireEvent.click(within(row("charon_data")).getByRole("button", { name: "Look inside charon_data" }));
    expect(await screen.findByText(/off in this host's .env/)).toBeTruthy();
  });

  it("changes nothing on a host that only watches", async () => {
    show(
      <>
        <VolumesHeading host={host} />
        <HostVolumes host={{ ...host, dryRun: true }} />
      </>,
    );
    await screen.findByText("This host only watches, so its volumes can be seen but not changed.");
    expect(screen.queryByRole("button", { name: "New volume" })).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Clean up/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Remove / })).toBeNull();
  });

  it("says when its runner does not report them yet", async () => {
    view = { volumes: null, lastJob: null };
    show();
    expect(await screen.findByText(/does not report its volumes yet/)).toBeTruthy();
  });

  it("makes a new one with only its name to type, or on a share", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "New volume" }));
    const name = screen.getByRole("textbox", { name: "Name" });
    const create = screen.getByRole("button", { name: "Create" }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.change(name, { target: { value: "charon_data" } });
    expect(screen.getByText("A volume with that name is already here")).toBeTruthy();
    expect(create.disabled).toBe(true);
    fireEvent.change(name, { target: { value: "nas" } });
    expect(screen.getByText("Name is free")).toBeTruthy();
    expect(create.disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /NFS share/ }));
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "nas,uid=0" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Path" }), { target: { value: "/export" } });
    expect(screen.getByText(/Write an address like/)).toBeTruthy();
    expect(create.disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Address" }), { target: { value: "192.168.10.5" } });
    fireEvent.click(create);

    await waitFor(() =>
      expect(posts).toEqual([
        {
          url: ACTIONS_URL,
          body: {
            action: "create_volume",
            volume: { name: "nas", share: { kind: "nfs", address: "192.168.10.5", path: "/export" } },
          },
        },
      ]),
    );
  });
});

describe("a new volume, once it was asked for", () => {
  const askFor = async (name: string) => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "New volume" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(posts).toHaveLength(1));
  };
  const madeTitle = (name: string) => TEXT.hostVolumes.create.doneTitle(name, host.label);

  it("is not called made when the runner never took it, and can be asked for again by a person", async () => {
    foundAs({ status: "expired" });
    await askFor("nas");

    expect((await screen.findByRole("alert")).textContent).toBe(NEVER_TAKEN);
    expect(screen.queryByText(madeTitle("nas"))).toBeNull();
    expect(screen.queryByText(TEXT.hostVolumes.create.composeLine("nas"))).toBeNull();
    expect((screen.getByRole("button", { name: "Create" }) as HTMLButtonElement).disabled).toBe(false);
    expect(posts).toHaveLength(1);
  });

  it("names the volume that was sent, whatever is typed while the host makes it", async () => {
    await askFor("nas");
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "nas-two" } });
    view = { volumes: VOLUMES, lastJob: job({ id: "j2", status: "succeeded", outcome: "Removed 1 volume." }) };
    foundAs({ status: "succeeded", outcome: "Made the volume nas." });

    expect(await screen.findByRole("heading", { name: madeTitle("nas") }, { timeout: FOLLOWED })).toBeTruthy();
    expect(screen.getByText(TEXT.hostVolumes.create.composeLine("nas"))).toBeTruthy();
    expect(screen.queryByText(/nas-two/)).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it("says it does not know when the job cannot be looked at again, and offers no second Create", async () => {
    notFoundAgain();
    await askFor("nas");

    expect(await screen.findByText(TEXT.actions.lost)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create" })).toBeNull();
    expect(posts).toHaveLength(1);
  });
});

describe("a removal of volumes, told by its own job", () => {
  const cleanedUp = async () => {
    show();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: /^Clean up/ }));
    return (await screen.findByRole("alert")).textContent;
  };

  it("says why it failed, though the host's newest job is another that went well", async () => {
    view = { volumes: VOLUMES, lastJob: job({ id: "j2", status: "succeeded", outcome: "Made the volume nas." }) };
    foundAs({ status: "failed", outcome: "Could not remove the volume: it is in use." });

    expect(await cleanedUp()).toBe("Could not remove the volume: it is in use.");
    expect(screen.queryByText("Made the volume nas.")).toBeNull();
    expect(posts).toHaveLength(1);
  });

  it("says one the runner never took changed nothing", async () => {
    foundAs({ status: "expired" });

    expect(await cleanedUp()).toBe(NEVER_TAKEN);
    expect(posts).toHaveLength(1);
  });
});

describe("the button beside the containers' filters", () => {
  const chip = (onOpen = vi.fn()) => <VolumesChip hostId="h1" active={false} onOpen={onOpen} />;

  it("counts only what is truly empty, and opens on it", async () => {
    const onOpen = vi.fn();
    show(chip(onOpen));
    fireEvent.click(await screen.findByRole("button", { name: "Volumes 1 empty" }));
    expect(onOpen).toHaveBeenCalledWith(true);
  });

  it("counts them all when none is empty", async () => {
    view = { volumes: [volume({ sizeBytes: 5 })], lastJob: null };
    const onOpen = vi.fn();
    show(chip(onOpen));
    fireEvent.click(await screen.findByRole("button", { name: "Volumes 1" }));
    expect(onOpen).toHaveBeenCalledWith(false);
  });
});

describe("opened from the button", () => {
  it("goes straight to what is not used when asked", async () => {
    show(<HostVolumes host={host} leftAsked={1} />);
    const chosen = await screen.findByRole("button", { name: /^Not used/ });
    expect(chosen.getAttribute("aria-pressed")).toBe("true");
  });

  it("shows only what Find holds, and says when that is nothing", async () => {
    show(<HostVolumes host={host} find="no such volume" />);
    expect(await screen.findByText(TEXT.hostVolumes.nothingFound)).toBeTruthy();
  });
});

describe("the offer after removing containers", () => {
  it("removes only what is empty in one click, and points to the rest with its size", async () => {
    show(<VolumesLeftOffer hostId="h1" projects={["charon"]} names={["936121521c033724"]} onLook={vi.fn()} />);

    expect(await screen.findByText("They left 2 volumes behind: 1 empty, and charon_data, 1.2 GB.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove the empty one" }));

    await waitFor(() => expect(posts).toEqual([removal(["936121521c033724"])]));
    expect(screen.getByRole("button", { name: "Look at the other" })).toBeTruthy();
  });

  it("says nothing of volumes those containers never used, and goes away when kept", async () => {
    show(<VolumesLeftOffer hostId="h1" projects={["other"]} names={[]} onLook={vi.fn()} />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    expect(screen.queryByText(/They left/)).toBeNull();
    cleanup();
    show(<VolumesLeftOffer hostId="h1" projects={["charon"]} names={[]} onLook={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Keep it" }));
    expect(screen.queryByText(/They left/)).toBeNull();
    expect(posts).toEqual([]);
  });
});
