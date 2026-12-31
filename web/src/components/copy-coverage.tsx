import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { API_ROUTES, apiPath, type CheckpointExceptionView, type ContainerView } from "../../../src/shared/api.js";
import { CHECKPOINT_EXCEPTION, type CheckpointExceptionKind } from "../../../src/shared/constants.js";
import type { MountCoverage } from "../../../src/shared/protocol.js";
import { api } from "../api-client.js";
import { TEXT } from "../constants.js";
import { ErrorNotice, TimeAgo } from "./common.js";
import { BAND_TONE, ConfirmBand, FACT_TONE } from "./confirm-band.js";

const text = TEXT.containerDetails.coverage;

const exceptionsQuery = (container: ContainerView) => {
  const path = apiPath(API_ROUTES.checkpointExceptions, { hostId: container.hostId, containerName: container.name });
  return { path, queryKey: ["checkpoint-exceptions", container.hostId, container.name] as const };
};

// How a mount stands: its own data, a shared directory waiting for a person, or one a person said to leave out.
function Standing({ mount, reviewed }: { mount: MountCoverage; reviewed: CheckpointExceptionView | undefined }) {
  if (mount.leftOut && reviewed !== undefined) {
    return (
      <span>
        {text.leftOut(reviewed.reviewedBy)} <TimeAgo timestamp={reviewed.reviewedAt} />
        {mount.holdsOwn.length > 0 && ` ${text.ownStillCopied(mount.holdsOwn)}`}
      </span>
    );
  }
  if (mount.sharedWithCount > 0 && reviewed !== undefined) return <span>{text.reviewedNotYet}</span>;
  if (mount.sharedWithCount > 0)
    return <span className="text-warning">{text.shared(mount.sharedWithCount, mount.sharedWith)}</span>;
  // Reviewed once, and no other app's data lies in it now: it is copied all the same.
  return <span>{reviewed === undefined ? text.own : text.reviewedButOwn}</span>;
}

/**
 * The sockets and named pipes among an app's own files: copied with the rest, which stops a copy that finds one, unless
 * a person reviewed that mount and said to leave them out. An app makes them anew as it starts.
 */
function RuntimeObjects({
  mount,
  reviewed,
  asked,
  busy,
  onAsk,
  onReview,
  onWithdraw,
}: {
  mount: MountCoverage;
  reviewed: CheckpointExceptionView | undefined;
  asked: boolean;
  busy: boolean;
  onAsk: (asked: boolean) => void;
  onReview: () => void;
  onWithdraw: () => void;
}) {
  const words = text.runtime;
  if (reviewed !== undefined) {
    return (
      <span className="row spread muted">
        <span>
          {mount.leavesRuntimeObjects === true ? words.leftOut(reviewed.reviewedBy) : words.reviewedNotYet}{" "}
          {mount.leavesRuntimeObjects === true && <TimeAgo timestamp={reviewed.reviewedAt} />}
        </span>
        <button
          type="button"
          className="quiet"
          aria-label={words.copyAgainFor(mount.target)}
          disabled={busy}
          onClick={onWithdraw}
        >
          {words.copyAgain}
        </button>
      </span>
    );
  }
  return (
    <>
      <span className="row spread muted">
        <span>{words.copied}</span>
        <button
          type="button"
          className="quiet"
          aria-label={words.reviewFor(mount.target)}
          disabled={busy}
          onClick={() => onAsk(true)}
        >
          {words.review}
        </button>
      </span>
      {asked && (
        <ConfirmBand
          title={words.ask.title(mount.target)}
          tone={BAND_TONE.warning}
          icon="alert"
          facts={[
            { tone: FACT_TONE.goes, fact: words.ask.noLonger },
            { tone: FACT_TONE.kept, fact: words.ask.stillCopied },
          ]}
          warning={words.ask.means}
          confirmLabel={words.ask.button}
          onCancel={() => onAsk(false)}
          onConfirm={() => {
            onAsk(false);
            onReview();
          }}
        />
      )}
    </>
  );
}

/**
 * What the copy made before a version change covers, mount by mount, as its host sees it now: the app's own data, and
 * any directory that other apps keep theirs in. Such a directory is left out only once a person has reviewed that very
 * mount here, one at a time; everything else stays covered.
 */
