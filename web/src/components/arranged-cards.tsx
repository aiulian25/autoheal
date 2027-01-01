import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState, type ReactNode } from "react";
import { API_ROUTES, apiPath } from "../../../src/shared/api.js";
import type { ViewPreferences } from "../../../src/shared/view-preferences.js";
import { api } from "../api-client.js";
import { keepSavedPreferences, viewPreferencesQuery } from "../queries.js";
import {
  NO_ARRANGEMENT,
  arrangedCards,
  hiddenAway,
  isHidden,
  keepArrangement,
  pinnedFirst,
  shownAgain,
  storedArrangement,
  unpinned,
  type CardArrangement,
  type PlacedCard,
} from "../card-preferences.js";
import { TEXT, type CardPage } from "../constants.js";
import { Icon } from "./icons.js";

/** A card a page lets a person pin or hide: what its controls call it, and what it draws. */
export interface MovableCard extends PlacedCard {
  fixed?: false;
  title: string;
  node: ReactNode;
}

/** One that keeps its place among them. */
export interface FixedCard extends PlacedCard {
  fixed: true;
  node: ReactNode;
}

export type ArrangedCard = MovableCard | FixedCard;

const isMovable = (card: ArrangedCard): card is MovableCard => card.fixed !== true;

// What a host's saves share, so that they go one after another: this, then the host's id.
const HOST_CARDS_SAVES = "host-cards:";

export const fixedCard = (id: string, node: ReactNode): FixedCard => ({ id, fixed: true, node });

/** A page's arrangement in this browser, and whether every card's controls show just now. */
export interface PageArrangement {
  arrangement: CardArrangement;
  change: (next: CardArrangement) => void;
  arranging: boolean;
  setArranging: (arranging: boolean) => void;
  // Not yet, while what the account keeps for a host is still being read: a change made on nothing would be saved
  // in place of it, and what was pinned or hidden before would be lost.
  ready: boolean;
  // A change that is shown but that the account did not take, with a way to send it again; null once it is kept.
  unsaved: { retry: () => void } | null;
}

/**
 * A page of its own keeps its arrangement in this browser. A host's page arranges that host's cards alone and keeps the
 * choice with the person's account, never in the browser, where a key naming the host would outlive signing out. The
 * page stays drawn from one host to the next, so another host's arrangement is taken as its page opens.
 */
export function usePageArrangement(page: CardPage, hostId?: string): PageArrangement {
  const queryClient = useQueryClient();
  const perHost = hostId !== undefined;
  const preferences = useQuery({ ...viewPreferencesQuery, enabled: perHost });
  // What was chosen on this page since it opened, shown at once; until then, what the browser or the account keeps.
  const fresh = () => ({ hostId, chosen: perHost ? null : storedArrangement(page) });
  const [kept, setKept] = useState(fresh);
  const [arranging, setArranging] = useState(false);
  if (kept.hostId !== hostId) setKept(fresh());
  const save = useMutation({
    mutationFn: ({ host, next }: { host: string; next: CardArrangement }) =>
      api<ViewPreferences>("PUT", apiPath(API_ROUTES.accountHostCards, { hostId: host }), next),
    // One at a time for a host, in the order they were made: the last change is the last one the account takes.
    scope: { id: `${HOST_CARDS_SAVES}${hostId}` },
    onSuccess: (saved, { host }) => keepSavedPreferences(queryClient, saved, { hostCards: host }),
  });
  const fromAccount = perHost ? preferences.data?.hostCards[hostId] : undefined;
  const ready = !perHost || preferences.data !== undefined;
  const change = (next: CardArrangement) => {
    if (!ready) return;
    setKept({ hostId, chosen: next });
    if (!perHost) keepArrangement(page, next);
    else if (hostId !== "") save.mutate({ host: hostId, next });
  };
  const shown = kept.chosen;
  const refused = save.isError && save.variables.host === hostId && shown !== null;
  return {
    arrangement: shown ?? fromAccount ?? NO_ARRANGEMENT,
    change,
    arranging,
    setArranging,
    ready,
    unsaved: refused ? { retry: () => change(shown) } : null,
  };
}

