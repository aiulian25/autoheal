import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { API_ROUTES, apiPath, type HostImagesView, type HostView, type JobView } from "../../../src/shared/api.js";
import { BYTES_PER_KILOBYTE, JOB_ACTION } from "../../../src/shared/constants.js";
import type { UnusedImage } from "../../../src/shared/protocol.js";
import { api } from "../api-client.js";
import { ErrorNotice, Loading, TimeAgo } from "../components/common.js";
import { ConfirmBand, FACT_TONE, type BandFact } from "../components/confirm-band.js";
import { LatestJob, isWaiting } from "../components/container-actions.js";
import { INVENTORY_REFRESH_MILLISECONDS, JOB_REFRESH_MILLISECONDS, TEXT } from "../constants.js";
import { bytes, shortImageId } from "../format.js";
import { imageForecast } from "../image-forecast.js";
import { hostControlQuery } from "./host-control.js";
import type { RegistryCredentialView } from "../../../src/shared/registry-credentials.js";
import { registryCredentialsQuery } from "../queries.js";

const hostImagesQuery = (hostId: string) => ({
  queryKey: ["host-images", hostId],
  queryFn: () => api<HostImagesView>("GET", apiPath(API_ROUTES.hostImages, { hostId })),
});

const sizeText = (sizeBytes: number) => bytes(sizeBytes, BYTES_PER_KILOBYTE);
// Where its question shows: under the buttons above the list, or under the row of the one image it was asked for.
const ASKED_FROM = { above: "above", row: "row" } as const;
interface AskedRemoval {
  ids: readonly string[];
  from: (typeof ASKED_FROM)[keyof typeof ASKED_FROM];
}
// Tick, image, size, unused since and remove: the row a question for one image spans.
const REMOVABLE_COLUMNS = 5;

/** What this host may read from a private registry, so an image it cannot read is understandable. */
const scopesFor = (credentials: RegistryCredentialView[] | undefined, hostId: string) =>
  (credentials ?? [])
    .filter(({ hostIds }) => hostIds.length === 0 || hostIds.includes(hostId))
    .map((credential) =>
      credential.repository === null ? credential.registry : `${credential.registry}/${credential.repository}`,
    );
const totalOf = (images: readonly UnusedImage[]) => images.reduce((total, image) => total + image.sizeBytes, 0);

// Its names; where it came from, for one a newer pull took the name from; its id when Docker knows neither.
function nameOf(image: UnusedImage): string {
  if (image.tags.length > 0) {
    return image.tags.join(", ");
  }
  return image.repository === null ? shortImageId(image.id) : TEXT.hostImages.untagged(image.repository);
}

// What goes, and where: one image by its size, several by their count and what they hold in all.
function removalFacts(asked: readonly UnusedImage[], hostLabel: string): BandFact[] {
  const [only] = asked;
  const goes =
    asked.length === 1 && only !== undefined
      ? TEXT.hostImages.ask.goesOne(sizeText(only.sizeBytes))
      : TEXT.hostImages.ask.goesMany(asked.length, sizeText(totalOf(asked)));
  return [
    { tone: FACT_TONE.goes, fact: goes },
    { tone: FACT_TONE.now, fact: TEXT.hostImages.ask.onHost(hostLabel) },
    { tone: FACT_TONE.kept, fact: TEXT.hostImages.ask.pulledAgain },
  ];
}

// An image an update kept is the way back by hand: said beside the answers, for one and for how many of several.
function keptWarning(asked: readonly UnusedImage[]): string | undefined {
  const kept = asked.filter((image) => image.keptByUpdate).length;
  if (kept === 0) return undefined;
  return asked.length === 1 ? TEXT.hostImages.ask.keptOne : TEXT.hostImages.ask.keptSome(kept);
}

/** Which private registries this host reads with a stored credential; nothing where it reads only public ones. */
function RegistryScopeNote({ scopes }: { scopes: string[] }) {
  if (scopes.length === 0) {
    return null;
  }
  return (
    <p className="muted small">
      {TEXT.registries.scopeHere}
      {TEXT.separator}
      <span className="mono">{scopes.join(TEXT.listComma)}</span>
    </p>
  );
}

// The list follows a removal on its way closely, and otherwise refreshes as the containers do.
const refreshOf = (view: HostImagesView | undefined) =>
  view?.lastRemoval && isWaiting(view.lastRemoval) ? JOB_REFRESH_MILLISECONDS : INVENTORY_REFRESH_MILLISECONDS;

/**
 * The images no container on a host uses, newest first: removed one by one from their rows, the selected
 * ones, or all of them. The host's runner removes only what is still unused when the removal reaches it.
 */
