import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { API_ROUTES, apiPath, type HostNetworksView, type HostView, type JobView } from "../../../src/shared/api.js";
import { JOB_ACTION, JOB_STATUS } from "../../../src/shared/constants.js";
import {
  NETWORK_STATE,
  isCleanable,
  isLeftBehind,
  isLocked,
  networkState,
  type NetworkReport,
  type NetworkState,
} from "../../../src/shared/networks.js";
import { api } from "../api-client.js";
import { ErrorNotice, Loading } from "../components/common.js";
import { ConfirmBand, FACT_TONE, type BandFact } from "../components/confirm-band.js";
import { JobProblem, isWaiting, useFollowedJob } from "../components/container-actions.js";
import { Icon } from "../components/icons.js";
import { INVENTORY_REFRESH_MILLISECONDS, JOB_REFRESH_MILLISECONDS, TEXT } from "../constants.js";
import { NewNetworkDialog } from "./new-network.js";
import { networksKey, Members, madeByOf, StateCell, RowActions, NetworkPanel } from "./host-network-panel.js";
import { toggled, chipClassOf } from "./resource-chips.js";

const text = TEXT.hostNetworks;

const SECTION_ID = "host-networks";
const TITLE_ID = "host-networks-title";
const NETWORK_COLUMNS = 7;
const COLUMNS = 6;

const networksQuery = (hostId: string) => ({
  queryKey: networksKey(hostId),
  queryFn: () => api<HostNetworksView>("GET", apiPath(API_ROUTES.hostNetworks, { hostId })),
  refetchInterval: (query: { state: { data: HostNetworksView | undefined } }) => {
    const job = query.state.data?.lastJob;
    return job && isWaiting(job) ? JOB_REFRESH_MILLISECONDS : INVENTORY_REFRESH_MILLISECONDS;
  },
});

function useNetworkRemoval(hostId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ names, evenIfStoppedNeedIt = false }: { names: readonly string[]; evenIfStoppedNeedIt?: boolean }) =>
      api<JobView>("POST", apiPath(API_ROUTES.hostActions, { hostId }), {
        action: JOB_ACTION.removeNetworks,
        removal: { names, evenIfStoppedNeedIt },
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: networksKey(hostId) }),
  });
}

// What needs a person comes first, then what is busiest.
const ORDER: readonly NetworkState[] = [
  NETWORK_STATE.leftBehind,
  NETWORK_STATE.empty,
  NETWORK_STATE.projectStillHere,
  NETWORK_STATE.keptForStopped,
  NETWORK_STATE.inUse,
  NETWORK_STATE.autohealOwn,
  NETWORK_STATE.dockerOwn,
];
const inOrder = (networks: readonly NetworkReport[]) =>
  networks.toSorted(
    (first, second) =>
      ORDER.indexOf(networkState(first)) - ORDER.indexOf(networkState(second)) ||
      second.members.length - first.members.length ||
      first.name.localeCompare(second.name),
  );

const rowClass = (ticked: boolean, asked: boolean) =>
  [ticked ? "selected" : null, asked ? "asked-first" : null].filter((name) => name !== null).join(" ") || undefined;

const NOT_USED: readonly NetworkState[] = [
  NETWORK_STATE.leftBehind,
  NETWORK_STATE.empty,
  NETWORK_STATE.projectStillHere,
];
const FILTERS = {
  all: () => true,
  notUsed: (network: NetworkReport) => NOT_USED.includes(networkState(network)),
  inUse: (network: NetworkReport) =>
    !NOT_USED.includes(networkState(network)) && networkState(network) !== NETWORK_STATE.dockerOwn,
  dockerOwn: (network: NetworkReport) => networkState(network) === NETWORK_STATE.dockerOwn,
};
type Filter = keyof typeof FILTERS;

// Where a removal was asked from, which is where its question shows: a network's own row, the bar that acts on the
// ticked ones, or the button that clears what was left behind.
const ASKED_FROM = { row: "row", bar: "bar", cleanUp: "clean_up" } as const;
interface AskedRemoval {
  names: readonly string[];
  from: (typeof ASKED_FROM)[keyof typeof ASKED_FROM];
}

