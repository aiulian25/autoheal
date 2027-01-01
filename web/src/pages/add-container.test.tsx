import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostView, JobView } from "../../../src/shared/api.js";
import { API_ROUTES, apiPath } from "../../../src/shared/api.js";
import { draftOf, type InstallAnswer, type InstallCheck } from "../../../src/shared/install.js";
import type { HostProfile } from "../../../src/shared/protocol.js";
import { AddContainer } from "./add-container.js";

const profile: HostProfile = {
  containers: 36,
  user: { value: "1000:1000", uses: 9, of: 9 },
  timeZone: { value: "Europe/Lisbon", uses: 10, of: 10 },
  restartPolicy: { value: "unless-stopped", uses: 31, of: 36 },
  composeFolder: { path: "/home/me/docker", projects: 25, of: 25 },
  mountsBesideCompose: 41,
  places: [],
  networks: [{ name: "npm", containers: 17 }],
  proxies: [{ kind: "Nginx Proxy Manager", container: "npm", network: "npm" }],
  databases: { common: "postgres:16", ownToAnApp: 2, standingAlone: 0 },
};
const host = { id: "h1", label: "OrionBx3", health: { address: "192.168.10.178" } } as HostView;
const DRAFT = apiPath(API_ROUTES.hostInstallDraft, { hostId: "h1" });
const CHECK = apiPath(API_ROUTES.hostInstallCheck, { hostId: "h1" });
const INSTALL = apiPath(API_ROUTES.hostInstall, { hostId: "h1" });
const okChecks = [
  { key: "image", ok: true, detail: "Image found for this machine" },
  { key: "name", ok: true, detail: "Name is free" },
] as const;
const draft = draftOf(
  "ghcr.io/dev/new:1",
  {
    ports: [3000],
    volumes: ["/data"],
    environment: [
      { name: "PUID", value: "" },
      { name: "API_TOKEN", value: "" },
    ],
    user: "",
  },
  profile,
);
const job = (overrides: Partial<JobView> = {}) =>
  ({
    id: "j1",
    action: "install",
    containerName: "new",
    status: "pending",
    outcome: null,
    output: null,
    progress: null,
    createdAt: 1,
    completedAt: null,
    requestedBy: "admin",
    ...overrides,
  }) as JobView;

// Long enough for an answer that was let go to have been drawn, had it been taken.
const LATE_ANSWER_WOULD_SHOW_MILLISECONDS = 50;

let answers: Record<string, unknown>;
let sent: { url: string; body: unknown }[];
let jobs: JobView[];
// A job by its id, the host's jobs, or what else was asked.
const answerTo = (url: string) => {
  const byId = /^\/api\/jobs\/([^/?]+)$/.exec(url);
  if (byId !== null) return jobs.find((each) => each.id === byId[1]);
  if (url.startsWith("/api/jobs")) return jobs;
  return answers[url] ?? [];
};

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.open = false;
  };
  sent = [];
  jobs = [job()];
  answers = {
    [DRAFT]: { error: null, draft, checks: [...okChecks] } satisfies InstallAnswer,
    [CHECK]: { error: null, draft: null, checks: [...okChecks] } satisfies InstallAnswer,
    [INSTALL]: job(),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST" || init?.method === "PUT") sent.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(answerTo(url)), { headers: { "content-type": "application/json" } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <AddContainer host={host} />
    </QueryClientProvider>,
  );
const open = () => fireEvent.click(screen.getByRole("button", { name: "Add a container" }));
const type = (text: string) =>
  fireEvent.change(screen.getByRole("textbox", { name: "An app or an image" }), { target: { value: text } });
const toReady = async () => {
  show();
  open();
  type("ghcr.io/dev/new:1");
  fireEvent.click(screen.getByRole("button", { name: /ghcr\.io\/dev\/new:1/ }));
  await screen.findByRole("button", { name: "Install" });
};

it("warns before installing with a runner behind Autoheal, and only then", async () => {
  answers[API_ROUTES.settings] = { version: "2.0.0+new" };
  const showFor = (runner: Partial<HostView>) => {
    cleanup();
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <AddContainer host={{ ...host, ...runner }} />
      </QueryClientProvider>,
    );
    open();
  };
  const warning = "Update this host's runner first";
  showFor({ runnerVersion: "2.0.0+old" });
  expect(await screen.findByText(new RegExp(warning))).toBeTruthy();
  showFor({ runnerVersion: "2.0.0+new" });
  await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
  expect(screen.queryByText(new RegExp(warning))).toBeNull();
  showFor({ runnerVersion: "2.0.0", kind: "ssh" });
  await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
  expect(screen.queryByText(new RegExp(warning))).toBeNull();
});

