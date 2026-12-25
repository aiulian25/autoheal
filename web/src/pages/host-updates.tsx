import { RolloutPlan } from "../components/rollout-plan.js";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { hasUpdate, type ContainerView, type HostView } from "../../../src/shared/api.js";
import { CONTAINER_STATE_RUNNING } from "../../../src/shared/constants.js";
import { ErrorNotice, TimeAgo } from "../components/common.js";
import { ImageVersions } from "../components/container-actions.js";
import { NewerVersions } from "../components/newer-versions.js";
import { Icon } from "../components/icons.js";
import { SelectAll, SelectedCount, toggledAll, UpdateCardHead, UpdateNote } from "../components/update-card.js";
import { TEXT } from "../constants.js";
import { capitalized } from "../format.js";
import { imageChecks } from "../image-checks.js";
import { hostContainersQuery } from "../queries.js";
import { runLine, stateIn, useUpdateRun } from "../update-runs.js";
import { waitingUpdates } from "./fleet-page.js";
import { HostPackages } from "./host-packages.js";

/** What the last checks know, and no more: up to date only where every image was checked and found so. */
function CheckSummary({ containers }: { containers: readonly ContainerView[] }) {
  const text = TEXT.containerImages;
  const checks = imageChecks(containers);
  if (containers.length === 0) return <p className="muted">{text.noContainers}</p>;
  if (checks.watched === 0) return <p className="muted">{text.allOff}</p>;
  if (checks.allCurrent) {
    return (
      <p className="muted">
        {text.allCurrent} <TimeAgo timestamp={checks.oldestCheckAt} />.
      </p>
    );
  }
  return (
    <>
      {checks.notChecked > 0 && <p className="muted">{text.notChecked(checks.notChecked)}</p>}
      {checks.failed > 0 && <p className="muted">{text.checkFailed(checks.failed)}</p>}
    </>
  );
}

/** Whether it runs, at the end of its row: green while it does. */
function ContainerState({ container }: { container: ContainerView }) {
  const running = container.state === CONTAINER_STATE_RUNNING;
  return (
    <span className={`update-kind small ${running ? "text-good" : "muted"}`}>
      <span className={`status-dot${running ? "" : " off"}`} />
      {capitalized(container.state)}
    </span>
  );
}

// When the oldest of the last checks was, under the card's title; nothing before any image was checked.
function ImagesCheckedLine({ containers }: { containers: readonly ContainerView[] }) {
  const checkedAt = containers.flatMap(({ update }) => (update.checkedAt === null ? [] : [update.checkedAt]));
  if (checkedAt.length === 0) return null;
  return (
    <>
      {TEXT.updateCard.checked} <TimeAgo timestamp={Math.min(...checkedAt)} />
    </>
  );
}

/**
 * New images for the host's containers, each ticked to begin with, and the way to apply the ticked ones:
 * one at a time, the rest waiting if one does not come back healthy.
 */
function ContainerImages({ host }: { host: HostView }) {
  const containers = useQuery(hostContainersQuery(host.id));
  const { run: latest, review, impact, busy, error } = useUpdateRun(host.id);
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const text = TEXT.containerImages;
  // Protected or kept aside, a container is never updated from here.
  const waiting = (containers.data ?? []).filter(
    (container: ContainerView) => hasUpdate(container) && container.handsOff === null,
  );
  const newImages = (containers.data ?? []).filter(hasUpdate).length;
  const names = waiting.map(({ name }) => name);
  const selected = names.filter((name) => !unticked.has(name));
  const toggle = (name: string) =>
    setUnticked(
      unticked.has(name) ? new Set([...unticked].filter((other) => other !== name)) : new Set([...unticked, name]),
    );
  return (
    <section className="card update-card images" aria-labelledby="container-images-title">
      <UpdateCardHead
        icon="box"
        titleId="container-images-title"
        title={text.title}
        count={waiting.length}
        line={<ImagesCheckedLine containers={containers.data ?? []} />}
      />
      <div className="update-card-body">
        {containers.data !== undefined && <CheckSummary containers={containers.data} />}
        {newImages > 0 && host.dryRun === true && <p className="muted">{text.watching(newImages)}</p>}
      </div>
      {waiting.length > 0 && (
        <>
          <SelectAll
            total={waiting.length}
            ticked={selected.length}
            disabled={busy}
            column={text.status}
            onToggle={() => setUnticked(toggledAll(names, unticked))}
          />
          <ul className="update-rows">
            {waiting.map((container) => {
              const state = stateIn(latest, container.name);
              return (
                <li key={container.name} className="update-row">
                  <input
                    type="checkbox"
                    checked={!unticked.has(container.name)}
                    disabled={busy}
                    onChange={() => toggle(container.name)}
                    aria-label={text.selectOne(container.name)}
                  />
                  <span className="update-what">
                    <strong>{container.name}</strong>
                    <ImageVersions container={container} />
                    {state !== null && <span className="small faint">{text.states[state]}</span>}
                  </span>
                  <ContainerState container={container} />
                </li>
              );
            })}
          </ul>
          <UpdateNote>{text.recreates}</UpdateNote>
        </>
      )}
      <div className="update-card-body">
        {latest !== null && <p className="small muted">{runLine(latest)}</p>}
        <NewerVersions host={host} containers={containers.data ?? []} />
      </div>
      {waiting.length > 0 && (
        <footer className="update-card-foot">
          <button
            type="button"
            className="primary"
            disabled={selected.length === 0 || busy}
            onClick={() => review(selected)}
          >
            {text.review(selected.length)}
            <Icon name="arrowRight" />
          </button>
          <SelectedCount ticked={selected.length} total={waiting.length} />
        </footer>
      )}
      {impact}
      <ErrorNotice error={error} />
    </section>
  );
}

// A host that reports itself but no packages: a containers-only runner (a Synology), which reads none of its files.
const reportsNoPackages = (host: HostView) => host.health !== null && (host.health.packages ?? null) === null;

/** What waits to be updated on a host: its containers' images, and its own packages where it reports them. */
export function HostUpdates({ host }: { host: HostView }) {
  const containers = useQuery(hostContainersQuery(host.id));
  const waiting = waitingUpdates(host, containers.data ?? []);
  return (
    <section className="host-updates" aria-labelledby="host-updates-title">
      <header className="updates-head">
        <h2 id="host-updates-title">{TEXT.containerImages.heading}</h2>
        {waiting > 0 && <span className="small muted">{TEXT.updateCard.available(waiting)}</span>}
      </header>
      {host.docker !== false && <RolloutPlan hostId={host.id} />}
      <div className="update-cards">
        {host.docker !== false && <ContainerImages host={host} />}
        {!reportsNoPackages(host) && <HostPackages hostId={host.id} />}
      </div>
    </section>
  );
}
