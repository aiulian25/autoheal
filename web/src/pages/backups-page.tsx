import { ApplicationBackupPlans } from "../components/application-backup-plan.js";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  API_ERRORS,
  API_ROUTES,
  apiPath,
  type BackupView,
  type RestorePreviewView,
  type RestoreResultView,
  type UnreadableSecretsView,
} from "../../../src/shared/api.js";
import {
  BACKUP_EXTENSION,
  BACKUP_ORIGIN,
  BACKUP_RETENTION_COUNT,
  INTEGRITY_OK,
  wordsOf,
} from "../../../src/shared/constants.js";
import { ApiError, api, upload } from "../api-client.js";
import { Badge, ErrorNotice, Loading, TimeAgo } from "../components/common.js";
import { SettingsSubpage } from "../components/section-tabs.js";
import { SESSION_QUERY_KEY, SETTINGS_SECTIONS, TEXT } from "../constants.js";
import { bytes } from "../format.js";
import { backupsQuery, unreadableSecretsQuery } from "../queries.js";

// Every step of a restore, a review asked for, confirmed or cancelled: one at a time.
const RESTORE_STEP = ["restore-step"] as const;

// The dashboard's word that it holds no such review: there is nothing left to cancel.
const isGone = (error: unknown) => error instanceof ApiError && error.code === API_ERRORS.restoreNotFound;

