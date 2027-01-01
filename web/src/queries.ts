// The reads several pages share, so each is fetched once and refreshed on one schedule.

import { replaceEqualDeep, type QueryClient } from "@tanstack/react-query";
import type { ViewPreferences } from "../../src/shared/view-preferences.js";
import type { JarvisView } from "../../src/shared/jarvis.js";
import type { RegistryCredentialView } from "../../src/shared/registry-credentials.js";
import type { AvailabilityGroupView } from "../../src/shared/availability-groups.js";
import {
  API_ROUTES,
  CONTAINER_QUERY,
  JOB_QUERY,
  TASK_FILTERS,
  TASK_QUERY,
  apiPath,
  type BackupView,
  type UnreadableSecretsView,
  type BoardView,
  type ContainerView,
  type HomeAssistantView,
  type HostMetricsView,
  type HostPackageSummaryView,
  type HostPackagesView,
  type HostUpdateSettingsView,
  type HostView,
  type IntegrationView,
  type LocalHostView,
  type OllamaServersView,
  type OllamaSettingsView,
  type OllamaStatusView,
  type OverviewView,
  type PasskeyStatusView,
  type SelfUpdateView,
  type SettingsView,
  type JobView,
  type TaskSummaryView,
  type SshHostDetailsView,
  type SshKeyView,
} from "../../src/shared/api.js";
import { HOST_STATE, JOB_STATUS, POWER_SETTLED } from "../../src/shared/constants.js";
import type { NetworkOverviewView, RouterSettingsView } from "../../src/shared/network.js";
import { api } from "./api-client.js";
import { liveAware } from "./live-health.js";
import {
  BOARD_SAFETY_REFRESH_MILLISECONDS,
  INVENTORY_REFRESH_MILLISECONDS,
  POWER_REFRESH_MILLISECONDS,
  REFRESH_MILLISECONDS,
} from "./constants.js";

// The first part of the keys the live stream puts readings into, or refreshes when a host reports.
export const QUERY_KEYS = {
  hosts: "hosts",
  overview: "overview",
  containers: "containers",
  hostPackages: "host-packages",
  hostPackageSummaries: "host-package-summaries",
  hostMetrics: "host-metrics",
} as const;

// Read again every few seconds while the live stream is down; seldom while it tells each change as it comes.
const inventoryRefresh = liveAware(INVENTORY_REFRESH_MILLISECONDS);

// What a page no longer shows stops being read: its request is called off, not left to finish for nothing.
type Read = { signal: AbortSignal };

// The live stream says when it changes; reading it now and then only covers a stream that missed it.
export const boardQuery = {
  queryKey: ["board"],
  queryFn: ({ signal }: Read) => api<BoardView>("GET", API_ROUTES.board, undefined, signal),
  refetchInterval: BOARD_SAFETY_REFRESH_MILLISECONDS,
} as const;

// Whether passkeys work at this address, and whether the sign-in page offers one.
export const passkeyStatusQuery = {
  queryKey: ["passkey-status"],
  queryFn: () => api<PasskeyStatusView>("GET", API_ROUTES.passkeyStatus),
} as const;

export const hostsQuery = {
  queryKey: [QUERY_KEYS.hosts],
  queryFn: ({ signal }: Read) => api<HostView[]>("GET", API_ROUTES.hosts, undefined, signal),
  // Every 2 s while a host is being rebooted or shut down: the page follows it down and back as it happens.
  refetchInterval: (query: { state: { data?: HostView[] } }) =>
    (query.state.data ?? []).some((host) => host.power !== undefined && !POWER_SETTLED.includes(host.power.phase))
      ? POWER_REFRESH_MILLISECONDS
      : inventoryRefresh(),
} as const;

// Whether the runner on the dashboard's own machine was revoked: an admin can add it again in one click.
export const localHostQuery = {
  queryKey: ["hosts", "local"],
  queryFn: () => api<LocalHostView>("GET", API_ROUTES.localHost),
} as const;