export function HostImages({ host }: { host: HostView }) {
  const queryClient = useQueryClient();
  const query = hostImagesQuery(host.id);
  const view = useQuery({ ...query, refetchInterval: (current) => refreshOf(current.state.data) });
  // The host's clean-up settings say when each image may first go, or why it stays.
  const control = useQuery(hostControlQuery(host.id));
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [asking, setAsking] = useState<AskedRemoval | null>(null);
  const credentials = useQuery(registryCredentialsQuery);
  const remove = useMutation({
    mutationFn: (images: readonly UnusedImage[]) =>
      api<JobView>("POST", apiPath(API_ROUTES.hostActions, { hostId: host.id }), {
        action: JOB_ACTION.removeImages,
        images: images.map((image) => image.id),
      }),
    onSuccess: () => {
      setSelected(new Set());
      void queryClient.invalidateQueries({ queryKey: query.queryKey });
    },
  });
  const data = view.data;
  if (data === undefined) {
    return view.error ? <ErrorNotice error={view.error} /> : <Loading />;
  }
  const images = data.images ?? [];
  // A host that only watches removes nothing: there is nothing to pick there.
  const watching = host.dryRun !== false;
  const canRemove = !watching;
  const chosen = images.filter((image) => selected.has(image.id));
  const allChosen = images.length > 0 && chosen.length === images.length;
  const toggle = (id: string) =>
    setSelected((current) =>
      current.has(id) ? new Set([...current].filter((other) => other !== id)) : new Set([...current, id]),
    );
  const ask = (picked: readonly UnusedImage[], from: AskedRemoval["from"]) =>
    setAsking({ ids: picked.map((image) => image.id), from });
  // The question keeps to the images it named that are still unused: one a container took up since is no longer
  // part of it, and with none left there is nothing to ask.
  const asked = images.filter((image) => asking?.ids.includes(image.id) === true);
  const [onlyAsked] = asked;
  const askedRow = asking?.from === ASKED_FROM.row && asked.length === 1 ? (onlyAsked?.id ?? null) : null;
  const kept = keptWarning(asked);
  const band = onlyAsked !== undefined && (
    <ConfirmBand
      key={asked.map((image) => image.id).join(" ")}
      title={asked.length === 1 ? TEXT.hostImages.ask.one(nameOf(onlyAsked)) : TEXT.hostImages.ask.many(asked.length)}
      icon="trash"
      facts={removalFacts(asked, host.label)}
      {...(kept === undefined ? {} : { warning: kept })}
      confirmLabel={asked.length === 1 ? TEXT.hostImages.ask.removeOne : TEXT.hostImages.ask.removeMany(asked.length)}
      busy={remove.isPending}
      onCancel={() => setAsking(null)}
      onConfirm={() => {
        setAsking(null);
        remove.mutate(asked);
      }}
    />
  );
  return (
    <section className="section" aria-labelledby="host-images-title">
      <div className="row spread">
        <div className="stack">
          <h2 id="host-images-title">{TEXT.hostImages.title}</h2>
          <p className="muted small">{TEXT.hostImages.explanation}</p>
        </div>
        {images.length > 0 && (
          <span className="small muted">{TEXT.hostImages.summary(images.length, sizeText(totalOf(images)))}</span>
        )}
      </div>
      {<RegistryScopeNote scopes={scopesFor(credentials.data, host.id)} />}
      {data.images === null && <p className="muted">{TEXT.hostImages.notReported}</p>}
      {data.images?.length === 0 && <p className="muted">{TEXT.hostImages.none}</p>}
      {images.length > 0 && watching && <p className="muted small">{TEXT.hostControl.watchOnly}</p>}
      {images.length > 0 && canRemove && (
        <div className="row" role="group" aria-label={TEXT.hostImages.actions}>
          <button
            type="button"
            disabled={chosen.length === 0 || remove.isPending}
            onClick={() => ask(chosen, ASKED_FROM.above)}
          >
            {TEXT.hostImages.removeSelected(chosen.length)}
          </button>
          <button
            type="button"
            className="danger"
            disabled={remove.isPending}
            onClick={() => ask(images, ASKED_FROM.above)}
          >
            {TEXT.hostImages.removeAll}
          </button>
        </div>
      )}
      {askedRow === null && band}
      {images.length > 0 && (
        <div className="table-wrap host-images">
          <table>
            <thead>
              <tr>
                {canRemove && (
                  <th>
                    <input
                      type="checkbox"
                      checked={allChosen}
                      onChange={() => setSelected(allChosen ? new Set() : new Set(images.map((image) => image.id)))}
                      aria-label={TEXT.hostImages.selectAll}
                    />
                  </th>
                )}
                <th>{TEXT.hostImages.image}</th>
                <th>{TEXT.hostImages.size}</th>
                <th>{TEXT.hostImages.unusedSince}</th>
                {canRemove && <th />}
              </tr>
            </thead>
            <tbody>
              {images.map((image) => {
                const name = nameOf(image);
                const askedHere = askedRow === image.id;
                return (
                  <Fragment key={image.id}>
                    <tr className={askedHere ? "asked-first" : undefined}>
                      {canRemove && (
                        <td>
                          <input
                            type="checkbox"
                            checked={selected.has(image.id)}
                            onChange={() => toggle(image.id)}
                            aria-label={TEXT.hostImages.selectOne(name)}
                          />
                        </td>
                      )}
                      <td>
                        <div className="mono">{name}</div>
                        <div className="mono small muted">{shortImageId(image.id)}</div>
                        {image.keptByUpdate && <div className="small muted">{TEXT.hostImages.kept}</div>}
                        {control.data?.imageCleanup !== undefined && (
                          <div className="small muted">{imageForecast(image, control.data, host.dryRun !== false)}</div>
                        )}
                      </td>
                      <td>{sizeText(image.sizeBytes)}</td>
                      <td>
                        <TimeAgo timestamp={image.unusedSince} />
                      </td>
                      {canRemove && (
                        <td>
                          <button
                            type="button"
                            disabled={remove.isPending}
                            onClick={() => ask([image], ASKED_FROM.row)}
                            aria-label={TEXT.hostImages.removeOne(name)}
                          >
                            {TEXT.hostImages.remove}
                          </button>
                        </td>
                      )}
                    </tr>
                    {askedHere && (
                      <tr className="ask-band-row">
                        <td colSpan={REMOVABLE_COLUMNS}>{band}</td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {data.lastRemoval !== null && <LatestJob job={data.lastRemoval} />}
      <ErrorNotice error={remove.error} />
    </section>
  );
}