// Still there, and nothing running on it: what a removal asked a moment ago may still take.
const canGo = (network: NetworkReport) => !isLocked(network) && !network.members.some((member) => member.running);

// What goes, and what each is now: read again from the list each time it is shown, not from when it was asked.
function removalFacts(asked: readonly NetworkReport[], hostLabel: string): BandFact[] {
  const [only] = asked;
  const empty = asked.every((network) => network.members.length === 0);
  const nothingOn: BandFact[] = empty ? [{ tone: FACT_TONE.now, fact: text.ask.nothingOn(asked.length) }] : [];
  if (asked.length === 1 && only !== undefined) {
    return [
      { tone: FACT_TONE.goes, fact: text.ask.goesNetwork },
      { tone: FACT_TONE.now, fact: `${madeByOf(only)} · ${text.ask.onHost(hostLabel)}` },
      ...nothingOn,
    ];
  }
  return [
    { tone: FACT_TONE.goes, fact: text.ask.goesThese(asked.map(({ name }) => name)) },
    { tone: FACT_TONE.now, fact: text.ask.onHost(hostLabel) },
    ...nothingOn,
  ];
}
const FILTER_NAMES = Object.keys(FILTERS) as Filter[];

/** Every Docker network on a host: what is on each, who made it, and what was left behind to clear in one click. */
export function HostNetworks({
  host,
  find = "",
  leftAsked = 0,
}: {
  host: HostView;
  // What Find holds while this list is the one showing.
  find?: string;
  // Goes up each time a person clicks the button while it says something was left behind.
  leftAsked?: number;
}) {
  const queryClient = useQueryClient();
  const view = useQuery(networksQuery(host.id));
  const removal = useNetworkRemoval(host.id);
  // The removal that was accepted, by its own id: a creation or another removal since does not take its place.
  const removed = useFollowedJob(removal.data);
  const answered = removed.job !== null && !isWaiting(removed.job);
  useEffect(() => {
    if (answered) void queryClient.invalidateQueries({ queryKey: networksKey(host.id) });
  }, [answered]);
  const [filter, setFilter] = useState<Filter>("all");
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [opened, setOpened] = useState<string | null>(null);
  const [asking, setAsking] = useState<AskedRemoval | null>(null);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    if (leftAsked > 0) setFilter("notUsed");
  }, [leftAsked]);
  const data = view.data;
  if (data === undefined) {
    return view.error ? <ErrorNotice error={view.error} /> : <Loading />;
  }
  const networks = data.networks;
  const remove = (names: readonly string[], evenIfStoppedNeedIt = false) => {
    removal.mutate({ names, evenIfStoppedNeedIt });
    setTicked(new Set());
    setAsking(null);
  };
  if (networks === null) {
    return (
      <section id={SECTION_ID} className="section host-networks" aria-labelledby={TITLE_ID}>
        <p className="muted">{text.notReported}</p>
      </section>
    );
  }
  const canChange = host.dryRun === false;
  const cleanable = networks.filter(isCleanable);
  const chosen = networks.filter((network) => ticked.has(network.name));
  const words = find.trim().toLowerCase();
  const shown = inOrder(networks.filter(FILTERS[filter]).filter(({ name }) => name.toLowerCase().includes(words)));
  // The question keeps to the networks it named, as they are now: one gone since, or with something running on it
  // since, is no longer part of it, and with none left there is nothing to ask.
  const asked = networks.filter((network) => asking?.names.includes(network.name) === true && canGo(network));
  const stoppedNeedIt = asked.flatMap((network) => network.members.map(({ name }) => name));
  const askedRow =
    asking?.from === ASKED_FROM.row && asked.length === 1 && shown.some(({ name }) => name === asked[0]!.name)
      ? asked[0]!.name
      : null;
  const band = asked.length > 0 && (
    <ConfirmBand
      key={asked.map(({ name }) => name).join(" ")}
      title={asked.length === 1 ? text.ask.removeOne(asked[0]!.name) : text.ask.removeMany(asked.length)}
      icon="trash"
      facts={removalFacts(asked, host.label)}
      {...(stoppedNeedIt.length > 0 ? { warning: text.ask.stoppedNeed(stoppedNeedIt) } : {})}
      confirmLabel={asked.length === 1 ? text.ask.removeButtonOne : text.ask.removeButtonMany(asked.length)}
      busy={removal.isPending}
      onCancel={() => setAsking(null)}
      onConfirm={() =>
        remove(
          asked.map(({ name }) => name),
          stoppedNeedIt.length > 0,
        )
      }
    />
  );
  // Under the bar when the bar asked; else under its row, or by the list's own buttons when that row is not shown.
  const underBar = askedRow === null && asking?.from === ASKED_FROM.bar && band;
  const byButtons = askedRow === null && asking?.from !== ASKED_FROM.bar && band;
  const succeeded = answered && removed.job?.status === JOB_STATUS.succeeded;
  const removedNames = removal.variables?.names ?? [];
  const stuck = networks.find(
    (network) => removedNames.includes(network.name) && network.members.some((member) => member.running),
  );
  return (
    <section id={SECTION_ID} className="section host-networks" aria-labelledby={TITLE_ID}>
      <div className="row spread panel-filters">
        <div className="show-chips" role="group" aria-label={text.filterLabel}>
          {FILTER_NAMES.map((name) => (
            <button
              key={name}
              type="button"
              className={name === filter ? "chip-button active" : "chip-button"}
              aria-pressed={name === filter}
              onClick={() => setFilter(name)}
            >
              {text.filters[name]} <span className="tab-count">{networks.filter(FILTERS[name]).length}</span>
            </button>
          ))}
        </div>
        {canChange && (
          <span className="row">
            {cleanable.length > 0 && (
              <button
                type="button"
                className="primary"
                disabled={removal.isPending}
                onClick={() => setAsking({ names: cleanable.map(({ name }) => name), from: ASKED_FROM.cleanUp })}
              >
                {text.cleanUp(cleanable.length)}
              </button>
            )}
            <button type="button" className="add-container" onClick={() => setCreating(true)}>
              <Icon name="plus" />
              {text.newNetwork}
            </button>
          </span>
        )}
      </div>
      {byButtons}
      {!canChange && <p className="small muted">{text.watchOnly}</p>}
      {chosen.length > 0 && (
        <div className="bulk-bar action-bar" role="group" aria-label={text.barLabel}>
          <span>{text.ticked(chosen.length)}</span>
          <button type="button" className="quiet" onClick={() => setTicked(new Set())}>
            {text.clear}
          </button>
          <button
            type="button"
            className="danger"
            disabled={removal.isPending}
            onClick={() => setAsking({ names: chosen.map(({ name }) => name), from: ASKED_FROM.bar })}
          >
            {text.remove(chosen.length)}
          </button>
        </div>
      )}
      {underBar}
      {succeeded && (
        <p className="small" role="status">
          {removed.job?.outcome}
        </p>
      )}
      <JobProblem job={removed.job} lost={removed.lost} />
      {answered && !succeeded && stuck !== undefined && (
        <p className="small">
          <button type="button" className="link" onClick={() => setOpened(stuck.name)}>
            {text.openNetwork}
          </button>
        </p>
      )}
      <div className="table-wrap">
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {canChange && <th className="tick-column" />}
                <th>{text.columns.name}</th>
                <th>{text.columns.who}</th>
                <th>{text.columns.addresses}</th>
                <th>{text.columns.madeBy}</th>
                <th>{text.columns.state}</th>
                <th>{text.columns.actions}</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr>
                  <td colSpan={NETWORK_COLUMNS} className="muted">
                    {text.nothingFound}
                  </td>
                </tr>
              )}
              {shown.flatMap((network) => {
                const open = opened === network.name;
                const tickable = !isLocked(network) && network.members.length === 0;
                const row = (
                  <tr key={network.name} className={rowClass(ticked.has(network.name), askedRow === network.name)}>
                    {canChange && (
                      <td className="tick-column">
                        {tickable && (
                          <input
                            type="checkbox"
                            checked={ticked.has(network.name)}
                            aria-label={text.tick(network.name)}
                            onChange={() => setTicked(toggled(ticked, network.name))}
                          />
                        )}
                      </td>
                    )}
                    <td className="mono">{network.name}</td>
                    <td>
                      <Members network={network} />
                    </td>
                    <td className="mono muted">{network.subnet ?? text.none}</td>
                    <td className="muted">{madeByOf(network)}</td>
                    <StateCell network={network} />
                    <td>
                      <RowActions
                        network={network}
                        canChange={canChange}
                        open={open}
                        busy={removal.isPending}
                        onToggle={() => setOpened(open ? null : network.name)}
                        onOpen={() => setOpened(network.name)}
                        onRemove={() => setAsking({ names: [network.name], from: ASKED_FROM.row })}
                      />
                    </td>
                  </tr>
                );
                const question =
                  askedRow === network.name
                    ? [
                        <tr key={`${network.name}-ask`} className="ask-band-row">
                          <td colSpan={canChange ? COLUMNS + 1 : COLUMNS}>{band}</td>
                        </tr>,
                      ]
                    : [];
                if (!open) return [row, ...question];
                return [
                  row,
                  ...question,
                  <tr key={`${network.name}-panel`}>
                    <td colSpan={canChange ? COLUMNS + 1 : COLUMNS}>
                      <NetworkPanel host={host} network={network} networks={networks} canChange={canChange} />
                    </td>
                  </tr>,
                ];
              })}
            </tbody>
          </table>
        </div>
      </div>
      <ErrorNotice error={removal.error} />
      {creating && (
        <NewNetworkDialog
          host={host}
          networks={networks}
          onChanged={() => queryClient.invalidateQueries({ queryKey: networksKey(host.id) })}
          onClose={() => setCreating(false)}
        />
      )}
    </section>
  );
}

