import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { API_ROUTES, apiPath, type HostView, type HostVolumesView, type JobView } from "../../../src/shared/api.js";
import { JOB_ACTION, JOB_STATUS } from "../../../src/shared/constants.js";
import {
  VOLUME_STATE,
  isCleanableVolume,
  isRemovableVolume,
  volumeRemovalConsent,
  volumeState,
  type VolumeRemoval,
  type VolumeReport,
  type VolumeState,
} from "../../../src/shared/volumes.js";
import { api } from "../api-client.js";
import { ErrorNotice, Loading } from "../components/common.js";
import { ConfirmBand, FACT_TONE, type BandFact } from "../components/confirm-band.js";
import { JobProblem, isWaiting, useFollowedJob } from "../components/container-actions.js";
import { Icon } from "../components/icons.js";
import { INVENTORY_REFRESH_MILLISECONDS, JOB_REFRESH_MILLISECONDS, TEXT } from "../constants.js";
import { chipClassOf, toggled } from "./resource-chips.js";
import { NewVolumeDialog } from "./new-volume.js";
import {
  sizeText,
  VolumeName,
  Members,
  sizeOf,
  madeByOf,
  STATE_CLASS,
  stateLine,
  VolumePanel,
} from "./volume-panel.js";

const text = TEXT.hostVolumes;

const SECTION_ID = "host-volumes";
const COLUMNS = 6;

const TITLE_ID = "host-volumes-title";
const VOLUME_COLUMNS = 7;
const volumesKey = (hostId: string) => ["host-volumes", hostId];
const volumesQuery = (hostId: string) => ({
  queryKey: volumesKey(hostId),
  queryFn: () => api<HostVolumesView>("GET", apiPath(API_ROUTES.hostVolumes, { hostId })),
  refetchInterval: (query: { state: { data: HostVolumesView | undefined } }) => {
    const job = query.state.data?.lastJob;
    return job && isWaiting(job) ? JOB_REFRESH_MILLISECONDS : INVENTORY_REFRESH_MILLISECONDS;
  },
});

function useVolumeRemoval(hostId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (volumeRemoval: VolumeRemoval) =>
      api<JobView>("POST", apiPath(API_ROUTES.hostActions, { hostId }), {
        action: JOB_ACTION.removeVolumes,
        volumeRemoval,
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: volumesKey(hostId) }),
  });
}

const totalOf = (volumes: readonly VolumeReport[]) =>
  volumes.reduce((total, { sizeBytes }) => total + (sizeBytes ?? 0), 0);

const ORDER: readonly VolumeState[] = [
  VOLUME_STATE.leftBehind,
  VOLUME_STATE.notUsed,
  VOLUME_STATE.projectStillHere,
  VOLUME_STATE.otherTool,
  VOLUME_STATE.keptForStopped,
  VOLUME_STATE.inUse,
  VOLUME_STATE.autohealOwn,
];
const inOrder = (volumes: readonly VolumeReport[]) =>
  volumes.toSorted(
    (first, second) =>
      ORDER.indexOf(volumeState(first)) - ORDER.indexOf(volumeState(second)) ||
      (second.sizeBytes ?? 0) - (first.sizeBytes ?? 0) ||
      first.name.localeCompare(second.name),
  );

const FILTERS = {
  all: () => true,
  notUsed: (volume: VolumeReport) => !volume.own && volume.members.length === 0,
  inUse: (volume: VolumeReport) => !volume.own && volume.members.length > 0,
  autohealOwn: (volume: VolumeReport) => volume.own,
};
type Filter = keyof typeof FILTERS;
const FILTER_NAMES = Object.keys(FILTERS) as Filter[];

// Where a removal was asked from, which is where its question shows: a volume's own row, or the bar that acts on the
// ticked ones.
const ASKED_FROM = { row: "row", bar: "bar" } as const;
interface AskedRemoval {
  names: readonly string[];
  from: (typeof ASKED_FROM)[keyof typeof ASKED_FROM];
}

const isEmpty = ({ sizeBytes }: VolumeReport) => sizeBytes === 0;
const isCounted = ({ sizeBytes }: VolumeReport) => sizeBytes !== null;
const rowClass = (ticked: boolean, asked: boolean) =>
  [ticked ? "selected" : null, asked ? "asked-first" : null].filter((name) => name !== null).join(" ") || undefined;