// The same read, for lists: a revoked host is left out, and reached only from its old tasks and incidents.
// One person's own: it changes only when they change it, so it is not polled.
export const viewPreferencesQuery = {
  queryKey: ["view-preferences"],
  queryFn: () => api<ViewPreferences>("GET", API_ROUTES.accountViewPreferences),
} as const;

// The one part of a person's preferences a save changed: one of them whole, or one host's cards.
export type PreferencesPart = Exclude<keyof ViewPreferences, "hostCards"> | { hostCards: string };

/**
 * Takes what a save answered into what every page reads. Each answer carries all the preferences as they stood when
 * that save was taken, so one that arrives late would put back what a later save elsewhere has changed since: only
 * the part its own save changed is taken from it.
 */
export function keepSavedPreferences(queryClient: QueryClient, saved: ViewPreferences, part: PreferencesPart) {
  queryClient.setQueryData<ViewPreferences>(viewPreferencesQuery.queryKey, (known) => {
    if (known === undefined) return saved;
    if (typeof part === "string") return { ...known, [part]: saved[part] };
    const hostId = part.hostCards;
    const others = Object.entries(known.hostCards).filter(([id]) => id !== hostId);
    const its = saved.hostCards[hostId];
    return { ...known, hostCards: Object.fromEntries(its === undefined ? others : [...others, [hostId, its]]) };
  });
}

export const enrolledHostsQuery = {
  ...hostsQuery,
  select: (hosts: HostView[]) => hosts.filter((host) => host.state !== HOST_STATE.revoked),
} as const;

export const homeAssistantQuery = {
  queryKey: ["home-assistant"],
  queryFn: () => api<HomeAssistantView>("GET", API_ROUTES.homeAssistant),
  refetchInterval: INVENTORY_REFRESH_MILLISECONDS,
} as const;

export const overviewQuery = {
  queryKey: [QUERY_KEYS.overview],
  queryFn: ({ signal }: Read) => api<OverviewView>("GET", API_ROUTES.overview, undefined, signal),
  refetchInterval: inventoryRefresh,
} as const;

export const ollamaQuery = {
  queryKey: ["ollama"],
  queryFn: () => api<OllamaStatusView>("GET", API_ROUTES.ollama),
  refetchInterval: REFRESH_MILLISECONDS,
} as const;

// Where Autoheal asks Ollama, and what: changes only when someone saves it.
export const ollamaServersQuery = {
  queryKey: ["ollama-servers"],
  queryFn: () => api<OllamaServersView>("GET", API_ROUTES.ollamaServers),
  refetchInterval: REFRESH_MILLISECONDS,
} as const;

/** What the dashboard shows of the trust policy: the publishers, the rules, and which policy this is. */
export interface ImageTrustView {
  publishers: { name: string; publicKey: string; keyType: string; createdBy: string; createdAt: number }[];
  rules: { id: string; registry: string; repository: string | null; publishers: string[] }[];
  revision: number;
}

// An application's replicas across the fleet, and how much of it must keep serving.
export const availabilityGroupsQuery = {
  queryKey: ["availability-groups"],
  queryFn: () => api<AvailabilityGroupView[]>("GET", API_ROUTES.availabilityGroups),
  refetchInterval: INVENTORY_REFRESH_MILLISECONDS,
} as const;

// Who is trusted to publish an image, and where a signed one is required.
export const imageTrustQuery = {
  queryKey: ["image-trust"],
  queryFn: () => api<ImageTrustView>("GET", API_ROUTES.imageTrust),
} as const;

// Which private registries are set up, and for which hosts: changes only when an admin saves one.
export const registryCredentialsQuery = {
  queryKey: ["registry-credentials"],
  queryFn: () => api<RegistryCredentialView[]>("GET", API_ROUTES.registryCredentials),
} as const;

