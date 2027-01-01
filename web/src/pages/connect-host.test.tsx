import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  API_ROUTES,
  apiPath,
  type EnrolledHostView,
  type HostView,
  type MadeSshKeyView,
  type PendingSshHostView,
  type SettingsView,
  type SshKeyView,
} from "../../../src/shared/api.js";
import { nasApplyCommand } from "../../../src/shared/runner-install.js";
import { TEXT } from "../constants.js";
import { timeOfDay } from "../format.js";
import { ConnectHostTile } from "./connect-host.js";

const text = TEXT.connectHost;
const picker = TEXT.sshKeyPicker;
const PRIVATE_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAKYWVzMjU2LWN0cg-the-secret\n-----END OPENSSH PRIVATE KEY-----\n";
const PENDING_ID = "5b6a3f58-6a43-4f7c-9a3f-6a4e1d2c3b4a";
const settings = { runnerAddress: "https://autoheal.example:9443" } as SettingsView;

const key = (overrides: Partial<SshKeyView> = {}): SshKeyView => ({
  id: "k1",
  name: "laptop",
  publicLine: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIN0 alex@laptop",
  fingerprint: "SHA256:laptopfingerprint",
  madeByAutoheal: false,
  createdBy: "admin",
  createdAt: 1,
  hosts: [],
  ...overrides,
});
const pending: PendingSshHostView = {
  pendingId: PENDING_ID,
  label: "mini",
  hostKeyFingerprint: "SHA256:hostkeyfingerprint",
  expiresAt: Date.now() + 600_000,
  docker: { socket: true, usable: true },
};
const newHost = (overrides: Partial<HostView> = {}) =>
  ({ id: "h3", label: "DS224", state: "never_seen", ...overrides }) as HostView;
const AN_HOUR = 3_600_000;
const enrolledWith = (installCommand: string, joinCodeExpiresAt = Date.now() + AN_HOUR): EnrolledHostView => ({
  host: newHost(),
  joinCode: "join-code",
  joinCodeExpiresAt,
  imageCopyCommand: null,
  installCommand,
  rejoinCommand: "sed -i .env && docker compose up -d",
  nasRejoinCommand: "sudo sh # the NAS rejoin",
});

// jsdom has <dialog> but neither opens nor closes one.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute("open", "");
  };
});

let client: QueryClient;
afterEach(() => {
  cleanup();
  client?.clear();
  vi.unstubAllGlobals();
});