it("opens on one box, with nothing to browse", () => {
  show();
  open();
  expect(screen.getByRole("textbox", { name: "An app or an image" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Mealie/ })).toBeNull();
});

it("closes from its corner, leaving the next opening empty", () => {
  show();
  open();
  const box = screen.getByRole("textbox");
  fireEvent.change(box, { target: { value: "https://github.com/some/project" } });

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("textbox")).toBeNull();

  open();
  expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
});

it("finds an app by name, and asks for a recipe by its id", async () => {
  show();
  open();
  type("meal");
  fireEvent.click(screen.getByRole("button", { name: /Mealie/ }));
  await waitFor(() => expect(sent[0]).toEqual({ url: DRAFT, body: { recipe: "mealie" } }));
});

it("takes a project's address as one, reading its page, and shows what it left out", async () => {
  answers[DRAFT] = {
    error: null,
    draft: {
      ...draft,
      spec: { ...draft.spec, environment: [...draft.spec.environment, { name: "DB_NAME", value: "/app/data/x.db" }] },
      project: {
        address: "https://github.com/0xfurai/peekaping",
        settings: ["DB_NAME"],
        leftOut: ["privileged mode"],
      },
    },
    checks: [...okChecks],
  } satisfies InstallAnswer;
  show();
  open();
  type("https://github.com/0xfurai/peekaping");
  fireEvent.click(screen.getByRole("button", { name: /Read this project's page/ }));
  await waitFor(() =>
    expect(sent[0]).toEqual({ url: DRAFT, body: { project: "https://github.com/0xfurai/peekaping" } }),
  );
  expect(await screen.findByText("DB_NAME=/app/data/x.db")).toBeTruthy();
  expect(screen.getByText("from its README")).toBeTruthy();
  expect(screen.getByText(/asks for privileged mode\. Left out/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "https://github.com/0xfurai/peekaping" })).toBeTruthy();
});

it("says what to do when nothing matches, and what stopped an image", async () => {
  show();
  open();
  type("nothing like this");
  expect(screen.getByText(/Paste its image name/)).toBeTruthy();
  answers[DRAFT] = { error: "no version for arm64", draft: null, checks: [] };
  type("a/b:1");
  fireEvent.click(screen.getByRole("button", { name: /a\/b:1/ }));
  expect(await screen.findByText("no version for arm64")).toBeTruthy();
});

it("shows everything filled in, saying why, with nothing asked", async () => {
  await toReady();
  expect(screen.getByRole("button", { name: /^\/home\/me\/docker\/new/ }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("25 apps here")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^1000:1000/ }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("like your other 9")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^npm, Nginx Proxy Manager/ }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("new:3000")).toBeTruthy();
  expect(screen.getByText("your proxy: Nginx Proxy Manager")).toBeTruthy();
  expect(screen.getByText("1 generated, kept in .env")).toBeTruthy();
  expect(screen.getByText(/Image found/)).toBeTruthy();
});

it("shows every option, selects one with a click, and takes several networks", async () => {
  answers[DRAFT] = {
    error: null,
    draft: {
      ...draft,
      networks: ["npm", "cloudflare"],
      networkCounts: { npm: 11, cloudflare: 2 },
      proxies: [
        { kind: "Nginx Proxy Manager", network: "npm" },
        { kind: "Cloudflare Tunnel", network: "cloudflare" },
      ],
    },
    checks: [...okChecks],
  } satisfies InstallAnswer;
  await toReady();
  const pressed = (name: RegExp) => screen.getByRole("button", { name }).getAttribute("aria-pressed");
  expect(pressed(/^npm, Nginx Proxy Manager/)).toBe("true");
  expect(pressed(/^cloudflare, Cloudflare Tunnel/)).toBe("false");
  expect(screen.getByText("your proxy: Nginx Proxy Manager")).toBeTruthy();
  // Said to take more than one, each with a tick box; a one-of row such as Restart has none.
  expect(screen.getByText("one or more")).toBeTruthy();
  const networks = screen.getByRole("group", { name: "Network" });
  expect(networks.querySelectorAll("svg.icon")).toHaveLength(within(networks).getAllByRole("button").length);
  expect(screen.getByRole("group", { name: "Restart" }).querySelectorAll("svg.icon")).toHaveLength(0);

  fireEvent.click(screen.getByRole("button", { name: /^cloudflare, Cloudflare Tunnel/ }));
  expect(pressed(/^npm, Nginx Proxy Manager/)).toBe("true");
  expect(pressed(/^cloudflare, Cloudflare Tunnel/)).toBe("true");
  await waitFor(() =>
    expect((sent.at(-1)?.body as { spec: { networks: string[] } }).spec.networks).toEqual(["npm", "cloudflare"]),
  );

  fireEvent.click(screen.getByRole("button", { name: /^npm, Nginx Proxy Manager/ }));
  expect(pressed(/^npm, Nginx Proxy Manager/)).toBe("false");
  expect(await screen.findByText("your proxy: Cloudflare Tunnel")).toBeTruthy();

  expect(pressed(/^On the LAN, 192\.168\.10\.178:3000/)).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: /^On the LAN, 192\.168\.10\.178:3000/ }));
  expect(screen.getByText("new:3000 · 192.168.10.178:3000")).toBeTruthy();
  expect((screen.getByRole("spinbutton", { name: "Port on this host" }) as HTMLInputElement).value).toBe("3000");

  // Only one restart policy at a time.
  fireEvent.click(screen.getByRole("button", { name: /^Always/ }));
  expect(pressed(/^Always/)).toBe("true");
  expect(pressed(/^Unless stopped/)).toBe("false");
});