export const routerSettingsQuery = {
  queryKey: ["router-settings"],
  queryFn: () => api<RouterSettingsView>("GET", API_ROUTES.routerSettings),
} as const;

export const jarvisQuery = {
  queryKey: ["jarvis"],
  queryFn: () => api<JarvisView>("GET", API_ROUTES.jarvis),
  refetchInterval: REFRESH_MILLISECONDS,
} as const;

export const networkOverviewQuery = {
  queryKey: ["network-overview"],
  queryFn: () => api<NetworkOverviewView>("GET", API_ROUTES.network),
  refetchInterval: REFRESH_MILLISECONDS,
} as const;

export const ollamaSettingsQuery = {
  queryKey: ["ollama-settings"],
  queryFn: () => api<OllamaSettingsView>("GET", API_ROUTES.ollamaSettings),
} as const;

export const settingsQuery = {
  queryKey: ["settings"],
  queryFn: () => api<SettingsView>("GET", API_ROUTES.settings),
} as const;

// Autoheal updating itself: whether it can here, and how its last update went.
export const selfUpdateQuery = {
  queryKey: ["self-update"],
  queryFn: () => api<SelfUpdateView>("GET", API_ROUTES.selfUpdate),
} as const;

// Configuration and observed delivery results; querying this never sends a notification.
export const integrationsQuery = {
  queryKey: ["integrations"],
  queryFn: () => api<IntegrationView[]>("GET", API_ROUTES.integrations),
  refetchInterval: REFRESH_MILLISECONDS,
} as const;

// Every container on every host, as their runners last reported them.
export const containersQuery = {
  queryKey: [QUERY_KEYS.containers, ""],
  queryFn: ({ signal }: Read) => api<ContainerView[]>("GET", API_ROUTES.containers, undefined, signal),
  refetchInterval: inventoryRefresh,
} as const;

// A host's own packages: what its files say, its last check, who takes care of what, its package jobs.
// A read that left before a newer one came back is never put over it: what a host's packages are only moves forward.
const newerPackages = (kept: unknown, read: unknown) => {
  const before = kept as HostPackagesView | undefined;
  const after = read as HostPackagesView;
  const older = before !== undefined && (after.revision ?? 0) < (before.revision ?? 0);
  return older ? before : replaceEqualDeep(before, after);
};

export const hostPackagesQuery = (hostId: string) => ({
  queryKey: [QUERY_KEYS.hostPackages, hostId],
  queryFn: ({ signal }: Read) =>
    api<HostPackagesView>("GET", apiPath(API_ROUTES.hostPackages, { hostId }), undefined, signal),
  structuralSharing: newerPackages,
});

// Every checked host's packages in counts, for the lists and pages that count them; read again as one changes.
export const hostPackageSummariesQuery = {
  queryKey: [QUERY_KEYS.hostPackageSummaries],
  queryFn: ({ signal }: Read) =>
    api<HostPackageSummaryView[]>("GET", API_ROUTES.hostPackageSummaries, undefined, signal),
  select: (summaries: HostPackageSummaryView[]) => new Map(summaries.map((summary) => [summary.hostId, summary])),
  refetchInterval: inventoryRefresh,
};

// A host's last half hour of readings: read once as its chart opens, then each new reading comes by the live stream.
export const hostMetricsQuery = (hostId: string) => ({
  queryKey: [QUERY_KEYS.hostMetrics, hostId],
  queryFn: ({ signal }: Read) =>
    api<HostMetricsView[]>("GET", apiPath(API_ROUTES.hostMetrics, { hostId }), undefined, signal),
  refetchInterval: inventoryRefresh,
});

// Each host's nightly window, and whether Autoheal takes security fixes in it.
export const hostUpdatesQuery = {
  queryKey: ["host-updates"],
  queryFn: () => api<HostUpdateSettingsView>("GET", API_ROUTES.hostUpdateSettings),
} as const;