function RestorePreview({ preview, onDone }: { preview: RestorePreviewView; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [expired, setExpired] = useState(() => Date.now() >= preview.expiresAt);
  useEffect(() => {
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, preview.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [preview.expiresAt]);
  const confirm = useMutation({
    mutationKey: RESTORE_STEP,
    mutationFn: () =>
      api<RestoreResultView>("POST", apiPath(API_ROUTES.restoreConfirm, { restoreId: preview.restoreId })),
    // Every session ends with a restore, including this one: back to sign-in.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY }),
  });
  // Gone once the dashboard let it go, or says it no longer has it: a review that ran out is let go there by itself.
  // Any other failure stays, saying why, to try again.
  const cancel = useMutation({
    mutationKey: RESTORE_STEP,
    mutationFn: () =>
      api("DELETE", apiPath(API_ROUTES.restore, { restoreId: preview.restoreId })).catch((error: unknown) => {
        if (!isGone(error)) throw error;
      }),
    onSuccess: onDone,
  });
  // One whose time ran out can be confirmed by nobody: it leaves the page at once, and the dashboard is told on the
  // way, whatever it answers.
  const leave = () => {
    if (!expired) return cancel.mutate();
    void api("DELETE", apiPath(API_ROUTES.restore, { restoreId: preview.restoreId })).catch(() => undefined);
    onDone();
  };
  const acting = confirm.isPending || cancel.isPending;
  const warnings = [
    preview.ownerChanges && TEXT.backups.owner(preview.owner),
    preview.hostsRestored.length > 0 && TEXT.backups.hosts(preview.hostsRestored),
  ].filter((warning): warning is string => typeof warning === "string");
  return (
    <section className="card">
      <h3>{TEXT.backups.previewTitle}</h3>
      <p>
        <strong>{TEXT.backups.previewFile(preview.fileName)}</strong>
        <br />
        <span className="muted">
          {TEXT.backups.dataAsOf} <TimeAgo timestamp={preview.dataAsOf} />
          {TEXT.separator}
          {TEXT.backups.contents(preview.counts)}
        </span>
      </p>
      {warnings.map((warning) => (
        <p key={warning} className="notice warning">
          {warning}
        </p>
      ))}
      <p className="notice warning">{TEXT.backups.consequences}</p>
      {confirm.isPending && (
        <p className="notice warning" role="status">
          {TEXT.backups.restoring}
        </p>
      )}
      {expired && (
        <p className="notice warning" role="status">
          {TEXT.backups.reviewExpired}
        </p>
      )}
      <ErrorNotice error={confirm.error ?? cancel.error} />
      <div className="row">
        <button type="button" className="primary" onClick={() => confirm.mutate()} disabled={acting || expired}>
          {TEXT.backups.confirm}
        </button>
        <button type="button" onClick={leave} disabled={acting}>
          {TEXT.backups.cancel}
        </button>
      </div>
    </section>
  );
}

// Said only while there is any: what the passphrase no longer opens, kind by kind, and what each needs.
function UnreadableSecrets({ unreadable }: { unreadable: UnreadableSecretsView }) {
  if (unreadable.length === 0) return null;
  return (
    <div className="notice warning" role="alert">
      <strong>{TEXT.backups.unreadableTitle}</strong>
      <p>{TEXT.backups.unreadableExplanation}</p>
      <ul>
        {unreadable.map(({ kind, count }) => (
          <li key={kind}>{TEXT.backups.unreadableKind(kind, count)}</li>
        ))}
      </ul>
    </div>
  );
}

// The person's own backup that making one now would remove: their oldest, once they have as many as are kept.
function replacedByNext(backups: readonly BackupView[]): BackupView | null {
  const own = backups.filter(({ origin, available }) => origin === BACKUP_ORIGIN.manual && available);
  return own.length >= BACKUP_RETENTION_COUNT ? (own.at(-1) ?? null) : null;
}

export function BackupsPage() {
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const backups = useQuery(backupsQuery);
  const unreadable = useQuery(unreadableSecretsQuery);
  const replaced = replacedByNext(backups.data ?? []);
  const create = useMutation({
    mutationFn: () => api<BackupView>("POST", API_ROUTES.backups),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: backupsQuery.queryKey }),
  });
  const prepareStored = useMutation({
    mutationKey: RESTORE_STEP,
    mutationFn: (fileName: string) => api<RestorePreviewView>("POST", apiPath(API_ROUTES.backupRestore, { fileName })),
  });
  const prepareUpload = useMutation({
    mutationKey: RESTORE_STEP,
    mutationFn: (file: File) => upload<RestorePreviewView>(API_ROUTES.restoreUpload, file),
  });
  // A review asked for, or one being confirmed or cancelled: no other is asked for meanwhile.
  const restoring = useIsMutating({ mutationKey: RESTORE_STEP }) > 0;
  // A new review hides the one before: the dashboard keeps only the newest a person asked for.
  const reviewStored = (fileName: string) => {
    prepareUpload.reset();
    prepareStored.mutate(fileName);
  };
  const preview = prepareStored.data ?? prepareUpload.data;
  const clearPreview = () => {
    prepareStored.reset();
    prepareUpload.reset();
  };
  const checkFile = () => {
    const file = fileInput.current?.files?.[0];
    if (file !== undefined) {
      prepareStored.reset();
      prepareUpload.mutate(file);
    }
  };
  return (
    <SettingsSubpage
      current={SETTINGS_SECTIONS.backups}
      title={TEXT.backups.title}
      lede={TEXT.backups.explanation}
      action={
        <button type="button" className="primary" onClick={() => create.mutate()} disabled={create.isPending}>
          {TEXT.backups.create}
        </button>
      }
    >
      <UnreadableSecrets unreadable={unreadable.data ?? []} />
      {replaced !== null && <p className="muted small">{TEXT.backups.replaces(replaced.fileName)}</p>}
      {preview !== undefined && <RestorePreview preview={preview} onDone={clearPreview} />}
      {backups.data === undefined && <Loading />}
      {backups.data !== undefined && backups.data.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>{TEXT.backups.when}</th>
                <th>{TEXT.backups.by}</th>
                <th>{TEXT.backups.kind}</th>
                <th>{TEXT.backups.size}</th>
                <th>{TEXT.backups.check}</th>
                <th>{TEXT.backups.offbox}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {backups.data.map((backup) => (
                <tr key={backup.fileName}>
                  <td>
                    <TimeAgo timestamp={backup.createdAt} />
                    <div className="muted small mono">{backup.fileName}</div>
                  </td>
                  <td>{backup.createdBy}</td>
                  <td>{wordsOf(backup.origin)}</td>
                  <td>{bytes(backup.sizeBytes)}</td>
                  <td>
                    <Badge
                      value={backup.integrityCheck}
                      tone={backup.integrityCheck === INTEGRITY_OK ? "good" : "danger"}
                    />
                  </td>
                  <td>{backup.offboxCopied ? TEXT.yes : TEXT.no}</td>
                  <td>
                    {!backup.available && <Badge value={TEXT.backups.fileMissing} tone="danger" />}
                    {backup.available && (
                      <div className="row-actions">
                        <a href={apiPath(API_ROUTES.backupDownload, { fileName: backup.fileName })} download>
                          {TEXT.backups.download}
                        </a>
                        <button type="button" disabled={restoring} onClick={() => reviewStored(backup.fileName)}>
                          {TEXT.backups.restore}
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <section className="card inline-form">
        <label>
          {TEXT.backups.uploadLabel}
          <input ref={fileInput} type="file" accept={BACKUP_EXTENSION} />
        </label>
        <button type="button" onClick={checkFile} disabled={restoring}>
          {TEXT.backups.uploadButton}
        </button>
      </section>
      <ErrorNotice error={backups.error ?? create.error ?? prepareStored.error ?? prepareUpload.error} />
      <ApplicationBackupPlans />
    </SettingsSubpage>
  );
}