it("gives a real address to open once it is on the LAN, and none when it is not", async () => {
  jobs = [job({ status: "succeeded", outcome: "new is running." })];
  await toReady();
  fireEvent.click(screen.getByRole("button", { name: /^On the LAN/ }));
  await waitFor(() =>
    expect((sent.at(-1)?.body as { spec: { port: { published: number } } }).spec.port.published).toBe(3000),
  );
  fireEvent.click(screen.getByRole("button", { name: "Install" }));
  const open = await screen.findByRole("link", { name: "Open new" });
  expect(open.getAttribute("href")).toBe("http://192.168.10.178:3000");
  cleanup();
  await toReady();
  fireEvent.click(screen.getByRole("button", { name: "Install" }));
  await screen.findByText("✓ new is running");
  expect(screen.queryByRole("link", { name: /^Open/ })).toBeNull();
});

it("offers the host's disks for a folder and its data, and Other for what is not there", async () => {
  answers[DRAFT] = {
    error: null,
    draft: { ...draft, places: [{ path: "/mnt/fast", availableBytes: 3_000_000_000_000 }] },
    checks: [...okChecks],
  } satisfies InstallAnswer;
  await toReady();
  fireEvent.click(screen.getByRole("button", { name: /^\/mnt\/fast\/new\/data/ }));
  await waitFor(() =>
    expect((sent.at(-1)?.body as { spec: { mounts: object[] } }).spec.mounts).toEqual([
      { source: "/mnt/fast/new/data", target: "/data" },
    ]),
  );
  fireEvent.click(screen.getAllByRole("button", { name: "Other…" })[0]!);
  fireEvent.change(screen.getByRole("textbox", { name: "Folder" }), { target: { value: "/srv/x" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect((sent.at(-1)?.body as { spec: { folder: string } }).spec.folder).toBe("/srv/x"));
  expect(screen.getByRole("button", { name: "/srv/x" }).getAttribute("aria-pressed")).toBe("true");
});

it("shows the files, with IDs in the .env and no secret value at all", async () => {
  await toReady();
  fireEvent.click(screen.getByRole("button", { name: "Show the files" }));
  const shown = document.body.textContent ?? "";
  expect(shown).toContain("PUID=1000");
  expect(shown).toContain("API_TOKEN=(made on the host");
  expect(shown).toContain("env_file: .env");
});

it("checks again after a change, in place, and holds Install back while something is wrong", async () => {
  await toReady();
  answers[CHECK] = {
    error: null,
    draft: null,
    checks: [{ key: "folder", ok: false, detail: "/srv/x already holds a Compose file: choose another folder." }],
  } satisfies InstallAnswer;
  fireEvent.click(screen.getAllByRole("button", { name: "Other…" })[0]!);
  fireEvent.change(screen.getByRole("textbox", { name: "Folder" }), { target: { value: "/srv/x" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(screen.getByRole("button", { name: "/srv/x" })).toBeTruthy();
  expect((sent.at(-1)?.body as { spec: { folder: string } }).spec.folder).toBe("/srv/x");
  expect((screen.getByRole("button", { name: "Install" }) as HTMLButtonElement).disabled).toBe(true);
});

describe("the checks that let it install", () => {
  // Each check the form sends waits until the test answers it, in whatever order the test says.
  const heldChecks = () => {
    const waiting: ((response: Response) => void)[] = [];
    const answering = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      url === CHECK ? new Promise<Response>((resolve) => waiting.push(resolve)) : answering(url, init),
    );
    return waiting;
  };
  const checked = (checks: InstallCheck[]) =>
    new Response(JSON.stringify({ error: null, draft: null, checks }), {
      headers: { "content-type": "application/json" },
    });
  const installButton = () => screen.getByRole<HTMLButtonElement>("button", { name: "Install" });
  const wrong: InstallCheck = {
    key: "folder",
    ok: false,
    detail: "/srv/x already holds a Compose file: choose another folder.",
  };

  it("takes no check made for an earlier edit, however late it answers", async () => {
    await toReady();
    const waiting = heldChecks();
    fireEvent.click(screen.getByRole("button", { name: /^Always/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Never/ }));
    await waitFor(() => expect(waiting).toHaveLength(2));

    waiting[1]!(checked([wrong]));
    expect(await screen.findByText(wrong.detail)).toBeTruthy();
    waiting[0]!(checked([...okChecks]));
    // The late answer has its turn to land.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.getByText(wrong.detail)).toBeTruthy();
    expect(installButton().disabled).toBe(true);
  });

  // FIX-159: the same choice made again is another asking, and only the newest one's answer counts.
  it("takes no check made for an earlier choice though the same choice was made again since", async () => {
    await toReady();
    const waiting = heldChecks();
    fireEvent.click(screen.getByRole("button", { name: /^Always/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Never/ }));
    fireEvent.click(screen.getByRole("button", { name: /^Always/ }));
    await waitFor(() => expect(waiting).toHaveLength(3));

    // The newest says no; then the first, for the very same choice, says yes, late.
    waiting[2]!(checked([wrong]));
    expect(await screen.findByText(wrong.detail)).toBeTruthy();
    waiting[0]!(checked([...okChecks]));
    waiting[1]!(checked([...okChecks]));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(screen.getByText(wrong.detail)).toBeTruthy();
    expect(installButton().disabled).toBe(true);
  });

  it("holds Install back from the moment a choice is made until that choice's own check answers", async () => {
    await toReady();
    expect(installButton().disabled).toBe(false);
    const waiting = heldChecks();

    fireEvent.click(screen.getByRole("button", { name: /^Always/ }));
    await waitFor(() => expect(waiting).toHaveLength(1));
    expect(installButton().disabled).toBe(true);

    waiting[0]!(checked([...okChecks]));
    await waitFor(() => expect(installButton().disabled).toBe(false));
  });

  it("holds Install back when its check cannot be had, until one passes", async () => {
    await toReady();
    expect(installButton().disabled).toBe(false);
    const waiting = heldChecks();
    fireEvent.click(screen.getByRole("button", { name: /^Always/ }));
    await waitFor(() => expect(waiting).toHaveLength(1));

    waiting[0]!(new Response("<html>bad gateway</html>", { status: 502 }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(installButton().disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /^Never/ }));
    await waitFor(() => expect(waiting).toHaveLength(2));
    waiting[1]!(checked([...okChecks]));
    await waitFor(() => expect(installButton().disabled).toBe(false));
  });
});

// An app whose own address goes into a setting: the page asks for the domain it is served under.
const DOMAIN = "Your domain, such as example.com";
const PREFERENCES = API_ROUTES.accountViewPreferences;
const withBaseUrl = () => {
  answers[DRAFT] = { error: null, draft: { ...draft, baseUrlVariable: "BASE_URL" }, checks: [...okChecks] };
};
const preferences = (installDomain: string | null) => ({ views: [], board: null, hostCards: {}, installDomain });
const typeDomain = (domain: string) => {
  let cell = screen.getByText("Reach it").nextElementSibling;
  while (cell !== null && !cell.classList.contains("install-change")) cell = cell.nextElementSibling;
  fireEvent.click(within(cell as HTMLElement).getByRole("button", { name: "Change" }));
  const box = screen.getByRole("textbox", { name: DOMAIN });
  fireEvent.change(box, { target: { value: domain } });
  fireEvent.submit(box.closest("form")!);
};
const domainsKept = () => sent.filter(({ url }) => url === API_ROUTES.accountInstallDomain).map(({ body }) => body);
const inBrowser = () =>
  [window.localStorage, window.sessionStorage].flatMap((storage) =>
    Array.from({ length: storage.length }, (_unused, index) => storage.getItem(storage.key(index)!)),
  );

it("keeps a typed domain nowhere when the install is abandoned: not in the browser, not with the account", async () => {
  withBaseUrl();
  answers[PREFERENCES] = preferences(null);
  await toReady();
  typeDomain("apps.example.test");
  await waitFor(() => expect(JSON.stringify(sent.at(-1)?.body)).toContain("https://new.apps.example.test"));

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(domainsKept()).toEqual([]);
  expect(inBrowser().filter((value) => value?.includes("example.test"))).toEqual([]);
});

it("remembers the domain with the account once the install is asked for, and never in the browser", async () => {
  withBaseUrl();
  answers[PREFERENCES] = preferences(null);
  await toReady();
  typeDomain("apps.example.test");
  // The change is checked first; Install waits for that.
  await waitFor(() => expect(JSON.stringify(sent.at(-1)?.body)).toContain("https://new.apps.example.test"));
  const install = screen.getByRole<HTMLButtonElement>("button", { name: "Install" });
  await waitFor(() => expect(install.disabled).toBe(false));
  expect(domainsKept()).toEqual([]);
  fireEvent.click(install);

  await waitFor(() => expect(domainsKept()).toEqual([{ domain: "apps.example.test" }]));
  expect(inBrowser().filter((value) => value?.includes("example.test"))).toEqual([]);
  const asked = sent.find(({ url }) => url === INSTALL)!.body as { spec: { environment: object[] } };
  expect(asked.spec.environment).toContainEqual({ name: "BASE_URL", value: "https://new.apps.example.test" });
});

it("offers the domain the account remembers, asks to keep nothing again, and ignores what an old version left in the browser", async () => {
  withBaseUrl();
  answers[PREFERENCES] = preferences("lab.example.test");
  window.localStorage.setItem("autoheal.install.domain", "old.example.test");
  await toReady();
  await waitFor(() => expect(JSON.stringify(sent.at(-1)?.body)).toContain("https://new.lab.example.test"));
  expect(JSON.stringify(sent)).not.toContain("old.example.test");

  fireEvent.click(screen.getByRole("button", { name: "Install" }));
  await screen.findByText(/You can close this/);
  expect(domainsKept()).toEqual([]);
});

it("sends no secret values when it installs, then follows the job to done", async () => {
  await toReady();
  fireEvent.click(screen.getByRole("button", { name: "Install" }));
  await screen.findByText(/You can close this/);
  const { spec } = sent.find(({ url }) => url === INSTALL)!.body as { spec: { secrets: object[] } };
  expect(spec.secrets).toEqual([{ name: "API_TOKEN", characters: 32 }]);
  cleanup();
  jobs = [job({ status: "succeeded", outcome: "new is running." })];
  await toReady();
  fireEvent.click(screen.getByRole("button", { name: "Install" }));
  expect(await screen.findByText("✓ new is running")).toBeTruthy();
  expect(screen.getByText(/^In Nginx Proxy Manager/)).toBeTruthy();
});

describe("an answer that arrives after the dialog was closed", () => {
  // Holds the answer to one address until it is let go.
  const hold = (held: string) => {
    let letGo = () => {};
    const waiting = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const answering = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (...request: Parameters<typeof fetch>) => {
      const answer = await answering(...request);
      if (request[0] === held) await waiting;
      return answer;
    });
    return letGo;
  };
  const close = () => fireEvent.click(screen.getByRole("button", { name: "Close" }));
  const asksOf = (url: string) => sent.filter((each) => each.url === url);

  it("shows an install the host accepted late on the next opening, with its own draft, asked once", async () => {
    await toReady();
    const accept = hold(INSTALL);
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(asksOf(INSTALL)).toHaveLength(1));
    close();
    accept();

    await waitFor(() => {
      open();
      expect(screen.getByText(/You can close this/)).toBeTruthy();
    });
    expect(screen.getByRole("heading", { name: /new/ })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "An app or an image" })).toBeNull();
    expect(asksOf(INSTALL)).toHaveLength(1);
  });

  it("leaves the next opening on its empty box when a draft comes for the one before", async () => {
    show();
    open();
    type("ghcr.io/dev/new:1");
    const draftArrives = hold(DRAFT);
    fireEvent.click(screen.getByRole("button", { name: /ghcr\.io\/dev\/new:1/ }));
    await waitFor(() => expect(asksOf(DRAFT)).toHaveLength(1));
    close();
    open();
    draftArrives();

    await waitFor(() => expect(vi.mocked(fetch).mock.results.length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, LATE_ANSWER_WOULD_SHOW_MILLISECONDS));
    expect(screen.queryByRole("button", { name: "Install" })).toBeNull();
    expect((screen.getByRole("textbox", { name: "An app or an image" }) as HTMLTextAreaElement).value).toBe("");
  });
});

