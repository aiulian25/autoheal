import { type ContainerView, type HostView } from "../../../src/shared/api.js";
import { HOST_KIND } from "../../../src/shared/constants.js";
import {
  type LineJob,
  workOf,
  useFinishedJobs,
  useContainerMotion,
  bringUnderListHeader,
} from "../container-motion.js";
import { type ContainerShow, CONTAINER_SHOW, TEXT } from "../constants.js";
import { useState, useRef, useEffect, Fragment } from "react";
import { useQuery } from "@tanstack/react-query";
import { useBulkAction } from "../container-bulk.js";
import { AddContainer } from "../pages/add-container.js";
import { type BackupDialogMode, BackupDialog } from "../pages/container-backup.js";
import { NetworksHeading, NetworksChip, HostNetworks } from "../pages/host-networks.js";
import { type InspectorTabRequest, ContainerInspector } from "../pages/container-inspector.js";
import { VolumesHeading, VolumesChip, HostVolumes } from "../pages/host-volumes.js";
import { hostContainersQuery, hostJobsQuery, hostTasksQuery } from "../queries.js";
import { updateRunQuery, waitInRun } from "../update-runs.js";
import { AskBand } from "./ask-band.js";
import { ErrorNotice, Loading } from "./common.js";
import { WebLink } from "./container-actions.js";
import {
  isPersonsUpdate,
  GoneRow,
  rowClassOf,
  stateTone,
  stateOf,
  WorkingState,
  RestartsUsed,
  useRestartsReset,
  UpForCell,
  ImageCell,
  PortsCell,
  UsageCells,
  ChoiceCells,
} from "./container-cells.js";
import { type Reach, RowActions, PanelReach, ReachPanel } from "./container-row-actions.js";
import { useContainerSelection } from "./filters.js";
import { BulkBar, BULK_TEXT, toggled } from "./host-bulk-bar.js";
import { BAND_TONE, ConfirmBand } from "./confirm-band.js";
import { Icon } from "./icons.js";
import { MaintenanceBadge } from "./maintenance-dialog.js";
import { useContainerActions } from "./container-table-actions.js";
import { useSavedNote, SavedNote } from "./saved-note.js";
import { StackHead } from "./stack-head.js";
import { UpdateConfirm } from "./update-confirm.js";
import { UpdateStream, FinishedLine } from "./update-stream.js";
import {
  COLUMN_COUNT,
  groupsOf,
  HOST_PANEL,
  type HostPanel,
  matches,
  PANEL_TITLES,
  ShowChips,
  SHOWS,
  type Working,
} from "./container-table.js";

/**
 * One host's containers, stacks first: what each does when it fails and when a new image is out, set
 * in place. A container's name opens its stats beneath it, as everywhere. Live: a row shows the job at work on it,
 * an update's pull under it, and each change of its container for a moment as it happens.
 */