const text = TEXT.arrange;

// Above a card while its page is arranged: its name, then pin, where there is something for it to come before, and hide.
function ArrangeBar({ card, canPin, page }: { card: MovableCard; canPin: boolean; page: PageArrangement }) {
  const { arrangement, change } = page;
  const pinned = arrangement.pinned.includes(card.id);
  // Hidden, yet shown while it needs a person.
  const hiddenHere = isHidden(arrangement, card);
  const pin = () => change(pinned ? unpinned(arrangement, card.id) : pinnedFirst(arrangement, card.id));
  const hide = () => change(hiddenHere ? shownAgain(arrangement, card.id) : hiddenAway(arrangement, card.id));
  return (
    <div className="arrange-bar" role="group" aria-label={text.controls(card.title)}>
      <span className="arrange-title">
        {card.title}
        {hiddenHere && (
          <span className="muted">
            {TEXT.separator}
            {text.pressing}
          </span>
        )}
      </span>
      <span className="arrange-buttons">
        {canPin && (
          <button
            type="button"
            className="link"
            aria-label={pinned ? text.unpinCard(card.title) : text.pinCard(card.title)}
            onClick={pin}
          >
            <Icon name="pin" />
            {pinned ? text.unpin : text.pin}
          </button>
        )}
        <button
          type="button"
          className="link"
          aria-label={hiddenHere ? text.show(card.title) : text.hideCard(card.title)}
          onClick={hide}
        >
          <Icon name={hiddenHere ? "eye" : "eyeSlashed"} />
          {hiddenHere ? text.unhide : text.hide}
        </button>
      </span>
    </div>
  );
}

/**
 * One part of a page's cards as this browser arranged them. While the page is arranged, each card that may move has its
 * controls just above it; a card keeps its place in the tree either way, so nothing in it starts over.
 */
export function CardGroup({ cards, page }: { cards: readonly ArrangedCard[]; page: PageArrangement }) {
  const canPin = cards.filter(isMovable).length > 1;
  return (
    <>
      {arrangedCards(cards, page.arrangement).flatMap((card) => {
        const drawn = <Fragment key={card.id}>{card.node}</Fragment>;
        if (!page.arranging || !isMovable(card)) {
          return [drawn];
        }
        return [<ArrangeBar key={`${card.id}-arrange`} card={card} canPin={canPin} page={page} />, drawn];
      })}
    </>
  );
}

/**
 * At a page's foot: its hidden cards, each one to show again, and the switch that shows every card's controls. A host's
 * page says whose cards they are.
 */
export function ArrangeLine({
  cards,
  page,
  hint = text.hint,
}: {
  cards: readonly ArrangedCard[];
  page: PageArrangement;
  hint?: string;
}) {
  const { arrangement, change, arranging, setArranging, ready, unsaved } = page;
  const hiddenCards = cards.filter(isMovable).filter((card) => card.pressing !== true && isHidden(arrangement, card));
  return (
    <div className={arranging ? "arrange-line arranging" : "arrange-line"}>
      {arranging && <span className="arrange-hint">{hint}</span>}
      {hiddenCards.length > 0 && (
        <span className="arrange-hidden">
          {text.hidden}
          {hiddenCards.map((card) => (
            <button
              key={card.id}
              type="button"
              className="link"
              aria-label={text.show(card.title)}
              onClick={() => change(shownAgain(arrangement, card.id))}
            >
              <Icon name="eye" />
              {card.title}
            </button>
          ))}
        </span>
      )}
      {unsaved !== null && (
        <span className="arrange-unsaved" role="alert">
          {text.notSaved}
          <button type="button" className="link" onClick={unsaved.retry}>
            {text.saveAgain}
          </button>
        </span>
      )}
      <button
        type="button"
        className={arranging ? "primary" : "link"}
        disabled={!ready}
        onClick={() => setArranging(!arranging)}
      >
        {arranging ? text.done : text.start}
      </button>
    </div>
  );
}