// FIX-218: an accepted job whose status cannot be read has an outcome nobody knows, which is said.
describe("an install whose status cannot be read after the host accepted it", () => {
  const LOST = /Autoheal could not look at this action again/;
  // Every read of a job's status answers with this status until let go; nothing else is touched.
  const statusReadsFail = (status: number) => {
    const answering = vi.mocked(fetch).getMockImplementation()!;
    const outage = { on: true, reads: 0 };
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const isStatusRead = /^\/api\/jobs\/[^/?]+$/.test(String(url)) && init?.method !== "POST";
      if (!isStatusRead || !outage.on) return answering(url, init);
      outage.reads += 1;
      return new Response(JSON.stringify({ error: "unavailable" }), { status });
    });
    return outage;
  };
  const installsAsked = () => sent.filter(({ url }) => url === INSTALL);
  const slow = { timeout: 8_000 };

  it.each([404, 503])(
    "says its outcome is not known on HTTP %i, asks for it once, and shows how it went once it can",
    async (status) => {
      await toReady();
      const outage = statusReadsFail(status);
      fireEvent.click(screen.getByRole("button", { name: "Install" }));

      expect(await screen.findByText(LOST, {}, slow)).toBeTruthy();
      await waitFor(() => expect(outage.reads).toBeGreaterThan(1), slow);
      expect(installsAsked()).toHaveLength(1);

      jobs = [job({ status: "succeeded", outcome: "new is running." })];
      outage.on = false;
      expect(await screen.findByText("✓ new is running", {}, slow)).toBeTruthy();
      expect(screen.queryByText(LOST)).toBeNull();
      expect(installsAsked()).toHaveLength(1);
    },
    20_000,
  );

  it("says the same of a removal that was accepted, and asks for it once", async () => {
    await toReady();
    jobs = [job({ status: "failed", outcome: "new started, but it stopped.", output: null })];
    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    await screen.findByText("✕ new did not start properly");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    const UNDO = apiPath(API_ROUTES.hostInstallUndo, { hostId: "h1" });
    answers[UNDO] = job({ id: "undo-1", status: "pending" });
    const outage = statusReadsFail(503);

    fireEvent.click(screen.getByRole("button", { name: "Keep its data" }));

    expect(await screen.findByText(LOST, {}, slow)).toBeTruthy();
    await waitFor(() => expect(outage.reads).toBeGreaterThan(1), slow);
    expect(sent.filter(({ url }) => url === UNDO)).toHaveLength(1);
  }, 20_000);
});

it("says what went wrong in its own words, then offers Undo, which asks about the data", async () => {
  await toReady();
  jobs = [job({ status: "failed", outcome: "new started, but it stopped.", output: "ERROR no database" })];
  fireEvent.click(screen.getByRole("button", { name: "Install" }));
  expect(await screen.findByText("✕ new did not start properly")).toBeTruthy();
  expect(screen.getByText(/ERROR no database/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.getByText(/Its data is in \/home\/me\/docker\/new/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Keep its data" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove its data too" })).toBeTruthy();
});