/** Answers by "METHOD path", or by a function for a Response of its own; anything not listed gets an empty list. */
function show(answers: Record<string, unknown>, hosts: readonly HostView[] = []) {
  const fetch = vi.fn(async (path: string, options?: RequestInit) => {
    const answer = answers[`${options?.method ?? "GET"} ${path}`];
    if (typeof answer === "function") return (answer as () => Response)();
    return new Response(JSON.stringify(answer ?? []), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <ConnectHostTile hosts={hosts} />
    </QueryClientProvider>,
  );
  const rerender = (next: readonly HostView[]) =>
    view.rerender(
      <QueryClientProvider client={client}>
        <ConnectHostTile hosts={next} />
      </QueryClientProvider>,
    );
  return { fetch, rerender };
}
const sent = (fetch: ReturnType<typeof show>["fetch"], method: string, path: string) =>
  fetch.mock.calls
    .filter(([url, init]) => url === path && init?.method === method)
    .map(([, init]) => (init?.body === undefined ? null : JSON.parse(String(init.body))));

// Open once its fields are there: they wait for the dashboard's own address.
async function openDialog() {
  fireEvent.click(screen.getByRole("button", { name: text.tile }));
  const dialog = within(await screen.findByRole("dialog", { name: text.title }));
  await dialog.findByRole("textbox", { name: /^Name/ });
  return dialog;
}
const type = (dialog: ReturnType<typeof within>, name: string | RegExp, value: string) =>
  fireEvent.change(dialog.getByRole("textbox", { name }), { target: { value } });

describe("connecting a new host from the tile at the end of the host grid", () => {
  it("over SSH with the user's own key and its passphrase: stored, signed in with, trusted, and added", async () => {
    const { fetch } = show({
      [`GET ${API_ROUTES.settings}`]: settings,
      [`POST ${API_ROUTES.sshKeys}`]: key({ id: "k9", name: "mini" }),
      [`POST ${API_ROUTES.sshHosts}`]: pending,
      [`POST ${apiPath(API_ROUTES.sshHostConfirm, { pendingId: PENDING_ID })}`]: newHost({ id: "h4", label: "mini" }),
    });
    const dialog = await openDialog();
    type(dialog, /^Name/, "mini");
    type(dialog, text.address, "192.168.10.123");
    type(dialog, text.user, "alex");
    fireEvent.change(await dialog.findByRole("combobox", { name: picker.key }), { target: { value: "paste" } });
    type(dialog, picker.privateKey, PRIVATE_KEY);
    fireEvent.change(dialog.getByLabelText(new RegExp(`^${picker.passphrase}`)), {
      target: { value: "my own passphrase" },
    });
    expect(dialog.getByRole<HTMLButtonElement>("button", { name: text.add }).disabled).toBe(true);
    fireEvent.click(dialog.getByRole("button", { name: text.test }));

    expect(await dialog.findByText(pending.hostKeyFingerprint)).toBeTruthy();
    expect(sent(fetch, "POST", API_ROUTES.sshKeys)).toEqual([
      { name: "mini", privateKey: PRIVATE_KEY, passphrase: "my own passphrase" },
    ]);
    expect(sent(fetch, "POST", API_ROUTES.sshHosts)).toEqual([
      { label: "mini", address: "192.168.10.123", port: 22, user: "alex", keyId: "k9" },
    ]);
    expect(dialog.getByText(TEXT.ssh.add.withDocker)).toBeTruthy();

    fireEvent.click(dialog.getByRole("button", { name: text.trust }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(fetch, "POST", apiPath(API_ROUTES.sshHostConfirm, { pendingId: PENDING_ID }))).toHaveLength(1);
    // Added: the key it stored stays, as the host signs in with it.
    expect(sent(fetch, "DELETE", apiPath(API_ROUTES.sshKey, { keyId: "k9" }))).toEqual([]);
  });

  it("makes a key with a passphrase, shows what lets it in with its download, and signs in with a stored key", async () => {
    const made: MadeSshKeyView = {
      key: key({ id: "k5", name: "mini", madeByAutoheal: true, publicLine: "ssh-ed25519 AAAAmade autoheal@mini" }),
      privateKey: PRIVATE_KEY,
    };
    const { fetch } = show({
      [`GET ${API_ROUTES.settings}`]: settings,
      [`GET ${API_ROUTES.sshKeys}`]: [
        key({ hosts: ["Cedar", "Orion"] }),
        key({ id: "k2", fingerprint: "SHA256:nohost" }),
      ],
      [`POST ${API_ROUTES.sshKeysMake}`]: made,
    });
    const dialog = await openDialog();
    type(dialog, /^Name/, "mini");
    type(dialog, text.user, "alex");
    // A kept key reads by the hosts that sign in with it; one no host uses is not offered at all.
    expect(
      await dialog.findByRole("option", { name: picker.usedBy(["Cedar", "Orion"], "SHA256:laptopfingerprint") }),
    ).toBeTruthy();
    expect(dialog.queryByRole("option", { name: /SHA256:nohost/ })).toBeNull();
    fireEvent.change(await dialog.findByRole("combobox", { name: picker.key }), { target: { value: "make" } });
    fireEvent.change(dialog.getByLabelText(new RegExp(`^${picker.passphrase}`)), { target: { value: "made's own" } });
    fireEvent.click(dialog.getByRole("button", { name: picker.make }));

    const commands = await dialog.findByText(picker.newKeyCommands);
    expect(sent(fetch, "POST", API_ROUTES.sshKeysMake)).toEqual([{ name: "mini", passphrase: "made's own" }]);
    const details = commands.closest("details")!;
    expect(details.open).toBe(true);
    // The made key's own line, to put in place on the host as is, or held to this dashboard's address.
    expect(within(details).getAllByText(/ssh-ed25519 AAAAmade autoheal@mini/, { selector: "pre" })).toHaveLength(2);
    expect(within(details).getByRole("button", { name: TEXT.ssh.add.download })).toBeTruthy();
    // Chosen once made: Test connection is open to it.
    expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: picker.key }).value).toBe("k5");
  });

  it("takes back the keys an attempt stored when it is cancelled, by its button or by Escape", async () => {
    const { fetch } = show({
      [`GET ${API_ROUTES.settings}`]: settings,
      [`POST ${API_ROUTES.sshKeys}`]: key({ id: "k9", name: "mini" }),
      [`POST ${API_ROUTES.sshHosts}`]: pending,
    });
    const dialog = await openDialog();
    type(dialog, /^Name/, "mini");
    type(dialog, text.address, "192.168.10.123");
    type(dialog, text.user, "alex");
    fireEvent.change(await dialog.findByRole("combobox", { name: picker.key }), { target: { value: "paste" } });
    type(dialog, picker.privateKey, PRIVATE_KEY);
    fireEvent.click(dialog.getByRole("button", { name: text.test }));
    await dialog.findByText(pending.hostKeyFingerprint);

    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(fetch, "DELETE", apiPath(API_ROUTES.sshKey, { keyId: "k9" }))).toEqual([null]);
  });

  // The SSH form filled in for mini, with a key pasted: Test stores it, then signs in.
  const toPastedKey = (dialog: ReturnType<typeof within>) => {
    type(dialog, /^Name/, "mini");
    type(dialog, text.address, "192.168.10.123");
    type(dialog, text.user, "alex");
  };
  const json = (value: unknown, status = 200) =>
    new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

  it("stays open saying so when a stored key cannot be taken back, and takes it back on the next try", async () => {
    let removable = false;
    const DELETE_KEY = apiPath(API_ROUTES.sshKey, { keyId: "k9" });
    const { fetch } = show({
      [`GET ${API_ROUTES.settings}`]: settings,
      [`POST ${API_ROUTES.sshKeys}`]: key({ id: "k9", name: "mini" }),
      [`POST ${API_ROUTES.sshHosts}`]: pending,
      [`DELETE ${DELETE_KEY}`]: () =>
        removable ? new Response(null, { status: 204 }) : json({ error: "internal" }, 500),
    });
    const dialog = await openDialog();
    toPastedKey(dialog);
    fireEvent.change(await dialog.findByRole("combobox", { name: picker.key }), { target: { value: "paste" } });
    type(dialog, picker.privateKey, PRIVATE_KEY);
    fireEvent.click(dialog.getByRole("button", { name: text.test }));
    await dialog.findByText(pending.hostKeyFingerprint);

    fireEvent.click(dialog.getByRole("button", { name: text.cancel }));
    expect(await dialog.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("dialog")).not.toBeNull();

    removable = true;
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(fetch, "DELETE", DELETE_KEY)).toEqual([null, null]);
  });

  it("waits, on Escape, for a key still being stored, then takes that one back too", async () => {
    let stored!: (response: Response) => void;
    const { fetch } = show({
      [`GET ${API_ROUTES.settings}`]: settings,
      [`POST ${API_ROUTES.sshKeys}`]: () => new Promise<Response>((resolve) => (stored = resolve)),
      [`POST ${API_ROUTES.sshHosts}`]: pending,
    });
    const dialog = await openDialog();
    toPastedKey(dialog);
    fireEvent.change(await dialog.findByRole("combobox", { name: picker.key }), { target: { value: "paste" } });
    type(dialog, picker.privateKey, PRIVATE_KEY);
    fireEvent.click(dialog.getByRole("button", { name: text.test }));
    await waitFor(() => expect(stored).toBeDefined());

    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(await dialog.findByText(text.cancelWaits)).toBeTruthy();
    stored(json(key({ id: "k7", name: "mini" })));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(fetch, "DELETE", apiPath(API_ROUTES.sshKey, { keyId: "k7" }))).toEqual([null]);
  });

  it("with a runner: makes its install command, waits for it, and is done once it joined", async () => {
    const enrolled = enrolledWith("mkdir -p autoheal && cd autoheal && docker compose up -d");
    const { fetch, rerender } = show({
      [`GET ${API_ROUTES.settings}`]: settings,
      [`POST ${API_ROUTES.hosts}`]: enrolled,
    });
    const dialog = await openDialog();
    type(dialog, /^Name/, "DS224");
    fireEvent.change(dialog.getByRole("combobox", { name: new RegExp(`^${text.connection}`) }), {
      target: { value: "runner" },
    });
    expect(((await dialog.findByRole("textbox", { name: text.runnerAddress })) as HTMLInputElement).value).toBe(
      settings.runnerAddress,
    );
    fireEvent.click(dialog.getByRole("checkbox", { name: new RegExp(TEXT.hosts.add.nas) }));
    fireEvent.click(dialog.getByRole("button", { name: text.makeCommand }));

    expect(await dialog.findByText(enrolled.installCommand)).toBeTruthy();
    expect(sent(fetch, "POST", API_ROUTES.hosts)).toEqual([
      { label: "DS224", address: settings.runnerAddress, nasFolder: "/volume1/docker/autoheal" },
    ]);
    expect(dialog.getByText(TEXT.hosts.add.waiting("DS224"))).toBeTruthy();
    expect(dialog.getByText(TEXT.hosts.add.worksUntil(timeOfDay(enrolled.joinCodeExpiresAt)))).toBeTruthy();
    expect(dialog.queryByRole("button", { name: TEXT.hosts.add.makeAgain })).toBeNull();
    // This image can be downloaded, so there is no copying to do.
    expect(dialog.queryByText(TEXT.hosts.add.nasCopyTitle)).toBeNull();
    expect(dialog.getByText(TEXT.hosts.add.nasPaste)).toBeTruthy();
    // Its way in stays as it was made.
    expect(dialog.getByRole<HTMLSelectElement>("combobox", { name: new RegExp(`^${text.connection}`) }).disabled).toBe(
      true,
    );

    rerender([newHost({ state: "online" })]);
    expect(await dialog.findByText(TEXT.hosts.add.connected("DS224"))).toBeTruthy();
    // FIX-230: what applies a changed setting there picks the Compose the NAS has, in the folder asked for.
    expect(dialog.getByText(nasApplyCommand("/volume1/docker/autoheal"))).toBeTruthy();
    // Its code is used now: nothing says until when it works.
    expect(dialog.queryByText(TEXT.hosts.add.worksUntil(timeOfDay(enrolled.joinCodeExpiresAt)))).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: text.done }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(fetch, "POST", apiPath(API_ROUTES.hostRevoke, { hostId: "h3" }))).toEqual([]);
  });

  it("with a runner: once its code ran out unused, shows no command and makes a new one for the same host", async () => {
    const expired = enrolledWith("docker compose up -d # the old code", Date.now() - 1);
    const renewed = enrolledWith("docker compose up -d # the new code");
    const { fetch } = show({
      [`GET ${API_ROUTES.settings}`]: settings,
      [`POST ${API_ROUTES.hosts}`]: expired,
      [`POST ${apiPath(API_ROUTES.hostJoinCode, { hostId: "h3" })}`]: renewed,
    });
    const dialog = await openDialog();
    fireEvent.change(dialog.getByRole("combobox", { name: new RegExp(`^${text.connection}`) }), {
      target: { value: "runner" },
    });
    fireEvent.click(dialog.getByRole("checkbox", { name: new RegExp(TEXT.hosts.add.nas) }));
    fireEvent.click(await dialog.findByRole("button", { name: text.makeCommand }));

    expect(await dialog.findByText(TEXT.hosts.add.expired(timeOfDay(expired.joinCodeExpiresAt)))).toBeTruthy();
    expect(dialog.queryByText(expired.installCommand)).toBeNull();
    fireEvent.click(dialog.getByRole("button", { name: TEXT.hosts.add.makeAgain }));

    expect(await dialog.findByText(renewed.installCommand)).toBeTruthy();
    expect(dialog.getByText(TEXT.hosts.add.worksUntil(timeOfDay(renewed.joinCodeExpiresAt)))).toBeTruthy();
    expect(dialog.queryByRole("button", { name: TEXT.hosts.add.makeAgain })).toBeNull();
    expect(sent(fetch, "POST", apiPath(API_ROUTES.hostJoinCode, { hostId: "h3" }))).toEqual([
      { address: settings.runnerAddress, nasFolder: "/volume1/docker/autoheal" },
    ]);
  });

  // Up to the point a runner host's command is shown, as each of these closes it.
  const toCommand = async (answers: Record<string, unknown>, hosts: readonly HostView[] = []) => {
    const enrolled = enrolledWith("docker compose up -d");
    const shown = show(
      { [`GET ${API_ROUTES.settings}`]: settings, [`POST ${API_ROUTES.hosts}`]: enrolled, ...answers },
      hosts,
    );
    const dialog = await openDialog();
    fireEvent.change(dialog.getByRole("combobox", { name: new RegExp(`^${text.connection}`) }), {
      target: { value: "runner" },
    });
    fireEvent.click(await dialog.findByRole("button", { name: text.makeCommand }));
    await dialog.findByText(enrolled.installCommand);
    return { ...shown, dialog };
  };
  const CANCEL = apiPath(API_ROUTES.hostCancelEnrollment, { hostId: "h3" });
  const REVOKE = apiPath(API_ROUTES.hostRevoke, { hostId: "h3" });

  it("asks the dashboard to take back a runner host that never joined when it is cancelled", async () => {
    const { fetch, dialog } = await toCommand({ [`POST ${CANCEL}`]: { cancelled: true } });
    // No name given: the host's own hostname is used.
    expect(sent(fetch, "POST", API_ROUTES.hosts)).toEqual([{ address: settings.runnerAddress }]);

    fireEvent.click(dialog.getByRole("button", { name: text.cancel }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(fetch, "POST", CANCEL)).toEqual([null]);
    expect(sent(fetch, "POST", REVOKE)).toEqual([]);
  });

  it("waits, on Cancel, for a runner host still being made, then asks the dashboard to take it back", async () => {
    let made!: (response: Response) => void;
    const { fetch } = show({
      [`GET ${API_ROUTES.settings}`]: settings,
      [`POST ${API_ROUTES.hosts}`]: () => new Promise<Response>((resolve) => (made = resolve)),
      [`POST ${CANCEL}`]: { cancelled: true },
    });
    const dialog = await openDialog();
    fireEvent.change(dialog.getByRole("combobox", { name: new RegExp(`^${text.connection}`) }), {
      target: { value: "runner" },
    });
    fireEvent.click(await dialog.findByRole("button", { name: text.makeCommand }));
    await waitFor(() => expect(made).toBeDefined());

    fireEvent.click(dialog.getByRole("button", { name: text.cancel }));
    expect(await dialog.findByText(text.cancelWaits)).toBeTruthy();
    expect(sent(fetch, "POST", CANCEL)).toEqual([]);
    made(
      new Response(JSON.stringify(enrolledWith("docker compose up -d")), {
        headers: { "content-type": "application/json" },
      }),
    );

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(fetch, "POST", CANCEL)).toEqual([null]);
    expect(sent(fetch, "POST", REVOKE)).toEqual([]);
  });

  it("never revokes a host it last saw offline: the dashboard keeps one whose runner joined meanwhile", async () => {
    const { fetch, dialog } = await toCommand({ [`POST ${CANCEL}`]: { cancelled: false } }, [
      newHost({ state: "silent" }),
    ]);

    // What a browser sends the dialog on Escape.
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sent(fetch, "POST", CANCEL)).toEqual([null]);
    expect(sent(fetch, "POST", REVOKE)).toEqual([]);
    expect(dialog.queryByRole("alert")).toBeNull();
  });

  it("stays open with what went wrong when the dashboard cannot be asked, and closes once it can", async () => {
    let reachable = false;
    const { dialog } = await toCommand({
      [`POST ${CANCEL}`]: () =>
        reachable
          ? new Response(JSON.stringify({ cancelled: true }), { headers: { "content-type": "application/json" } })
          : new Response(JSON.stringify({ error: "internal" }), { status: 500 }),
    });

    fireEvent.click(dialog.getByRole("button", { name: text.cancel }));
    await waitFor(() => expect(dialog.getByRole("alert")).toBeTruthy());
    expect(screen.queryByRole("dialog")).not.toBeNull();

    reachable = true;
    fireEvent.click(dialog.getByRole("button", { name: text.cancel }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });
});
