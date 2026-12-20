import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { API_ROUTES } from "../../../src/shared/api.js";
import { backupSettingsSchema, type BackupSettings } from "../../../src/shared/container-backups.js";
import { api } from "../api-client.js";
import { ErrorNotice } from "../components/common.js";
import { TEXT } from "../constants.js";
import { enrolledHostsQuery } from "../queries.js";
import { SettingsFold } from "./settings/settings-fold.js";

const text = TEXT.containerBackup.settings;
const QUERY_KEY = ["container-backup-settings"];
const FIELD = { directory: "directory", copy: "copy" } as const;
const hostField = (field: string, hostId: string) => `${field}:${hostId}`;

/** What the form holds: the folders every host uses, and those of each host ticked to use others. */
function settingsIn(values: FormData, elsewhere: readonly string[]) {
  const typed = (name: string) => String(values.get(name) ?? "").trim();
  const foldersAt = (directory: string, copy: string) => ({
    directory: typed(directory),
    copyDirectory: typed(copy) || null,
  });
  const hosts = Object.fromEntries(
    elsewhere.map((id) => [id, foldersAt(hostField(FIELD.directory, id), hostField(FIELD.copy, id))]),
  );
  return backupSettingsSchema.safeParse({ ...foldersAt(FIELD.directory, FIELD.copy), hosts });
}

/** Where each host keeps its containers' backups. It takes effect from the next one; none are moved. */
export function ContainerBackupSettings() {
  const queryClient = useQueryClient();
  const settings = useQuery({
    queryKey: QUERY_KEY,
    queryFn: () => api<BackupSettings>("GET", API_ROUTES.containerBackupSettings),
  });
  const hosts = useQuery(enrolledHostsQuery);
  const [problem, setProblem] = useState(false);
  // The hosts a person ticked or unticked since the page opened; until then, those saved with folders of their own.
  const [ticked, setTicked] = useState<ReadonlySet<string> | null>(null);
  const save = useMutation({
    mutationFn: (body: BackupSettings) => api("PUT", API_ROUTES.containerBackupSettings, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: QUERY_KEY }),
  });
  // Not until the hosts are known: a save lets go of the folders of any host it does not list.
  if (settings.data === undefined || hosts.data === undefined) {
    return <ErrorNotice error={settings.error ?? hosts.error} />;
  }
  const { directory, copyDirectory, hosts: saved } = settings.data;
  // Only a host with Docker has containers to back up, and one still waiting for its name has no line to show.
  const fleet = hosts.data.filter(({ label, docker }) => label !== "" && docker !== false);
  const elsewhere = ticked ?? new Set(Object.keys(saved));
  const toggle = (hostId: string) => {
    const next = new Set(elsewhere);
    if (!next.delete(hostId)) next.add(hostId);
    setTicked(next);
  };
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsed = settingsIn(
      new FormData(event.currentTarget),
      fleet.filter(({ id }) => elsewhere.has(id)).map(({ id }) => id),
    );
    setProblem(!parsed.success);
    if (parsed.success) save.mutate(parsed.data);
  };
  const savedElsewhere = fleet.filter(({ id }) => saved[id] !== undefined).length;
  const state = [
    directory,
    copyDirectory === null ? text.noSecondCopy : text.secondCopy(copyDirectory),
    ...(savedElsewhere === 0 ? [] : [text.elsewhere(savedElsewhere)]),
  ];
  return (
    <SettingsFold title={text.title} state={state.join(TEXT.separator)}>
      <form className="settings-form" onSubmit={submit}>
        <span className="small muted">{text.explanation}</span>
        <label>
          {text.directory}
          <input name={FIELD.directory} className="mono" required defaultValue={directory} />
        </label>
        <label>
          {text.copy}
          <span className="hint">{text.copyHint}</span>
          <input name={FIELD.copy} className="mono" defaultValue={copyDirectory ?? ""} />
        </label>
        {fleet.length > 0 && (
          <fieldset>
            <legend>{text.hosts}</legend>
            <p className="small muted">{text.hostsNote}</p>
            {fleet.map(({ id, label }) => (
              <div key={id} className="backup-host">
                <label className="host-tick">
                  <input type="checkbox" checked={elsewhere.has(id)} onChange={() => toggle(id)} />
                  {label}
                </label>
                {elsewhere.has(id) && (
                  <div className="backup-host-folders">
                    <label>
                      {text.hostDirectory}
                      <input
                        name={hostField(FIELD.directory, id)}
                        className="mono"
                        required
                        aria-label={text.hostDirectoryOf(label)}
                        defaultValue={saved[id]?.directory ?? ""}
                      />
                    </label>
                    <label>
                      {text.copy}
                      <span className="hint">{text.hostCopyHint}</span>
                      <input
                        name={hostField(FIELD.copy, id)}
                        className="mono"
                        aria-label={text.hostCopyOf(label)}
                        defaultValue={saved[id]?.copyDirectory ?? ""}
                      />
                    </label>
                  </div>
                )}
              </div>
            ))}
          </fieldset>
        )}
        {problem && <p className="notice warning small">{text.badFolder}</p>}
        <div className="row">
          <button type="submit" disabled={save.isPending}>
            {text.save}
          </button>
          {save.isSuccess && !problem && <span className="small text-good">{text.saved}</span>}
        </div>
        <ErrorNotice error={save.error} />
      </form>
    </SettingsFold>
  );
}
