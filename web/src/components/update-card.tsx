import type { ReactNode } from "react";
import type { ContainerView } from "../../../src/shared/api.js";
import { TEXT } from "../constants.js";
import { imageChecks } from "../image-checks.js";
import { TimeAgo } from "./common.js";
import { Icon, type IconName } from "./icons.js";

const text = TEXT.updateCard;

/** A card of updates as it starts: its tile, its title with how many wait, a line under it, its button at the end. */
export function UpdateCardHead({
  icon,
  titleId,
  title,
  count,
  line,
  children,
}: {
  icon: IconName;
  titleId: string;
  title: string;
  count: number;
  line: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="update-card-head">
      <span className="update-tile" aria-hidden="true">
        <Icon name={icon} />
      </span>
      <div className="update-card-title">
        <div className="update-card-name">
          <h3 id={titleId}>{title}</h3>
          {count > 0 && <span className="count-pill">{count}</span>}
        </div>
        <div className="small muted">{line}</div>
      </div>
      {children}
    </header>
  );
}

/** The line over a card's rows: one tick for all of them, and what the column at their end says. */
export function SelectAll({
  total,
  ticked,
  disabled,
  column,
  onToggle,
}: {
  total: number;
  ticked: number;
  disabled: boolean;
  column: string;
  onToggle: () => void;
}) {
  const some = ticked > 0 && ticked < total;
  return (
    <div className="update-select-all">
      <label>
        <input
          type="checkbox"
          checked={ticked === total}
          ref={(box) => {
            if (box !== null) box.indeterminate = some;
          }}
          disabled={disabled}
          onChange={onToggle}
        />
        {text.selectAll(total)}
      </label>
      <span>{column}</span>
    </div>
  );
}

/** One thing to know about a card's rows, under them. */
export function UpdateNote({ children }: { children: ReactNode }) {
  return (
    <p className="update-note">
      <Icon name="info" />
      <span>{children}</span>
    </p>
  );
}

/** What a card keeps a click away, as one more line under its rows. */
export function UpdateFold({
  icon,
  title,
  open = false,
  children,
}: {
  icon: IconName;
  title: string;
  open?: boolean;
  children: ReactNode;
}) {
  return (
    <details className="update-fold" open={open}>
      <summary>
        <Icon name={icon} />
        <span>{title}</span>
      </summary>
      <div className="update-fold-body">{children}</div>
    </details>
  );
}

/** How many of a card's rows are ticked, at the end of its foot. */
export function SelectedCount({ ticked, total }: { ticked: number; total: number }) {
  return (
    <span className="update-selected small muted">
      <Icon name="check" />
      {text.selected(ticked, total)}
    </span>
  );
}

/** Every name ticked becomes none, and anything less becomes every one: what a card's one tick for all does. */
export const toggledAll = (names: readonly string[], unticked: ReadonlySet<string>): ReadonlySet<string> =>
  names.some((name) => unticked.has(name)) ? new Set() : new Set(names);

/** What the last checks know, and no more: up to date only where every image was checked and found so. */
export function CheckSummary({ containers }: { containers: readonly ContainerView[] }) {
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