/** The heading while this list is the one showing. */
export function NetworksHeading({ host }: { host: HostView }) {
  const networks = useQuery(networksQuery(host.id)).data?.networks;
  return (
    <h2 id={TITLE_ID}>
      {text.title}
      {networks != null && (
        <span className="muted">
          {TEXT.separator}
          {text.summary(networks.length, host.label)}
        </span>
      )}
    </h2>
  );
}

/** Beside the containers' filters: opens the networks, and says when something was left behind. */
export function NetworksChip({
  hostId,
  active,
  onOpen,
}: {
  hostId: string;
  active: boolean;
  onOpen: (leftBehind: boolean) => void;
}) {
  const view = useQuery(networksQuery(hostId));
  const networks = view.data?.networks ?? [];
  const left = networks.filter(isCleanable).length;
  const hasLeft = left > 0;
  return (
    <button
      type="button"
      className={chipClassOf(active, hasLeft)}
      aria-pressed={active}
      onClick={() => onOpen(hasLeft)}
    >
      {text.chip} <span className="tab-count">{hasLeft ? text.chipLeft(left) : networks.length}</span>
    </button>
  );
}

/** On the line that says containers were removed: the networks that leaves behind, gone in one more click. */
export function LeftBehindOffer({ hostId, projects }: { hostId: string; projects: readonly string[] }) {
  const view = useQuery(networksQuery(hostId));
  const removal = useNetworkRemoval(hostId);
  const [dismissed, setDismissed] = useState(false);
  const left = (view.data?.networks ?? []).filter(
    (network) => isLeftBehind(network) && network.project !== null && projects.includes(network.project),
  );
  if (left.length === 0 || dismissed) return null;
  const names = left.map(({ name }) => name);
  return (
    <span className="left-behind-offer">
      <span className="text-warning">{text.offer(names)}</span>
      <button
        type="button"
        className="danger"
        disabled={removal.isPending}
        onClick={() => removal.mutate({ names }, { onSuccess: () => setDismissed(true) })}
      >
        {text.removeToo(names.length)}
      </button>
      <button type="button" className="quiet" onClick={() => setDismissed(true)}>
        {text.keepAll(names.length)}
      </button>
      {/* Gone only once the removal is accepted: a refusal is said here, both answers still offered. */}
      <ErrorNotice error={removal.error} />
    </span>
  );
}