export function HostContainers({
  host,
  containersAsked = 0,
}: {
  host: HostView;
  // Goes up each time a person clicks the page's Containers tab, which leads back to this list.
  containersAsked?: number;
}) {
  const query = hostContainersQuery(host.id);
  const containers = useQuery(query);
  const jobs = useQuery(hostJobsQuery(host.id));
  const run = useQuery(updateRunQuery(host.id));
  const motion = useContainerMotion(containers.data, jobs.data);
  const working: Working = new Map([...motion.awaiting, ...workOf(jobs.data ?? [], containers.data ?? [])]);
  const finished = useFinishedJobs(jobs.data);
  const [show, setShow] = useState<ContainerShow>(CONTAINER_SHOW.all);
  const tasks = useQuery(hostTasksQuery(host.id));
  const heldUpdates = new Map(
    (tasks.data ?? []).filter(isPersonsUpdate).map((task) => [task.resource?.id ?? "", task] as const),
  );
  const selection = useContainerSelection();
  const saved = useSavedNote();
  const [find, setFind] = useState("");
  const [panel, setPanel] = useState<HostPanel>(HOST_PANEL.containers);
  const [networksLeftAsked, setNetworksLeftAsked] = useState(0);
  const [volumesLeftAsked, setVolumesLeftAsked] = useState(0);
  const openPanel = (next: HostPanel) => {
    if (next !== panel) setFind("");
    setPanel(next);
  };
  useEffect(() => {
    if (containersAsked > 0) openPanel(HOST_PANEL.containers);
  }, [containersAsked]);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  // The container reached into under its row, and how: one at a time.
  const [reach, setReach] = useState<{ name: string; kind: Reach } | null>(null);
  const [backingUp, setBackingUp] = useState<{ name: string; mode: BackupDialogMode } | null>(null);
  const [logsAsked, setLogsAsked] = useState<{ name: string; request: InspectorTabRequest } | null>(null);
  // The container whose used-up restarts wait for a yes before they are reset.
  const [budgetAsked, setBudgetAsked] = useState<string | null>(null);
  const restartsReset = useRestartsReset(host.id);
  const reachingOf = (name: string) => (reach?.name === name ? reach.kind : null);
  // The one being worked on keeps its row in view: the last thing opened, if two are.
  const pinnedName = reach?.name ?? selection.open;
  const pinnedRow = useRef<HTMLTableRowElement>(null);
  // A panel with buttons at its foot needs the room; stats opened by a click on the row leave that row where it is.
  useEffect(() => {
    if (reach !== null && pinnedRow.current !== null) bringUnderListHeader(pinnedRow.current);
  }, [reach?.name]);
  const toggleReach = (name: string, kind: Reach) => setReach(reachingOf(name) === kind ? null : { name, kind });
  // Once an action is asked, from a row or for the ticked ones, no tick stays behind to be acted on again by mistake.
  const clearTicks = () => setTicked(new Set());
  const bulk = useBulkAction(host.id, clearTicks);
  const { updateAsked, setUpdateAsked, canUpdate, ask, askedFirst, answerAsked, updateConfirmed, choose } =
    useContainerActions({ hostId: host.id, bulk, onSaved: saved.show });
  const list = containers.data;
  const text = TEXT.hostContainers;
  const showingContainers = panel === HOST_PANEL.containers;
  const words = showingContainers ? find.trim().toLowerCase() : "";
  const gone = new Set(motion.ghosts.map((container) => container.name));
  const found = [...(list ?? []), ...motion.held, ...motion.ghosts].filter(
    (container) => matches(container, words) && SHOWS[show](container, working),
  );
  const groups = groupsOf(found);
  // One container's question goes under its own row while that row is shown; any other under the bar.
  const askedRow =
    askedFirst?.targets.length === 1 && found.some(({ name }) => name === askedFirst.targets[0]!.name)
      ? askedFirst.targets[0]!.name
      : null;
  const askBand = askedFirst !== null && (
    <AskBand
      key={`${askedFirst.action} ${askedFirst.targets.map(({ name }) => name).join(" ")}`}
      asked={askedFirst}
      onCancel={() => answerAsked(false)}
      onConfirm={() => answerAsked(true)}
    />
  );
  // A stack job's line goes once, under its stack's header; any other job's under its row, as does a stack's own
  // container when it is shown on its own.
  const lineOwner = (job: { stack: string | null }, groupStack: string | null) =>
    job.stack === null || groupStack === null;
  const stackLine = (stack: string) =>
    [...working.values()].find((job) => job.stack === stack && job.progress !== null) ?? null;
  const ended = [...finished.values()];
  const endedForStack = (stack: string) => ended.find((job) => job.stack === stack) ?? null;
  const endedForRow = (container: ContainerView, groupStack: string | null): LineJob | null =>
    ended.find((job) =>
      job.stack === null
        ? job.containerName === container.name
        : groupStack === null && job.stack === container.composeProject,
    ) ?? null;
  // A stack's score counts all its containers, whatever the list is filtered to.
  const membersOf = (stack: string) => (list ?? []).filter((container) => container.composeProject === stack);
  // Restart stack restarts the ones Autoheal may change: the person must be let restart every one of them.
  const mayRestart = (stack: string) => membersOf(stack).some((container) => container.handsOff === null);
  const address = host.health?.address ?? null;
  // Only what the host lets Autoheal change can be ticked; ticks on containers gone since are left out.
  const tickable = groups
    .flatMap((group) => group.containers)
    .filter((container) => container.handsOff === null && !gone.has(container.name));
  const tickableIn = (stack: string) => tickable.filter((container) => container.composeProject === stack);
  const tickStack = (stack: string) => {
    const members = tickableIn(stack).map(({ name }) => name);
    const allOn = members.length > 0 && members.every((name) => ticked.has(name));
    setTicked(
      allOn ? new Set([...ticked].filter((name) => !members.includes(name))) : new Set([...ticked, ...members]),
    );
  };
  const allTicked = tickable.length > 0 && tickable.every((container) => ticked.has(container.name));
  const tickedContainers = (list ?? []).filter((container) => ticked.has(container.name));
  return (
    <section className="host-containers" aria-labelledby={PANEL_TITLES[panel]}>
      <header className="section-head">
        {panel === HOST_PANEL.networks && <NetworksHeading host={host} />}
        {panel === HOST_PANEL.volumes && <VolumesHeading host={host} />}
        {showingContainers && (
          <h2 id="host-containers-title">
            {text.title}
            <span className="muted">
              {TEXT.separator}
              {TEXT.hosts.running(host.runningCount, host.containerCount)}
            </span>
          </h2>
        )}
        <SavedNote shown={saved.shown} />
        <label className="find">
          {text.find}
          <input
            type="search"
            value={find}
            placeholder={showingContainers ? text.findPlaceholder : text.findNamePlaceholder}
            onChange={(event) => setFind(event.target.value)}
          />
        </label>
      </header>
      {list !== undefined && (
        <ShowChips
          containers={list}
          working={working}
          chosen={showingContainers ? show : null}
          onChoose={(next) => {
            openPanel(HOST_PANEL.containers);
            setShow(next);
          }}
        >
          <span className="chip-divider" aria-hidden="true" />
          <NetworksChip
            hostId={host.id}
            active={panel === HOST_PANEL.networks}
            onOpen={(leftBehind) => {
              openPanel(HOST_PANEL.networks);
              if (leftBehind) setNetworksLeftAsked((asked) => asked + 1);
            }}
          />
          <VolumesChip
            hostId={host.id}
            active={panel === HOST_PANEL.volumes}
            onOpen={(leftBehind) => {
              openPanel(HOST_PANEL.volumes);
              if (leftBehind) setVolumesLeftAsked((asked) => asked + 1);
            }}
          />
          <span className="chip-divider" aria-hidden="true" />
          {host.hostDeploy === true && !host.dryRun && <AddContainer host={host} />}
          {backingUp !== null && (
            <BackupDialog
              hostId={host.id}
              target={{ container: backingUp.name, stack: null }}
              mode={backingUp.mode}
              onClose={() => setBackingUp(null)}
            />
          )}
        </ShowChips>
      )}
      <div hidden={panel !== HOST_PANEL.networks}>
        <HostNetworks
          host={host}

          find={panel === HOST_PANEL.networks ? find : ""}
          leftAsked={networksLeftAsked}
        />
      </div>
      <div hidden={panel !== HOST_PANEL.volumes}>
        <HostVolumes
          host={host}

          find={panel === HOST_PANEL.volumes ? find : ""}
          leftAsked={volumesLeftAsked}
        />
      </div>
      <div hidden={!showingContainers}>
        <BulkBar
          hostId={host.id}
          ticked={tickedContainers}
          bulk={bulk}
          ask={ask}
          onClear={clearTicks}
          onLookAtVolumes={() => openPanel(HOST_PANEL.volumes)}
        />
        {askedRow === null && askBand}
        {list === undefined && (containers.error ? <ErrorNotice error={containers.error} /> : <Loading />)}
        {list !== undefined && (
          <div className="table-wrap container-table">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th className="tick-column">
                      <input
                        type="checkbox"
                        checked={allTicked}
                        disabled={tickable.length === 0}
                        aria-label={BULK_TEXT.tickAll}
                        onChange={() =>
                          setTicked(allTicked ? new Set() : new Set(tickable.map((container) => container.name)))
                        }
                      />
                    </th>
                    <th className="name-column">{text.container}</th>
                    <th className="state-column">{text.state}</th>
                    <th className="up-column">{text.upFor}</th>
                    <th className="image-column">{text.image}</th>
                    <th className="ports-column">{text.ports}</th>
                    <th className="cpu-column usage-cell">{TEXT.metrics.cpu}</th>
                    <th className="memory-column usage-cell">{text.ram}</th>
                    <th className="choice-column">{text.ifItFails}</th>
                    <th className="choice-column">{text.newImage}</th>
                    {<th className="actions-column">{text.actions}</th>}
                  </tr>
                </thead>
                <tbody>
                  {found.length === 0 && (
                    <tr>
                      <td colSpan={COLUMN_COUNT} className="muted">
                        {list.length === 0 ? TEXT.containers.empty : text.nothingFound}
                      </td>
                    </tr>
                  )}
                  {groups.map((group) => (
                    <Fragment key={group.stack ?? ""}>
                      {(group.stack !== null || groups.length > 1) && (
                        <tr className="group-row">
                          <th scope="rowgroup" colSpan={COLUMN_COUNT}>
                            {group.stack === null ? (
                              text.single
                            ) : (
                              <StackHead
                                hostId={host.id}
                                stack={group.stack}
                                members={membersOf(group.stack)}
                                canRestart={mayRestart(group.stack)}

                                overSsh={host.kind === HOST_KIND.ssh}
                                tick={{
                                  ticked:
                                    tickableIn(group.stack).length > 0 &&
                                    tickableIn(group.stack).every(({ name }) => ticked.has(name)),
                                  onChange: () => tickStack(group.stack!),
                                }}
                              />
                            )}
                          </th>
                        </tr>
                      )}
                      {group.stack !== null && stackLine(group.stack) !== null && (
                        <tr className="update-stream-row">
                          <td colSpan={COLUMN_COUNT}>
                            <UpdateStream
                              name={group.stack}
                              image={group.stack}
                              progress={stackLine(group.stack)!.progress!}
                            />
                          </td>
                        </tr>
                      )}
                      {group.stack !== null &&
                        stackLine(group.stack) === null &&
                        endedForStack(group.stack) !== null && (
                          <tr className="update-stream-row">
                            <td colSpan={COLUMN_COUNT}>
                              <FinishedLine job={endedForStack(group.stack)!} image={group.stack} />
                            </td>
                          </tr>
                        )}
                      {group.containers.map((container) => {
                        if (gone.has(container.name)) {
                          return <GoneRow key={container.name} container={container} />;
                        }
                        const open = selection.open === container.name;
                        const job = working.get(container.name) ?? null;
                        const waits = waitInRun(run.data ?? null, container.name);
                        return (
                          <Fragment key={container.name}>
                            <tr
                              ref={pinnedName === container.name ? pinnedRow : undefined}
                              className={rowClassOf(
                                open,
                                pinnedName === container.name,
                                job,
                                motion.motions.get(container.name),
                                askedRow === container.name || budgetAsked === container.name,
                              )}
                              aria-busy={job !== null}
                            >
                              <td className="tick-column">
                                {container.handsOff === null && (
                                  <input
                                    type="checkbox"
                                    checked={ticked.has(container.name)}
                                    aria-label={BULK_TEXT.tickOne(container.name)}
                                    onChange={() => setTicked((names) => toggled(names, container.name))}
                                  />
                                )}
                              </td>
                              <td>
                                <span className="name-cell">
                                  <button
                                    type="button"
                                    className="link container-name"
                                    title={container.name}
                                    aria-expanded={open}
                                    onClick={() => selection.toggle(container.name)}
                                  >
                                    <span className="name-text">{container.name}</span>
                                  </button>
                                  {job === null && canUpdate(container) && (
                                    <button
                                      type="button"
                                      className="icon-button update-ready"
                                      title={TEXT.hostContainers.updateBox.icon(container.name)}
                                      aria-label={TEXT.hostContainers.updateBox.icon(container.name)}
                                      aria-expanded={updateAsked?.target.name === container.name}
                                      disabled={bulk.run.isPending}
                                      onClick={(event) =>
                                        setUpdateAsked({ target: container, anchor: event.currentTarget })
                                      }
                                    >
                                      <Icon name="circleArrowUp" />
                                    </button>
                                  )}
                                  <MaintenanceBadge hostId={container.hostId} containerName={container.name} />
                                  <WebLink container={container} />
                                </span>
                              </td>
                              <td className={job === null ? stateTone(container) : undefined}>
                                {job === null ? stateOf(container) : <WorkingState job={job} />}
                                {waits !== null && <div className="state-note muted">{waits}</div>}
                                <RestartsUsed
                                  host={host}
                                  name={container.name}
                                  reset={restartsReset}
                                  onAsk={() => setBudgetAsked(container.name)}
                                />
                              </td>
                              <UpForCell container={container} />
                              <td>
                                <ImageCell container={container} held={heldUpdates.get(container.name)} />
                              </td>
                              <td>
                                <PortsCell container={container} address={address} />
                              </td>
                              <UsageCells container={container} />
                              <ChoiceCells
                                container={container}
                                onChange={(change) => choose.mutate({ names: [container.name], ...change })}
                              />
                              <td>
                                <RowActions
                                  onBackup={(mode) => setBackingUp({ name: container.name, mode })}
                                  host={host}
                                  container={container}
                                  open={open}
                                  reaching={reachingOf(container.name)}
                                  busy={bulk.run.isPending}
                                  ask={ask}
                                  onToggle={() => selection.toggle(container.name)}
                                  onLogs={() =>
                                    setLogsAsked({
                                      name: container.name,
                                      request: { tab: "logs", count: (logsAsked?.request.count ?? 0) + 1 },
                                    })
                                  }
                                  onReach={(kind) => toggleReach(container.name, kind)}
                                />
                              </td>
                            </tr>
                            {askedRow === container.name && (
                              <tr className="ask-band-row">
                                <td colSpan={COLUMN_COUNT}>{askBand}</td>
                              </tr>
                            )}
                            {budgetAsked === container.name && (
                              <tr className="ask-band-row">
                                <td colSpan={COLUMN_COUNT}>
                                  <ConfirmBand
                                    title={TEXT.actions.askBand.resetTitle(container.name)}
                                    tone={BAND_TONE.warning}
                                    icon="rotateCw"
                                    warning={TEXT.actions.askBand.resetMeans}
                                    confirmLabel={TEXT.actions.askBand.resetButton}
                                    onCancel={() => setBudgetAsked(null)}
                                    onConfirm={() => {
                                      setBudgetAsked(null);
                                      restartsReset.mutate(container.name);
                                    }}
                                  />
                                </td>
                              </tr>
                            )}
                            {job !== null && job.progress !== null && lineOwner(job, group.stack) && (
                              <tr className="update-stream-row">
                                <td colSpan={COLUMN_COUNT}>
                                  <UpdateStream name={container.name} image={container.image} progress={job.progress} />
                                </td>
                              </tr>
                            )}
                            {job === null && endedForRow(container, group.stack) !== null && (
                              <tr className="update-stream-row">
                                <td colSpan={COLUMN_COUNT}>
                                  <FinishedLine job={endedForRow(container, group.stack)!} image={container.image} />
                                </td>
                              </tr>
                            )}
                            {open && (
                              <tr className="inspector-row">
                                <td colSpan={COLUMN_COUNT}>
                                  <ContainerInspector
                                    container={container}
                                    siblings={list}
                                    arrived={selection.arrived === container.name}
                                    tabRequest={logsAsked?.name === container.name ? logsAsked.request : null}
                                    tools={(files) => (
                                      <PanelReach
                                        host={host}
                                        container={container}
                                        reaching={reachingOf(container.name)}
                                        onReach={(kind) => toggleReach(container.name, kind)}
                                        files={files}
                                      />
                                    )}
                                  />
                                </td>
                              </tr>
                            )}
                            {reach?.name === container.name && (
                              <tr className="reach-row">
                                <td colSpan={COLUMN_COUNT}>
                                  <ReachPanel
                                    reach={reach.kind}
                                    hostId={host.id}
                                    containerName={container.name}
                                    composeProject={container.composeProject}
                                    keptByHost={container.handsOff !== null}
                                    onClose={() => setReach(null)}
                                  />
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {bulk.impact}
        {updateAsked && (
          <UpdateConfirm
            key={updateAsked.target.name}
            hostId={host.id}
            container={updateAsked.target}
            anchor={updateAsked.anchor}
            onCancel={() => setUpdateAsked(null)}
            onConfirm={(previews) => updateConfirmed(updateAsked.target, previews)}
          />
        )}
        <ErrorNotice error={choose.error} />
      </div>
    </section>
  );
}
