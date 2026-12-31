import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type ChangeEvent } from "react";
import { FILE_CONTENT_LIMIT_BYTES, FILE_ERRORS, FILE_KIND, FILE_OPERATION } from "../../../src/shared/constants.js";
import type { FileEntry } from "../../../src/shared/protocol.js";
import { ReadableError } from "../api-client.js";
import {
  askFiles,
  base64FromBytes,
  base64FromText,
  byKindThenName,
  childOf,
  crumbsOf,
  download,
  nameOf,
  parentOf,
  textOf,
  type FileBody,
} from "../container-files.js";
import { TEXT } from "../constants.js";
import { bytes } from "../format.js";
import { useAskInPlace } from "./ask-in-place.js";
import { ErrorNotice, Loading } from "./common.js";
import { ConfirmBand, FACT_TONE, type BandFact } from "./confirm-band.js";
import { Icon } from "./icons.js";

const ROOT = "/";
const UNUSABLE_NAMES = new Set(["", ".", ".."]);
const isUsableName = (name: string) => !UNUSABLE_NAMES.has(name) && !name.includes(ROOT);

/** A file opened from the list: its text to change and save, or, when it is not text, a download. */
function FileEditor({
  path,
  ask,
  onClose,
}: {
  path: string;
  ask: (body: FileBody) => Promise<{ content: string | null }>;
  onClose: () => void;
}) {
  const text = TEXT.files;
  const queryClient = useQueryClient();
  const fileKey = ["container-file", path];
  const read = useQuery({
    queryKey: fileKey,
    queryFn: () => ask({ operation: FILE_OPERATION.read, path }),
    gcTime: 0,
    retry: false,
  });
  const [draft, setDraft] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: (content: string) => ask({ operation: FILE_OPERATION.write, path, content }),
  });
  // What was saved is what the file holds now, shown and downloaded as such; an edit typed while it saved stays.
  const saveDraft = (submitted: string) => {
    const content = base64FromText(submitted);
    save.mutate(content, {
      onSuccess: () => {
        queryClient.setQueryData(fileKey, { content });
        setDraft((current) => (current === submitted ? null : current));
      },
    });
  };
  if (read.data === undefined) {
    return read.error ? <ErrorNotice error={read.error} /> : <Loading />;
  }
  const content = read.data.content ?? "";
  const original = textOf(content);
  const shown = draft ?? original;
  return (
    <section className="file-editor stack" aria-label={path}>
      <header className="terminal-head">
        <strong className="mono">{path}</strong>
        {save.isSuccess && draft === null && <span className="muted small">{text.saved}</span>}
        <button
          type="button"
          className="icon-button"
          title={text.download(nameOf(path))}
          aria-label={text.download(nameOf(path))}
          onClick={() => download(nameOf(path), content)}
        >
          <Icon name="download" />
        </button>
        <button type="button" className="icon-button" title={text.close} aria-label={text.close} onClick={onClose}>
          <Icon name="x" />
        </button>
      </header>
      {shown === null ? (
        <p className="muted">{text.notText}</p>
      ) : (
        <>
          <textarea
            className="mono file-text"
            value={shown}
            spellCheck={false}
            aria-label={path}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="row">
            <button
              type="button"
              className="primary"
              disabled={draft === null || save.isPending}
              onClick={() => saveDraft(draft!)}
            >
              {text.save}
            </button>
          </div>
        </>
      )}
      <ErrorNotice error={save.error} />
    </section>
  );
}

interface AskedChange {
  title: string;
  facts: BandFact[];
  warning?: string;
  confirmLabel: string;
  go: () => void;
}

function EntryName({ entry, onOpen }: { entry: FileEntry; onOpen: () => void }) {
  const text = TEXT.files;
  const icon = entry.kind === FILE_KIND.folder ? "folder" : "file";
  return (
    <>
      <button type="button" className="link file-name" onClick={onOpen}>
        <Icon name={icon} />
        {entry.name}
      </button>
      {entry.linkTarget !== null && <span className="muted small"> {text.link(entry.linkTarget)}</span>}
    </>
  );
}

/**
 * A container's files, under its row: its folders to walk through, each file to read, change, download, rename
 * or remove, new folders and uploads. Everything goes through the container's runner, which checks first.
 */