export function CopyCoverage({
  container,
  coverage,
}: {
  container: ContainerView;
  coverage: readonly MountCoverage[];
}) {
  const queryClient = useQueryClient();
  const { path, queryKey } = exceptionsQuery(container);
  const exceptions = useQuery({ queryKey, queryFn: () => api<CheckpointExceptionView[]>("GET", path) });
  // The review that waits for a yes: of which mount, by where it is mounted and what is mounted there, and of what in
  // it. Another source mounted there since is another mount: its yes is asked anew.
  const [asking, setAsking] = useState<{ target: string; source: string; kind: CheckpointExceptionKind } | null>(null);
  const keep = (reviewed: CheckpointExceptionView[]) => {
    queryClient.setQueryData(queryKey, reviewed);
    // Its runner hears of it with its next report: what it then covers is read again.
    void queryClient.invalidateQueries({ queryKey: ["container-details", container.hostId, container.name] });
  };
  const review = useMutation({
    mutationFn: ({ mount: { target, source }, kind }: { mount: MountCoverage; kind: CheckpointExceptionKind }) =>
      api<CheckpointExceptionView[]>("PUT", path, { target, source, kind }),
    onSuccess: keep,
  });
  const withdraw = useMutation({
    mutationFn: ({ target, kind }: { target: string; kind: CheckpointExceptionKind }) =>
      api<CheckpointExceptionView[]>("DELETE", `${path}?${new URLSearchParams({ target, kind }).toString()}`),
    onSuccess: keep,
  });
  if (coverage.length === 0) return null;
  // A review is of one mount: its place, and what is mounted there, as the runner holds it to.
  const reviewedAs = (mount: MountCoverage, wanted: CheckpointExceptionKind) =>
    exceptions.data?.find(
      ({ target, source, kind }) => target === mount.target && source === mount.source && kind === wanted,
    );
  const reviewedOf = (mount: MountCoverage) => reviewedAs(mount, CHECKPOINT_EXCEPTION.sharedDirectory);
  const isAsked = (mount: MountCoverage, kind: CheckpointExceptionKind) =>
    asking?.target === mount.target && asking.source === mount.source && asking.kind === kind;
  return (
    <section className="copy-coverage stack" aria-label={text.title}>
      <h4>{text.title}</h4>
      <p className="small muted">{text.explanation}</p>
      <ul className="plain-list stack">
        {coverage.map((mount) => {
          const reviewed = reviewedOf(mount);
          const reviewable = mount.sharedWithCount > 0 && reviewed === undefined;
          return (
            <li key={mount.target} className="stack small">
              <span className="row spread">
                <span className="mono">{text.mounted(mount.target, mount.source)}</span>
                {reviewable && (
                  <button
                    type="button"
                    disabled={review.isPending}
                    onClick={() =>
                      setAsking({
                        target: mount.target,
                        source: mount.source,
                        kind: CHECKPOINT_EXCEPTION.sharedDirectory,
                      })
                    }
                  >
                    {text.review}
                  </button>
                )}
                {reviewed !== undefined && (
                  <button
                    type="button"
                    className="quiet"
                    aria-label={text.coverAgainFor(mount.target)}
                    disabled={withdraw.isPending}
                    onClick={() =>
                      withdraw.mutate({ target: mount.target, kind: CHECKPOINT_EXCEPTION.sharedDirectory })
                    }
                  >
                    {text.coverAgain}
                  </button>
                )}
              </span>
              <Standing mount={mount} reviewed={reviewed} />
              {isAsked(mount, CHECKPOINT_EXCEPTION.sharedDirectory) && reviewable && (
                <ConfirmBand
                  title={text.ask.title(mount.target)}
                  tone={BAND_TONE.warning}
                  icon="alert"
                  facts={[
                    { tone: FACT_TONE.goes, fact: text.ask.noLonger(mount.source) },
                    { tone: FACT_TONE.now, fact: text.ask.holds(mount.sharedWithCount, mount.sharedWith) },
                    ...(mount.holdsOwn.length === 0
                      ? []
                      : [{ tone: FACT_TONE.kept, fact: text.ask.stillCopied(mount.holdsOwn) }]),
                  ]}
                  warning={text.ask.means}
                  confirmLabel={text.ask.button}
                  onCancel={() => setAsking(null)}
                  onConfirm={() => {
                    setAsking(null);
                    review.mutate({ mount, kind: CHECKPOINT_EXCEPTION.sharedDirectory });
                  }}
                />
              )}
              {mount.sharedWithCount === 0 && (
                <RuntimeObjects
                  mount={mount}
                  reviewed={reviewedAs(mount, CHECKPOINT_EXCEPTION.runtimeObjects)}
                  asked={isAsked(mount, CHECKPOINT_EXCEPTION.runtimeObjects)}
                  busy={review.isPending || withdraw.isPending}
                  onAsk={(asked) =>
                    setAsking(
                      asked
                        ? { target: mount.target, source: mount.source, kind: CHECKPOINT_EXCEPTION.runtimeObjects }
                        : null,
                    )
                  }
                  onReview={() => review.mutate({ mount, kind: CHECKPOINT_EXCEPTION.runtimeObjects })}
                  onWithdraw={() =>
                    withdraw.mutate({ target: mount.target, kind: CHECKPOINT_EXCEPTION.runtimeObjects })
                  }
                />
              )}
            </li>
          );
        })}
      </ul>
      <ErrorNotice error={exceptions.error ?? review.error ?? withdraw.error} />
    </section>
  );
}
