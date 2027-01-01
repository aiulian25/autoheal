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

/** Puts a new app on a host: one box, then one screen with everything already filled in. */
export function AddContainer({ host }: { host: HostView }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<InstallDraft | null>(null);
  const [checks, setChecks] = useState<InstallCheck[]>([]);
  // Which asking the checks on the screen must be of: counted up at every draft, edit and close. An answer to an
  // earlier one came too late and is not taken, though it is for the very same spec: a choice made, undone and made
  // again is three askings, and only the last one's answer says whether it may be installed.
  const asking = useRef(0);
  const answered = (askedAs: number, answer: InstallCheck[]) => {
    if (askedAs === asking.current) setChecks(answer);
  };
  // Which opening of the dialog this is. An answer asked for in an earlier one is late: it is not shown in this one.
  const opening = useRef(0);
  const drafted = (answer: InstallAnswer, askedIn: number) => {
    if (answer.draft === null || askedIn !== opening.current) return;
    asking.current += 1;
    setDraft(answer.draft);
    answered(asking.current, answer.checks);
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
    asking.current += 1;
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
    mutationFn: ({ spec }: { spec: InstallSpec; askedAs: number }) =>
      api<InstallAnswer>("POST", apiPath(API_ROUTES.hostInstallCheck, { hostId: host.id }), { spec }),
    onSuccess: (answer, { askedAs }) => answered(askedAs, answer.checks),
    // Not checked is not checked: what was shown before is for an earlier edit.
    onError: (_error, { askedAs }) => answered(askedAs, []),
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
    asking.current += 1;
    setDraft({ ...draft, spec });
    // What was shown is of the spec before this edit: gone until this one is answered.
    setChecks([]);
    check.mutate({ spec, askedAs: asking.current });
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
