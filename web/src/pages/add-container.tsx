import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { API_ROUTES, apiPath, type HostView, type JobView } from "../../../src/shared/api.js";
import {
  withAddress,
  type InstallAnswer,
  type InstallCheck,
  type InstallDraft,
  type InstallSpec,
} from "../../../src/shared/install.js";
import { api } from "../api-client.js";
import { ErrorNotice } from "../components/common.js";
import { Icon } from "../components/icons.js";
import { TEXT } from "../constants.js";
import { OwnComposeEditor, type OwnStart } from "./own-compose.js";
import { FindApp } from "./add-container/find-app.js";
import { ReadyToInstall } from "./add-container/ready-to-install.js";
import { Installing } from "./add-container/installing.js";

const text = TEXT.addContainer;

// A spec, whole: checks are of one spec as it stands, and of no other.
const keyOf = (spec: InstallSpec) => JSON.stringify(spec);

/** Puts a new app on a host: one box, then one screen with everything already filled in. */
export function AddContainer({ host }: { host: HostView }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<InstallDraft | null>(null);
  const [checks, setChecks] = useState<InstallCheck[]>([]);
  // The spec last sent to be checked, or last drafted: an answer for any other came too late and is not taken.
  const asked = useRef<string | null>(null);
  const answered = (spec: InstallSpec, answer: InstallCheck[]) => {
    if (keyOf(spec) === asked.current) setChecks(answer);
  };
  // Which opening of the dialog this is. An answer asked for in an earlier one is late: it is not shown in this one.
  const opening = useRef(0);
  const drafted = (answer: InstallAnswer, askedIn: number) => {
    if (answer.draft === null || askedIn !== opening.current) return;
    asked.current = keyOf(answer.draft.spec);
    setDraft(answer.draft);
    answered(answer.draft.spec, answer.checks);
  };
  // An install the host has accepted, with the draft it was asked from: kept together, so its progress is never
  // shown beside another draft, or beside none.
  const [installing, setInstalling] = useState<{ draft: InstallDraft; job: JobView } | null>(null);
  const [own, setOwn] = useState<OwnStart | null>(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  const close = () => {
    opening.current += 1;
    setOpen(false);
    setDraft(null);
    setChecks([]);
    asked.current = null;
    setInstalling(null);
    setOwn(null);
  };
  const guided = useMutation({
    mutationFn: (compose: string) =>
      api<InstallAnswer>("POST", apiPath(API_ROUTES.hostInstallDraft, { hostId: host.id }), { compose }),
    onMutate: () => opening.current,
    onSuccess: (answer, _compose, askedIn) => {
      if (answer.draft === null || askedIn !== opening.current) return;
      setOwn(null);
      drafted(answer, askedIn);
    },
  });
  const check = useMutation({
    mutationFn: (spec: InstallSpec) =>
      api<InstallAnswer>("POST", apiPath(API_ROUTES.hostInstallCheck, { hostId: host.id }), { spec }),
    onSuccess: (answer, spec) => answered(spec, answer.checks),
    // Not checked is not checked: what was shown before is for an earlier edit.
    onError: (_error, spec) => answered(spec, []),
  });
  // An install accepted after the dialog was closed is still running on the host: it is kept, with its own draft,
  // and the next opening shows its progress. Asking again would install it twice.
  const install = useMutation({
    mutationFn: (from: InstallDraft) =>
      api<JobView>("POST", apiPath(API_ROUTES.hostInstall, { hostId: host.id }), {
        spec: withAddress(from.spec, from.baseUrlVariable, host.health?.address ?? null),
      }),
    onSuccess: (job, from) => setInstalling({ draft: from, job }),
  });
  const version = useMutation({
    mutationFn: (composeFile: string) =>
      api<InstallAnswer>("POST", apiPath(API_ROUTES.hostInstallDraft, { hostId: host.id }), {
        project: draft?.project?.address,
        composeFile,
      }),
    onMutate: () => opening.current,
    onSuccess: (answer, _file, askedIn) => drafted(answer, askedIn),
  });
  const changed = (spec: InstallSpec) => {
    if (draft === null) return;
    asked.current = keyOf(spec);
    setDraft({ ...draft, spec });
    check.mutate(spec);
  };
  // Fixed for what this render shows: a search left behind by a closed opening still answers with that opening's.
  const askedIn = opening.current;
  return (
    <>
      <button type="button" className="add-container" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        {text.add}
      </button>
      <dialog ref={dialog} className="connect-host add-container-dialog" onClose={close}>
        {open && own !== null && installing === null && (
          <OwnComposeEditor
            host={host}
            start={own}
            onGuided={(compose) => guided.mutate(compose)}
            guidedBusy={guided.isPending}
            guidedRefusal={guided.data?.error ?? null}
            onClose={close}
          />
        )}
        {open && own === null && installing === null && draft === null && (
          <FindApp host={host} onDraft={(answer) => drafted(answer, askedIn)} onOwn={setOwn} />
        )}
        {open && installing === null && draft !== null && (
          <ReadyToInstall
            host={host}
            draft={draft}
            checks={checks}
            checking={check.isPending || version.isPending}
            onChange={changed}
            onInstall={() => install.mutate(draft)}
            onVersion={(file) => version.mutate(file)}
            installing={install.isPending}
          />
        )}
        {open && installing !== null && (
          <Installing host={host} draft={installing.draft} started={installing.job} onClose={close} />
        )}
        <div className="install-errors">
          <ErrorNotice error={check.error ?? install.error ?? version.error ?? guided.error} />
          {version.data?.error != null && <p className="notice warning small">{version.data.error}</p>}
        </div>
        <button
          type="button"
          className="icon-button dialog-close"
          title={text.close}
          aria-label={text.close}
          onClick={close}
        >
          <Icon name="x" />
        </button>
      </dialog>
    </>
  );
}