// The database's backups, newest first.
export const unreadableSecretsQuery = {
  queryKey: ["backups", "unreadable-secrets"],
  queryFn: () => api<UnreadableSecretsView>("GET", API_ROUTES.unreadableSecrets),
} as const;

export const backupsQuery = {
  queryKey: ["backups"],
  queryFn: () => api<BackupView[]>("GET", API_ROUTES.backups),
} as const;

// A job on its way, waiting or delivered.
const isOpenJob = (job: JobView) => job.status === JOB_STATUS.pending || job.status === JOB_STATUS.delivered;

// A host's latest jobs, the ones on their way with their progress: what its containers' rows are doing now. The live
// stream refreshes them as they move. While one is on its way they are read every few seconds all the same: a restore
// ends open jobs without a word.
export const hostJobsQuery = (hostId: string) => ({
  queryKey: ["jobs", hostId],
  queryFn: () => api<JobView[]>("GET", `${API_ROUTES.jobs}?${new URLSearchParams({ [JOB_QUERY.hostId]: hostId })}`),
  refetchInterval: (query: { state: { data?: JobView[] } }) =>
    (query.state.data ?? []).some(isOpenJob) ? INVENTORY_REFRESH_MILLISECONDS : inventoryRefresh(),
});

// What is open on one host: its page lists it, and its containers' rows say when an update waits for a person.
export const hostTasksQuery = (hostId: string) => {
  const query = new URLSearchParams({ [TASK_QUERY.status]: TASK_FILTERS.open, [TASK_QUERY.hostId]: hostId });
  return {
    queryKey: ["tasks", "host", hostId],
    queryFn: () => api<TaskSummaryView[]>("GET", `${API_ROUTES.tasks}?${query}`),
    refetchInterval: BOARD_SAFETY_REFRESH_MILLISECONDS,
  };
};

// One host's containers: the same key as the containers list's for one host, so both follow every change.
export const hostContainersQuery = (hostId: string) => {
  const query = new URLSearchParams({ [CONTAINER_QUERY.hostId]: hostId }).toString();
  return {
    queryKey: [QUERY_KEYS.containers, query],
    queryFn: ({ signal }: Read) => api<ContainerView[]>("GET", `${API_ROUTES.containers}?${query}`, undefined, signal),
    staleTime: INVENTORY_REFRESH_MILLISECONDS,
    refetchInterval: inventoryRefresh,
  };
};

/** Match the list's serialized filters and the task page's existing host key without touching other hosts. */
export function containerQueryMatchesHosts(queryKey: readonly unknown[], hostIds: ReadonlySet<string>): boolean {
  if (queryKey[0] !== QUERY_KEYS.containers || hostIds.size === 0) return false;
  if (queryKey[1] === "host" && typeof queryKey[2] === "string") return hostIds.has(queryKey[2]);
  // Unknown key shapes are conservatively treated as shared lists.
  if (typeof queryKey[1] !== "string") return true;
  const hostId = new URLSearchParams(queryKey[1]).get(CONTAINER_QUERY.hostId);
  return !hostId || hostIds.has(hostId);
}

// What adding a host makes as it goes (a key, a host): Cancel waits for these before it takes the attempt back.
export const HOST_SETUP_MAKING = ["host-setup-making"] as const;

// The keys Autoheal signs in to SSH hosts with: an admin's to see.
export const sshKeysQuery = {
  queryKey: ["ssh-keys"],
  queryFn: () => api<SshKeyView[]>("GET", API_ROUTES.sshKeys),
} as const;

// An SSH host's address, user, key and settings, and the host key it offers when that changed.
export const sshHostQuery = (hostId: string) =>
  ({
    queryKey: ["ssh-host", hostId],
    queryFn: () => api<SshHostDetailsView>("GET", apiPath(API_ROUTES.sshHost, { hostId })),
    refetchInterval: REFRESH_MILLISECONDS,
  }) as const;