function goesOf({ sizeBytes }: VolumeReport): string {
  if (sizeBytes === null) return text.ask.goesNotCounted;
  return sizeBytes === 0 ? text.ask.goesEmpty : text.ask.goesSize(sizeText(sizeBytes));
}

// What goes and whose it was. Of several: what is known in all, and how many could not be counted, said apart, as
// a size nobody counted is not nothing.
function removalFacts(asked: readonly VolumeReport[], hostLabel: string): BandFact[] {
  const [only] = asked;
  if (asked.length === 1 && only !== undefined) {
    return [
      { tone: FACT_TONE.goes, fact: goesOf(only) },
      { tone: FACT_TONE.now, fact: text.ask.madeOn(madeByOf(only), hostLabel) },
    ];
  }
  const counted = asked.filter(isCounted);
  const notCounted = asked.length - counted.length;
  return [
    { tone: FACT_TONE.goes, fact: text.ask.goesThese(asked.map(({ name }) => name)) },
    ...(counted.length === 0
      ? []
      : [{ tone: FACT_TONE.goes, fact: text.ask.goesTotal(sizeText(totalOf(counted)), counted.length) }]),
    ...(notCounted === 0 ? [] : [{ tone: FACT_TONE.goes, fact: text.ask.notCounted(notCounted) }]),
    { tone: FACT_TONE.now, fact: text.ask.onHost(hostLabel) },
  ];
}

// What must be known before a yes: another tool's claim on it first, then that nothing brings its data back.
function cautionOf(asked: readonly VolumeReport[]): string {
  const [only] = asked;
  if (asked.length === 1 && only?.ownedBy != null) return text.ask.other(only.ownedBy);
  return asked.every(isEmpty) ? text.ask.mayBeWanted : text.ask.forGood(asked.length);
}

function confirmLabelOf(asked: readonly VolumeReport[]): string {
  if (asked.length > 1) return text.ask.removeMany(asked.length);
  return asked.every(isEmpty) ? text.ask.removeOne : text.ask.removeOneWithData;
}