export function ContainerFiles({
  hostId,
  containerName,
  onClose,
}: {
  hostId: string;
  containerName: string;
  onClose: () => void;
}) {
  const text = TEXT.files;
  const queryClient = useQueryClient();
  const asking = useAskInPlace();
  // A removal, or an upload over a file that is there: what goes, asked before it does.
  const [asked, setAsked] = useState<AskedChange | null>(null);
  const [folder, setFolder] = useState(ROOT);
  const [opened, setOpened] = useState<string | null>(null);
  // What went wrong outside the list's own reading: a name not usable, a download refused, a file too big.
  const [failure, setFailure] = useState<unknown>(null);
  const chooser = useRef<HTMLInputElement>(null);
  const ask = (body: FileBody) => askFiles(hostId, containerName, body);
  const listingKey = ["container-files", hostId, containerName, folder];
  const listing = useQuery({
    queryKey: listingKey,
    queryFn: () => ask({ operation: FILE_OPERATION.list, path: folder }),
    gcTime: 0,
    retry: false,
  });
  const change = useMutation({
    mutationFn: ask,
    onSettled: () => void queryClient.invalidateQueries({ queryKey: listingKey }),
  });
  const entries = [...(listing.data?.entries ?? [])].sort(byKindThenName);
  const go = (path: string) => {
    setFolder(path);
    setOpened(null);
    setFailure(null);
  };
  // A link is listed as what it leads to: a folder to walk into, or a file to open.
  const open = (entry: FileEntry) => {
    const path = childOf(folder, entry.name);
    if (entry.kind === FILE_KIND.folder) {
      go(path);
      return;
    }
    setOpened(path);
  };
  // A name given in place, used only when a file or folder can have it.
  const usable = (go: (name: string) => void) => (name: string) => {
    if (!isUsableName(name)) {
      setFailure(new ReadableError(text.badName));
      return;
    }
    setFailure(null);
    go(name);
  };
  const makeFolder = () =>
    asking.askName(
      text.askFolderName,
      "",
      usable((name) => change.mutate({ operation: FILE_OPERATION.makeFolder, path: childOf(folder, name) })),
    );
  // A file open in the editor closes when it moves or goes.
  const changeEntry = (body: FileBody) => {
    if (opened === body.path) {
      setOpened(null);
    }
    change.mutate(body);
  };
  const rename = (entry: FileEntry) =>
    asking.askName(
      text.askNewName(entry.name),
      entry.name,
      usable((name) => {
        if (name === entry.name) return;
        changeEntry({ operation: FILE_OPERATION.rename, path: childOf(folder, entry.name), to: childOf(folder, name) });
      }),
    );
  const remove = (entry: FileEntry) => {
    const path = childOf(folder, entry.name);
    const isFolder = entry.kind === FILE_KIND.folder;
    setAsked({
      title: text.ask.remove(entry.name),
      facts: [
        { tone: FACT_TONE.goes, fact: text.ask.goes(path) },
        { tone: FACT_TONE.now, fact: text.ask.inContainer(containerName) },
      ],
      ...(isFolder ? { warning: text.ask.folderMeans } : {}),
      confirmLabel: isFolder ? text.ask.removeFolder : text.ask.removeFile,
      go: () => changeEntry({ operation: FILE_OPERATION.remove, path }),
    });
  };
  const downloadEntry = async (entry: FileEntry) => {
    const path = childOf(folder, entry.name);
    const read = await ask({ operation: FILE_OPERATION.read, path }).catch((error: unknown) => {
      setFailure(error);
      return null;
    });
    if (read?.content != null) {
      download(entry.name, read.content);
    }
  };
  const upload = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file === undefined) {
      return;
    }
    if (file.size > FILE_CONTENT_LIMIT_BYTES) {
      setFailure(new ReadableError(text.tooBig));
      return;
    }
    const path = childOf(folder, file.name);
    const content = base64FromBytes(new Uint8Array(await file.arrayBuffer()));
    const askToReplace = () =>
      setAsked({
        title: text.ask.replace(file.name),
        facts: [
          { tone: FACT_TONE.goes, fact: text.ask.replaceGoes(path) },
          { tone: FACT_TONE.now, fact: text.ask.inContainer(containerName) },
        ],
        confirmLabel: text.ask.replaceButton,
        go: () => change.mutate({ operation: FILE_OPERATION.write, path, content }),
      });
    if (entries.some((entry) => entry.name === file.name)) {
      askToReplace();
      return;
    }
    // The list may be cut short, late or not read at all: the host is asked to write only where nothing is there,
    // and its answer that something is, not the list, is what brings the question.
    const alreadyThere = FILE_ERRORS.exists(path);
    await change.mutateAsync({ operation: FILE_OPERATION.create, path, content }).catch((error: unknown) => {
      if (!(error instanceof Error) || error.message !== alreadyThere) return;
      change.reset();
      askToReplace();
    });
  };
  return (
    <section className="files-panel stack" aria-label={text.title(containerName)}>
      <header className="terminal-head">
        <strong>{text.title(containerName)}</strong>
        <nav className="file-path mono" aria-label={text.title(containerName)}>
          <button type="button" className="link" onClick={() => go(ROOT)}>
            {text.root}
          </button>
          {crumbsOf(folder).map((crumb) => (
            <span key={crumb.path}>
              <button type="button" className="link" onClick={() => go(crumb.path)}>
                {crumb.name}
              </button>
              {ROOT}
            </span>
          ))}
        </nav>
        <button type="button" className="icon-button" title={text.close} aria-label={text.close} onClick={onClose}>
          <Icon name="x" />
        </button>
      </header>
      <div className="row files-toolbar">
        <button type="button" disabled={folder === ROOT} onClick={() => go(parentOf(folder))}>
          {text.up}
        </button>
        <button type="button" onClick={makeFolder} disabled={change.isPending}>
          {text.newFolder}
        </button>
        {/* A button the keyboard reaches, as its neighbours are; the hidden input is only its chooser. */}
        <button type="button" onClick={() => chooser.current?.click()} disabled={change.isPending}>
          {text.upload}
        </button>
        <input
          ref={chooser}
          type="file"
          hidden
          aria-label={text.upload}
          onChange={(event) => void upload(event)}
          disabled={change.isPending}
        />
        <button type="button" onClick={() => void listing.refetch()}>
          {text.refresh}
        </button>
      </div>
      {asking.question}
      {asked !== null && (
        <ConfirmBand
          key={asked.title}
          title={asked.title}
          icon="trash"
          facts={asked.facts}
          {...(asked.warning === undefined ? {} : { warning: asked.warning })}
          confirmLabel={asked.confirmLabel}
          onCancel={() => setAsked(null)}
          onConfirm={() => {
            setAsked(null);
            asked.go();
          }}
        />
      )}
      <ErrorNotice error={failure} />
      <ErrorNotice error={change.error} />
      {opened !== null && <FileEditor key={opened} path={opened} ask={ask} onClose={() => setOpened(null)} />}
      {listing.data === undefined && (listing.error ? <ErrorNotice error={listing.error} /> : <Loading />)}
      {listing.data?.truncated === true && <p className="muted small">{text.truncated}</p>}
      {listing.data !== undefined && (
        <div className="table-wrap">
          <table className="files-table">
            <thead>
              <tr>
                <th>{text.name}</th>
                <th>{text.size}</th>
                <th>{text.modified}</th>
                <th>{text.mode}</th>
                <th>{text.owner}</th>
                <th>{text.actions}</th>
              </tr>
            </thead>
            <tbody>
              {entries.length === 0 && (
                <tr>
                  <td colSpan={6} className="muted">
                    {text.empty}
                  </td>
                </tr>
              )}
              {entries.map((entry) => (
                <tr key={entry.name}>
                  <td>
                    <EntryName entry={entry} onOpen={() => open(entry)} />
                  </td>
                  <td className="muted">{entry.kind === FILE_KIND.file ? bytes(entry.size) : ""}</td>
                  <td className="muted">{entry.modified}</td>
                  <td className="mono muted">{entry.mode}</td>
                  <td className="muted">{entry.owner}</td>
                  <td>
                    <span className="row-actions-icons">
                      {entry.kind === FILE_KIND.file && (
                        <button
                          type="button"
                          className="icon-button"
                          title={text.download(entry.name)}
                          aria-label={text.download(entry.name)}
                          onClick={() => void downloadEntry(entry)}
                        >
                          <Icon name="download" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-button"
                        title={text.rename(entry.name)}
                        aria-label={text.rename(entry.name)}
                        disabled={change.isPending}
                        onClick={() => rename(entry)}
                      >
                        <Icon name="pencil" />
                      </button>
                      <button
                        type="button"
                        className="icon-button danger"
                        title={text.remove(entry.name)}
                        aria-label={text.remove(entry.name)}
                        disabled={change.isPending}
                        onClick={() => remove(entry)}
                      >
                        <Icon name="trash" />
                      </button>
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
