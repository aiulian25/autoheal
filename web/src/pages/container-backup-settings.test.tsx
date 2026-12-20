import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES } from "../../../src/shared/api.js";
import { HOST_STATE } from "../../../src/shared/constants.js";
import type { BackupSettings } from "../../../src/shared/container-backups.js";
import { TEXT } from "../constants.js";
import { ContainerBackupSettings } from "./container-backup-settings.js";

const text = TEXT.containerBackup.settings;
const NAS = "11111111-1111-4111-8111-111111111111";
const LINUX = "22222222-2222-4222-8222-222222222222";
const REVOKED = "33333333-3333-4333-8333-333333333333";
const SYSTEM_ONLY = "44444444-4444-4444-8444-444444444444";
const OWN = { directory: "/volume1/backups/autoheal", copyDirectory: null };
const HOSTS = [
  { id: NAS, label: "DS224", state: HOST_STATE.online },
  { id: LINUX, label: "Alder", state: HOST_STATE.online },
  { id: REVOKED, label: "Cedar", state: HOST_STATE.revoked },
  { id: SYSTEM_ONLY, label: "Orion", state: HOST_STATE.online, docker: false },
];

let settings: BackupSettings;
let saved: unknown[];

beforeEach(() => {
  // The host gone since still has its line in what was saved: nothing offers it, and the next save lets it go.
  settings = { directory: "/var/backups/autoheal", copyDirectory: null, hosts: { [NAS]: OWN, [REVOKED]: OWN } };
  saved = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (value: unknown) =>
        new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
      if (url === API_ROUTES.hosts) return json(HOSTS);
      if (init?.method !== "PUT") return json(settings);
      saved.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ContainerBackupSettings />
    </QueryClientProvider>,
  );
const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
const tick = (host: string) => screen.getByRole<HTMLInputElement>("checkbox", { name: host });
const save = () => fireEvent.click(screen.getByRole("button", { name: text.save }));

describe("where container backups go", () => {
  it("offers each host that has containers, ticked with its folders where it keeps them elsewhere", async () => {
    show();
    expect((await screen.findByLabelText<HTMLInputElement>(text.hostDirectoryOf("DS224"))).value).toBe(OWN.directory);
    expect(tick("DS224").checked).toBe(true);
    expect(tick("Alder").checked).toBe(false);
    expect(screen.queryByLabelText(text.hostDirectoryOf("Alder"))).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Cedar" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "Orion" })).toBeNull();
    expect(screen.getByText(text.elsewhere(1), { exact: false })).toBeTruthy();
  });

  it("saves the folders of each host ticked, and none for one unticked or gone", async () => {
    show();
    await screen.findByLabelText(text.hostDirectoryOf("DS224"));
    fireEvent.click(tick("DS224"));
    fireEvent.click(tick("Alder"));
    fireEvent.change(field(text.hostDirectoryOf("Alder")), { target: { value: " /srv/backups " } });
    fireEvent.change(field(text.hostCopyOf("Alder")), { target: { value: "/mnt/storage/backups" } });
    save();
    await waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0]).toEqual({
      directory: "/var/backups/autoheal",
      copyDirectory: null,
      hosts: { [LINUX]: { directory: "/srv/backups", copyDirectory: "/mnt/storage/backups" } },
    });
  });

  it("saves nothing while a host ticked has a folder that cannot be one", async () => {
    show();
    await screen.findByLabelText(text.hostDirectoryOf("DS224"));
    fireEvent.click(tick("Alder"));
    fireEvent.change(field(text.hostDirectoryOf("Alder")), { target: { value: "/etc/backups" } });
    save();
    expect(await screen.findByText(text.badFolder)).toBeTruthy();
    expect(saved).toEqual([]);
  });
});