/** Every Docker volume on a host: what it holds, who uses it, and only what cannot hurt cleared in one click. */
export function HostVolumes({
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
  const view = useQuery(volumesQuery(host.id));
  const removal = useVolumeRemoval(host.id);
  // The removal that was accepted, by its own id: a creation or another removal since does not take its place.
  const removed = useFollowedJob(removal.data);
  const answered = removed.job !== null && !isWaiting(removed.job);
  useEffect(() => {
    if (answered) void queryClient.invalidateQueries({ queryKey: volumesKey(host.id) });
  }, [answered]);
  const [filter, setFilter] = useState<Filter>("all");
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [opened, setOpened] = useState<{ name: string; looking: boolean } | null>(null);
  const [asking, setAsking] = useState<AskedRemoval | null>(null);
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    if (leftAsked > 0) setFilter("notUsed");
  }, [leftAsked]);
  const data = view.data;
  if (data === undefined) {
    return view.error ? <ErrorNotice error={view.error} /> : <Loading />;
  }
  const volumes = data.volumes;
  // A yes covers each volume as it was shown: one shown as empty goes only if the host still finds it empty.
  const remove = (shown: readonly VolumeReport[]) => {
    removal.mutate(volumeRemovalConsent(shown));
    setTicked(new Set());
    setAsking(null);
  };
  // Nothing to lose goes at once; anything else is asked about first, with the facts.
  const removeOrAsk = (chosen: readonly VolumeReport[], from: AskedRemoval["from"]) => {
    if (chosen.every(isCleanableVolume)) remove(chosen);
    else setAsking({ names: chosen.map(({ name }) => name), from });
  };
  if (volumes === null) {
    return (
      <section id={SECTION_ID} className="section host-networks" aria-labelledby={TITLE_ID}>
        <p className="muted">{text.notReported}</p>
      </section>
    );
  }
  const canChange = host.dryRun === false;
  const cleanable = volumes.filter(isCleanableVolume);
  const chosen = volumes.filter((volume) => ticked.has(volume.name));
  const words = find.trim().toLowerCase();
  const shown = inOrder(volumes.filter(FILTERS[filter]).filter(({ name }) => name.toLowerCase().includes(words)));
  // The question keeps to the volumes it named, as they are now: one gone since, or with a container on it since, is
  // no longer part of it, and with none left there is nothing to ask.
  const asked = volumes.filter((volume) => asking?.names.includes(volume.name) === true && isRemovableVolume(volume));
  const [onlyAsked] = asked;
  const askedRow =
    asking?.from === ASKED_FROM.row && asked.length === 1 && shown.some(({ name }) => name === onlyAsked?.name)
      ? (onlyAsked?.name ?? null)
      : null;
  const band = onlyAsked !== undefined && (
    <ConfirmBand
      key={asked.map(({ name }) => name).join(" ")}
      title={asked.length === 1 ? text.ask.one(onlyAsked.name) : text.ask.many(asked.length)}
      icon="trash"
      facts={removalFacts(asked, host.label)}
      warning={cautionOf(asked)}
      confirmLabel={confirmLabelOf(asked)}
      {...(asked.length === 1
        ? {
            extra: (
              <button type="button" onClick={() => setOpened({ name: onlyAsked.name, looking: true })}>
                {text.ask.lookInside}
              </button>
            ),
          }
        : {})}
      busy={removal.isPending}
      onCancel={() => setAsking(null)}
      onConfirm={() => remove(asked)}
    />
  );
  const succeeded = answered && removed.job?.status === JOB_STATUS.succeeded;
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
              {text.filters[name]} <span className="tab-count">{volumes.filter(FILTERS[name]).length}</span>
            </button>
          ))}
        </div>
        {canChange && (
          <span className="row">
            {cleanable.length > 0 && (
              <button type="button" className="primary" disabled={removal.isPending} onClick={() => remove(cleanable)}>
                {text.cleanUp(cleanable.length)}
              </button>
            )}
            <button type="button" className="add-container" onClick={() => setCreating(true)}>
              <Icon name="plus" />
              {text.newVolume}
            </button>
          </span>
        )}
      </div>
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
            onClick={() => removeOrAsk(chosen, ASKED_FROM.bar)}
          >
            {text.remove(chosen.length)}
          </button>
          {chosen.every(isCleanableVolume) && <span className="muted">{text.noQuestion}</span>}
        </div>
      )}
      {askedRow === null && band}
      {succeeded && (
        <p className="small" role="status">
          {removed.job?.outcome}
        </p>
      )}
      <JobProblem job={removed.job} lost={removed.lost} />
      <div className="table-wrap">
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                {canChange && <th className="tick-column" />}
                <th>{text.columns.name}</th>
                <th>{text.columns.who}</th>
                <th>{text.columns.holds}</th>
                <th>{text.columns.madeBy}</th>
                <th>{text.columns.state}</th>
                <th>{text.columns.actions}</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr>
                  <td colSpan={VOLUME_COLUMNS} className="muted">
                    {text.nothingFound}
                  </td>
                </tr>
              )}
              {shown.flatMap((volume) => {
                const open = opened?.name === volume.name;
                const removable = isRemovableVolume(volume);
                const tickable = removable && volume.ownedBy === null;
                const row = (
                  <tr key={volume.name} className={rowClass(ticked.has(volume.name), askedRow === volume.name)}>
                    {canChange && (
                      <td className="tick-column">
                        {tickable && (
                          <input
                            type="checkbox"
                            checked={ticked.has(volume.name)}
                            aria-label={text.tick(volume.name)}
                            onChange={() => setTicked(toggled(ticked, volume.name))}
                          />
                        )}
                      </td>
                    )}
                    <td>
                      <VolumeName volume={volume} />
                    </td>
                    <td>
                      <Members volume={volume} />
                    </td>
                    <td className="muted">{sizeOf(volume)}</td>
                    <td className="muted">{madeByOf(volume)}</td>
                    <td className={STATE_CLASS[volumeState(volume)] ?? "muted"}>{stateLine(volume)}</td>
                    <td>
                      <span className="network-actions">
                        <button
                          type="button"
                          className="icon-button"
                          title={text.open(volume.name)}
                          aria-label={text.open(volume.name)}
                          aria-expanded={open}
                          onClick={() => setOpened(open ? null : { name: volume.name, looking: false })}
                        >
                          <Icon name="eye" />
                        </button>
                        {volume.own ? (
                          <span className="locked" title={text.lockedNote}>
                            <Icon name="lock" />
                          </span>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="icon-button"
                              title={text.look(volume.name)}
                              aria-label={text.look(volume.name)}
                              onClick={() => setOpened({ name: volume.name, looking: true })}
                            >
                              <Icon name="folder" />
                            </button>
                            {canChange && (
                              <button
                                type="button"
                                className="icon-button icon-danger"
                                title={removable ? text.removeOne(volume.name) : text.busy}
                                aria-label={text.removeOne(volume.name)}
                                disabled={!removable || removal.isPending}
                                onClick={() => removeOrAsk([volume], ASKED_FROM.row)}
                              >
                                <Icon name="trash" />
                              </button>
                            )}
                          </>
                        )}
                      </span>
                    </td>
                  </tr>
                );
                const question =
                  askedRow === volume.name
                    ? [
                        <tr key={`${volume.name}-ask`} className="ask-band-row">
                          <td colSpan={canChange ? COLUMNS + 1 : COLUMNS}>{band}</td>
                        </tr>,
                      ]
                    : [];
                if (!open) return [row, ...question];
                return [
                  row,
                  ...question,
                  <tr key={`${volume.name}-panel`}>
                    <td colSpan={canChange ? COLUMNS + 1 : COLUMNS}>
                      <VolumePanel
                        hostId={host.id}
                        volume={volume}
                        looking={opened.looking}
                        onLook={() => setOpened({ name: volume.name, looking: true })}
                      />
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
        <NewVolumeDialog
          host={host}
          volumes={volumes}
          onChanged={() => queryClient.invalidateQueries({ queryKey: volumesKey(host.id) })}
          onClose={() => setCreating(false)}
        />
      )}
    </section>
  );
}

/** The heading while this list is the one showing. */
export function VolumesHeading({ host }: { host: HostView }) {
  const volumes = useQuery(volumesQuery(host.id)).data?.volumes;
  return (
    <h2 id={TITLE_ID}>
      {text.title}
      {volumes != null && (
        <span className="muted">
          {TEXT.separator}
          {text.summary(volumes.length, host.label, sizeText(totalOf(volumes)))}
        </span>
      )}
    </h2>
  );
}

/** Beside the containers' filters: opens the volumes, and says when something truly empty was left behind. */
export function VolumesChip({
  hostId,
  active,
  onOpen,
}: {
  hostId: string;
  active: boolean;
  onOpen: (leftBehind: boolean) => void;
}) {
  const view = useQuery(volumesQuery(hostId));
  const volumes = view.data?.volumes ?? [];
  const empty = volumes.filter(isCleanableVolume).length;
  const hasEmpty = empty > 0;
  return (
    <button
      type="button"
      className={chipClassOf(active, hasEmpty)}
      aria-pressed={active}
      onClick={() => onOpen(hasEmpty)}
    >
      {text.chip} <span className="tab-count">{hasEmpty ? text.chipEmpty(empty) : volumes.length}</span>
    </button>
  );
}

/** On the line that says containers were removed: the volumes they leave. Only what is empty goes in one click. */
export function VolumesLeftOffer({
  hostId,
  projects,
  names,
  onLook,
}: {
  hostId: string;
  projects: readonly string[];
  names: readonly string[];
  onLook: () => void;
}) {
  const view = useQuery(volumesQuery(hostId));
  const removal = useVolumeRemoval(hostId);
  const [dismissed, setDismissed] = useState(false);
  const left = (view.data?.volumes ?? []).filter(
    (volume) =>
      isRemovableVolume(volume) &&
      (names.includes(volume.name) || (volume.project !== null && projects.includes(volume.project))),
  );
  if (left.length === 0 || dismissed) return null;
  const empty = left.filter(isCleanableVolume);
  const others = left.filter((volume) => !isCleanableVolume(volume));
  const described = others.map((volume) =>
    volume.sizeBytes === null ? volume.name : `${volume.name}, ${sizeText(volume.sizeBytes)}`,
  );
  return (
    <span className="left-behind-offer">
      <span className="text-warning">{text.offer(empty.length, described)}</span>
      {empty.length > 0 && (
        <button
          type="button"
          className="danger"
          disabled={removal.isPending}
          onClick={() => removal.mutate(volumeRemovalConsent(empty))}
        >
          {text.removeEmpty(empty.length)}
        </button>
      )}
      {others.length > 0 && (
        <button type="button" onClick={onLook}>
          {text.lookOthers(others.length)}
        </button>
      )}
      <button type="button" className="quiet" onClick={() => setDismissed(true)}>
        {text.keep(left.length)}
      </button>
    </span>
  );
}
