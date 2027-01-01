import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_ROUTES, apiPath, type ContainerView, type JobView, type SessionView } from "../../../src/shared/api.js";
import type { StackAnswer, StackCheck, StackDriftView } from "../../../src/shared/stacks.js";
import { SESSION_QUERY_KEY, TEXT } from "../constants.js";
import { ComposePanel } from "./compose-panel.js";
import { StackHead } from "./stack-head.js";

const session: SessionView = {
  user: { id: "u1", username: "admin", mustChangePassword: false, totpEnabled: true },
  csrfToken: "csrf",
  secondFactorDone: true,
};
const FOLDER = "/home/alex/docker/wiki";
const ASK = apiPath(API_ROUTES.hostStackAsk, { hostId: "h1", project: "wiki" });
const ACTIONS = apiPath(API_ROUTES.hostActions, { hostId: "h1" });
const COMPOSE = "services:\n  wiki:\n    image: wiki:2\n";
const files = (hasPrevious = false): StackAnswer => ({
  error: null,
  files: {
    project: "wiki",
    folder: FOLDER,
    builds: false,
    files: [
      { path: `${FOLDER}/docker-compose.yml`, kind: "compose", text: COMPOSE, hash: "h1", hasPrevious },
      {
        path: `${FOLDER}/.env`,
        kind: "env",
        text: "TZ=Europe/Lisbon\nDB_PASS=hunter2\n",
        hash: "h2",
        hasPrevious: false,
      },
    ],
  },
});
const CALM: StackCheck = { problem: null, recreate: [], unchanged: ["Wiki"], added: [], removed: [], warnings: [] };

// Long enough for an answer that was let through to have been drawn, had it been taken.
const LATE_ANSWER_WOULD_SHOW_MILLISECONDS = 50;

let check: StackCheck;
let saveAnswer: StackAnswer;
let read: StackAnswer;
let job: Partial<JobView>;
let asks: Record<string, unknown>[];
let jobs: Record<string, unknown>[];
let drifts: StackDriftView[];

beforeEach(() => {
  check = CALM;
  read = files();
  saveAnswer = files(true);
  job = { id: "j1", status: "succeeded", outcome: "wiki is up", output: null };
  asks = [];
  jobs = [];
  drifts = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const answer = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
      const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
      if (url === ASK) {
        asks.push(body);
        if (body.kind === "check") return answer({ error: null, check });
        if (body.kind === "save") {
          read = saveAnswer;
          return answer(saveAnswer);
        }
        if (body.kind === "restore") return answer(files(true));
        return answer(read);
      }
      if (url === ACTIONS) {
        jobs.push(body);
        return answer({ id: "j1", status: "pending" });
      }
      if (url === apiPath(API_ROUTES.job, { jobId: "j1" })) return answer(job);
      if (url === apiPath(API_ROUTES.stackDrift, { hostId: "h1" })) return answer(drifts);
      return answer([]);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function show(element = <ComposePanel hostId="h1" project="wiki" readOnly={false} />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(SESSION_QUERY_KEY, session);
  render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
  return client;
}
const editor = () => screen.findByRole("textbox", { name: "docker-compose.yml" });
const edit = async (next: string) => fireEvent.change(await editor(), { target: { value: next } });
const NEW_TAG = COMPOSE.replace("wiki:2", "wiki:3");
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
// The band a button opened, by its question.
const asked = (question: string) => screen.getByRole("group", { name: question });
const sayYes = (question: string, yes: string) =>
  fireEvent.click(within(asked(question)).getByRole("button", { name: yes }));

describe("a stack's Compose file", () => {
  it("shows the real files, with passwords hidden until asked", async () => {
    show();
    expect(((await editor()) as HTMLTextAreaElement).value).toBe(COMPOSE);
    const env = screen.getByLabelText(".env");
    expect(env.textContent).toContain("TZ=Europe/Lisbon");
    expect(env.textContent).not.toContain("hunter2");

    fireEvent.click(screen.getByRole("button", { name: /^Show/ }));
    expect((screen.getByRole("textbox", { name: ".env" }) as HTMLTextAreaElement).value).toContain("hunter2");
  });

  it("opens the hidden .env for editing when its values are clicked, as a person reaches for them", async () => {
    show();
    await editor();

    fireEvent.click(screen.getByLabelText(".env"));

    expect((screen.getByRole("textbox", { name: ".env" }) as HTMLTextAreaElement).value).toContain("hunter2");
  });

  it("says what an edit would change, and saves without recreating anything", async () => {
    check = { ...CALM, recreate: ["Wiki"], unchanged: ["Wiki-DB"] };
    show();
    await edit(NEW_TAG);

    expect(await screen.findByText(/recreate Wiki/)).toBeTruthy();
    expect(screen.getByText(/Wiki-DB is left alone/)).toBeTruthy();
    await waitFor(() => expect(button("Save").disabled).toBe(false));
    fireEvent.click(button("Save"));

    await screen.findByText(/Saved\. Containers are unchanged/);
    expect(asks.find(({ kind }) => kind === "save")).toEqual({
      kind: "save",
      files: [{ path: `${FOLDER}/docker-compose.yml`, text: NEW_TAG, hash: "h1" }],
    });
    expect(jobs).toEqual([]);
  });

  describe("with the file changed on the host while a draft is open", () => {
    const COMPOSE_PATH = `${FOLDER}/docker-compose.yml`;
    const ELSEWHERE = COMPOSE.replace("wiki:2", "wiki:4");
    // The files as a background refresh brings them after someone else saved: another text, another hash.
    const changedElsewhere = (): StackAnswer => {
      const now = files();
      const [compose, ...rest] = now.files!.files;
      return { ...now, files: { ...now.files!, files: [{ ...compose!, text: ELSEWHERE, hash: "h9" }, ...rest] } };
    };

    it("saves the draft against the file it was begun from, so the host can refuse it", async () => {
      const client = show();
      await edit(NEW_TAG);
      read = changedElsewhere();
      client.setQueryData(["stack-files", "h1", "wiki"], read);

      expect(await screen.findByText(TEXT.stacks.compose.overtaken)).toBeTruthy();
      expect(((await editor()) as HTMLTextAreaElement).value).toBe(NEW_TAG);
      await waitFor(() => expect(button("Save").disabled).toBe(false));
      fireEvent.click(button("Save"));

      await waitFor(() => expect(asks.some(({ kind }) => kind === "save")).toBe(true));
      expect(asks.find(({ kind }) => kind === "save")).toEqual({
        kind: "save",
        files: [{ path: COMPOSE_PATH, text: NEW_TAG, hash: "h1" }],
      });
    });

    it("shows the host's refusal and keeps the draft", async () => {
      saveAnswer = { error: "docker-compose.yml changed on the host since it was opened." };
      const client = show();
      await edit(NEW_TAG);
      client.setQueryData(["stack-files", "h1", "wiki"], changedElsewhere());
      await waitFor(() => expect(button("Save").disabled).toBe(false));
      fireEvent.click(button("Save"));

      expect(await screen.findByText(/changed on the host since it was opened/)).toBeTruthy();
      expect(((await editor()) as HTMLTextAreaElement).value).toBe(NEW_TAG);
    });

    it("says nothing of it for a file with no draft, which simply shows what the host holds", async () => {
      const client = show();
      await editor();
      client.setQueryData(["stack-files", "h1", "wiki"], changedElsewhere());

      await waitFor(async () => expect(((await editor()) as HTMLTextAreaElement).value).toBe(ELSEWHERE));
      expect(screen.queryByText(TEXT.stacks.compose.overtaken)).toBeNull();
    });
  });

  it("keeps what was typed while a save was on its way, begun from the file that save wrote", async () => {
    const LATER = COMPOSE.replace("wiki:2", "wiki:5");
    const path = `${FOLDER}/docker-compose.yml`;
    const written = files(true);
    const [compose, ...rest] = written.files!.files;
    saveAnswer = {
      ...written,
      files: { ...written.files!, files: [{ ...compose!, text: NEW_TAG, hash: "h7" }, ...rest] },
    };
    const answering = vi.mocked(fetch).getMockImplementation()!;
    const saving: { finish?: () => void } = {};
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { kind?: string });
      if (body.kind === "save" && saving.finish === undefined) {
        await new Promise<void>((resolve) => {
          saving.finish = () => resolve();
        });
      }
      return answering(url, init);
    });
    show();
    await edit(NEW_TAG);
    await waitFor(() => expect(button("Save").disabled).toBe(false));
    fireEvent.click(button("Save"));
    await waitFor(() => expect(saving.finish).toBeDefined());

    await edit(LATER);
    saving.finish!();

    await waitFor(() => expect(button("Save").disabled).toBe(false));
    expect(((await editor()) as HTMLTextAreaElement).value).toBe(LATER);
    fireEvent.click(button("Save"));
    await waitFor(() => expect(asks.filter(({ kind }) => kind === "save")).toHaveLength(2));
    expect(asks.filter(({ kind }) => kind === "save")[1]).toEqual({
      kind: "save",
      files: [{ path, text: LATER, hash: "h7" }],
    });
  });

  // FIX-191: what was typed during a save is begun from the file that save wrote only where the host shows that file.
  describe("typing while a save is on its way", () => {
    const LATER = COMPOSE.replace("wiki:2", "wiki:5");
    const ELSEWHERE = COMPOSE.replace("wiki:2", "wiki:4");
    const path = `${FOLDER}/docker-compose.yml`;
    const composeAs = (composeText: string, hash: string): StackAnswer => {
      const now = files(true);
      const [compose, ...rest] = now.files!.files;
      return { ...now, files: { ...now.files!, files: [{ ...compose!, text: composeText, hash }, ...rest] } };
    };
    // Saves the first draft, types the second while that save waits, then lets the save answer.
    const typeDuringSave = async (readAgainFails = false) => {
      const answering = vi.mocked(fetch).getMockImplementation()!;
      const saving: { finish?: () => void; done?: boolean } = {};
      vi.mocked(fetch).mockImplementation(async (url, init) => {
        const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { kind?: string });
        if (body.kind === "save" && saving.finish === undefined) {
          await new Promise<void>((resolve) => {
            saving.finish = () => resolve();
          });
          saving.done = true;
          return answering(url, init);
        }
        if (body.kind === "read" && saving.done === true && readAgainFails) {
          return new Response(JSON.stringify({ error: "internal" }), { status: 500 });
        }
        return answering(url, init);
      });
      show();
      await edit(NEW_TAG);
      await waitFor(() => expect(button("Save").disabled).toBe(false));
      fireEvent.click(button("Save"));
      await waitFor(() => expect(saving.finish).toBeDefined());
      await edit(LATER);
      saving.finish!();
      await waitFor(() => expect(asks.filter(({ kind }) => kind === "save")).toHaveLength(1));
    };
    const secondSave = async () => {
      await waitFor(() => expect(button("Save").disabled).toBe(false));
      fireEvent.click(button("Save"));
      await waitFor(() => expect(asks.filter(({ kind }) => kind === "save")).toHaveLength(2));
      return asks.filter(({ kind }) => kind === "save")[1];
    };

    it("does not take another's save for its own: the later draft keeps what it was begun from, and says so", async () => {
      // By the time the files are read again, someone else has saved over what this save wrote.
      saveAnswer = composeAs(ELSEWHERE, "h9");

      await typeDuringSave();

      expect(await screen.findByText(TEXT.stacks.compose.overtaken)).toBeTruthy();
      expect(((await editor()) as HTMLTextAreaElement).value).toBe(LATER);
      expect(await secondSave()).toEqual({ kind: "save", files: [{ path, text: LATER, hash: "h1" }] });
    });

    it("begins the later draft from the file this save wrote, where the host shows that very file", async () => {
      saveAnswer = composeAs(NEW_TAG, "h7");

      await typeDuringSave();

      expect(await secondSave()).toEqual({ kind: "save", files: [{ path, text: LATER, hash: "h7" }] });
      expect(screen.queryByText(TEXT.stacks.compose.overtaken)).toBeNull();
    });

    it("keeps the later draft on what it was begun from when the files cannot be read again", async () => {
      saveAnswer = composeAs(NEW_TAG, "h7");

      await typeDuringSave(true);

      expect(((await editor()) as HTMLTextAreaElement).value).toBe(LATER);
      expect(await secondSave()).toEqual({ kind: "save", files: [{ path, text: LATER, hash: "h1" }] });
    });
  });

  it("does not adopt a settings file made on the host under a draft begun when there was none", async () => {
    const envPath = `${FOLDER}/.env`;
    const withEnv = (envText: string | null, hash: string | null): StackAnswer => {
      const now = files();
      const [compose] = now.files!.files;
      const env = { path: envPath, kind: "env" as const, text: envText, hash, hasPrevious: false };
      return { ...now, files: { ...now.files!, files: [compose!, env] } };
    };
    read = withEnv(null, null);
    const client = show();
    await editor();
    fireEvent.click(button("Add one"));
    const envEditor = () => screen.getByRole("textbox", { name: ".env" });
    fireEvent.change(envEditor(), { target: { value: "TZ=Europe/Lisbon\n" } });

    // Someone makes the file on the host meanwhile, and a refresh brings it.
    client.setQueryData(["stack-files", "h1", "wiki"], withEnv("TZ=UTC\n", "h5"));
    expect(await screen.findByText(TEXT.stacks.compose.overtaken)).toBeTruthy();
    fireEvent.change(envEditor(), { target: { value: "TZ=Europe/Lisbon\nLANG=pt\n" } });

    expect(screen.getByText(TEXT.stacks.compose.overtaken)).toBeTruthy();
    await waitFor(() => expect(button("Save").disabled).toBe(false));
    fireEvent.click(button("Save"));
    await waitFor(() => expect(asks.some(({ kind }) => kind === "save")).toBe(true));
    expect(asks.find(({ kind }) => kind === "save")).toEqual({
      kind: "save",
      files: [{ path: envPath, text: "TZ=Europe/Lisbon\nLANG=pt\n", hash: null }],
    });
  });

  // FIX-192: text typed away and back is the same text, and still has to be checked and agreed to afresh.
  it("asks for nothing on a check and a yes from before an edit, once the text is back and its new check fails", async () => {
    show();
    await editor();
    await waitFor(() => expect(button("Recreate").disabled).toBe(false));
    fireEvent.click(button("Recreate"));
    expect(asked("Recreate wiki?")).toBeTruthy();

    // Typed away, then back to what it was; the check of it this time cannot be had.
    const answering = vi.mocked(fetch).getMockImplementation()!;
    let refused = 0;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { kind?: string });
      if (body.kind !== "check") return answering(url, init);
      refused += 1;
      return new Response(JSON.stringify({ error: "internal" }), { status: 500 });
    });
    await edit(NEW_TAG);
    await edit(COMPOSE);
    await waitFor(() => expect(refused).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, LATE_ANSWER_WOULD_SHOW_MILLISECONDS));

    expect(screen.queryByRole("group", { name: "Recreate wiki?" })).toBeNull();
    expect(button("Recreate").disabled).toBe(true);
    expect(((await editor()) as HTMLTextAreaElement).value).toBe(COMPOSE);
    expect(jobs).toEqual([]);
  });

  it("takes no check asked before an edit, though it answers after the text is back as it was", async () => {
    const answering = vi.mocked(fetch).getMockImplementation()!;
    const held: (() => void)[] = [];
    let checks = 0;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as { kind?: string });
      if (body.kind !== "check") return answering(url, init);
      checks += 1;
      // The first waits; every later one cannot be had.
      if (checks > 1) return new Response(JSON.stringify({ error: "internal" }), { status: 500 });
      await new Promise<void>((resolve) => held.push(resolve));
      return answering(url, init);
    });
    show();
    await editor();
    await waitFor(() => expect(held).toHaveLength(1));

    await edit(NEW_TAG);
    await edit(COMPOSE);
    await waitFor(() => expect(checks).toBeGreaterThan(1));
    held[0]!();
    await new Promise((resolve) => setTimeout(resolve, LATE_ANSWER_WOULD_SHOW_MILLISECONDS));

    expect(button("Recreate").disabled).toBe(true);
  });

  it("offers Discard once a file is edited, and puts the file back", async () => {
    show();
    await editor();
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
    await edit(NEW_TAG);

    // Losing edits waits for a yes, which names the file; a no keeps them.
    fireEvent.click(button("Discard"));
    const question = asked("Discard your edits?");
    expect(within(question).getByText("goes: your edits to docker-compose.yml")).toBeTruthy();
    expect(within(question).getByText("kept: the files on the host, as they are")).toBeTruthy();
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(((await editor()) as HTMLTextAreaElement).value).toBe(NEW_TAG);

    fireEvent.click(button("Discard"));
    fireEvent.click(within(asked("Discard your edits?")).getByRole("button", { name: "Discard edits" }));
    expect(((await editor()) as HTMLTextAreaElement).value).toBe(COMPOSE);
    expect(screen.queryByRole("button", { name: "Discard" })).toBeNull();
  });

  it("saves and recreates once it is said yes to", async () => {
    check = { ...CALM, recreate: ["Wiki"], unchanged: ["Wiki-DB"] };
    show(<ComposePanel hostId="h1" project="wiki" readOnly={false} hostLabel="Alder" />);
    await edit(NEW_TAG);
    await waitFor(() => expect(button("Save and recreate").disabled).toBe(false));
    fireEvent.click(button("Save and recreate"));
    // What it saves and what Compose's own check says it recreates and leaves, before anything is written.
    const question = asked("Save and recreate wiki?");
    expect(within(question).getByText("saves docker-compose.yml")).toBeTruthy();
    expect(await within(question).findByText("recreate Wiki")).toBeTruthy();
    expect(within(question).getByText("Wiki-DB is left alone")).toBeTruthy();
    expect(within(question).getByText("on Alder")).toBeTruthy();
    expect(within(question).getByRole("note").textContent).toBe("Each container it recreates is down while that runs.");
    expect(asks.some(({ kind }) => kind === "save")).toBe(false);
    expect(jobs).toEqual([]);
    fireEvent.click(within(question).getByRole("button", { name: "Save and recreate" }));

    await waitFor(() => expect(jobs).toEqual([{ action: "stack_up", stack: { project: "wiki", removeData: false } }]));
    expect(asks.some(({ kind }) => kind === "save")).toBe(true);
    expect(await screen.findByText("wiki is up")).toBeTruthy();
  });

  it("asks again once the draft changes under a question, and takes no check that is not of what is on the screen", async () => {
    // Each check is held until it is answered here, in whatever order.
    const held: { text: string | undefined; answer: (check: StackCheck | null) => void }[] = [];
    const answering = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
      if (url !== ASK || body.kind !== "check") return answering(url, init);
      asks.push(body);
      const sent = (body.files as { text: string }[])[0]?.text;
      const said = await new Promise<StackCheck | null>((answer) => held.push({ text: sent, answer }));
      return said === null
        ? new Response(JSON.stringify({ error: "internal" }), { status: 500 })
        : new Response(JSON.stringify({ error: null, check: said }), { status: 200 });
    });
    const checkOf = (text: string | undefined) => waitFor(() => held.find((each) => each.text === text)!.answer);
    const changing = { ...CALM, recreate: ["Wiki"], unchanged: [] };
    const nothingWritten = () => {
      expect(asks.some(({ kind }) => kind === "save")).toBe(false);
      expect(jobs).toEqual([]);
    };
    show();

    // The files as they are change no container, and Recreate asks saying so.
    (await checkOf(undefined))(CALM);
    await waitFor(() => expect(button("Recreate").disabled).toBe(false));
    fireEvent.click(button("Recreate"));
    expect(within(asked("Recreate wiki?")).getByRole("note").textContent).toBe(TEXT.stacks.ask.nothingChanges);

    // A tag is edited under the question: it goes at once, with what the old check said, before any new check.
    await edit(NEW_TAG);
    expect(screen.queryByRole("group", { name: /wiki\?$/ })).toBeNull();
    expect(screen.queryByText(TEXT.stacks.compose.nothingToDo)).toBeNull();
    expect(button("Save and recreate").disabled).toBe(true);
    expect(button("Save").disabled).toBe(true);

    // A second edit follows before the first one's check is answered; its own check then fails.
    const first = await checkOf(NEW_TAG);
    const SECOND = COMPOSE.replace("wiki:2", "wiki:4");
    await edit(SECOND);
    (await checkOf(SECOND))(null);
    expect(await screen.findByRole("alert")).toBeTruthy();
    // The first one's answer comes late, saying nothing changes: it is of another text, and is not taken.
    first(CALM);
    await new Promise((resolve) => setTimeout(resolve, LATE_ANSWER_WOULD_SHOW_MILLISECONDS));
    expect(screen.queryByText(TEXT.stacks.compose.nothingToDo)).toBeNull();
    expect(button("Save and recreate").disabled).toBe(true);
    nothingWritten();

    // Only a check of what is there now opens the way again, and the question says what that check found.
    const THIRD = COMPOSE.replace("wiki:2", "wiki:5");
    await edit(THIRD);
    (await checkOf(THIRD))(changing);
    await waitFor(() => expect(button("Save and recreate").disabled).toBe(false));
    nothingWritten();
    fireEvent.click(button("Save and recreate"));
    const question = asked("Save and recreate wiki?");
    expect(within(question).getByText("recreate Wiki")).toBeTruthy();
    fireEvent.click(within(question).getByRole("button", { name: "Save and recreate" }));

    await waitFor(() => expect(jobs).toHaveLength(1));
    expect(asks.find(({ kind }) => kind === "save")).toMatchObject({ files: [{ text: THIRD }] });
  });

  it("rebuilds one that builds its images only once it is said yes to", async () => {
    read = { ...files(), files: { ...files().files!, builds: true } };
    show();
    await editor();
    fireEvent.click(button("Rebuild"));
    expect(within(asked("Rebuild wiki?")).getByRole("note").textContent).toContain("each is down while that runs");
    expect(jobs).toEqual([]);
    sayYes("Rebuild wiki?", "Rebuild");
    await waitFor(() =>
      expect(jobs).toEqual([{ action: "stack_rebuild", stack: { project: "wiki", removeData: false } }]),
    );
  });

  it("can recreate from the files as they are, with nothing edited", async () => {
    show();
    await editor();
    expect(button("Save").disabled).toBe(true);
    await waitFor(() => expect(button("Recreate").disabled).toBe(false));
    fireEvent.click(button("Recreate"));
    // Compose's own check finds nothing to change: said in place of the interruption.
    expect(within(asked("Recreate wiki?")).getByRole("note").textContent).toBe(
      "By Compose's own check this changes no container.",
    );
    expect(jobs).toEqual([]);
    sayYes("Recreate wiki?", "Recreate");
    await waitFor(() => expect(jobs).toHaveLength(1));
    expect(asks.some(({ kind }) => kind === "save")).toBe(false);
  });

  // FIX-218: a job that was accepted and can no longer be read is not shown as simply still going.
  it("says a recreate's outcome is not known when its status cannot be read, and asks for it once", async () => {
    const answering = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) =>
      url === apiPath(API_ROUTES.job, { jobId: "j1" })
        ? new Response(JSON.stringify({ error: "not_found" }), { status: 404 })
        : answering(url, init),
    );
    show();
    await editor();
    await waitFor(() => expect(button("Recreate").disabled).toBe(false));
    fireEvent.click(button("Recreate"));
    sayYes("Recreate wiki?", "Recreate");

    expect(await screen.findByText(/Autoheal could not look at this action again/)).toBeTruthy();
    expect(jobs).toHaveLength(1);
    expect(button("Recreate").disabled).toBe(true);
  });

  it("will not save what Compose cannot read, and says why", async () => {
    check = { ...CALM, problem: "yaml: line 9: did not find expected" };
    show();
    await edit("nonsense");

    expect(await screen.findByText(/yaml: line 9/)).toBeTruthy();
    expect(button("Save").disabled).toBe(true);
    expect(button("Save and recreate").disabled).toBe(true);
  });

  it("shows why a save was refused, keeping the edit", async () => {
    saveAnswer = { error: "docker-compose.yml changed on the host since it was opened" };
    show();
    await edit(NEW_TAG);
    await waitFor(() => expect(button("Save").disabled).toBe(false));
    fireEvent.click(button("Save"));

    expect(await screen.findByText(/changed on the host/)).toBeTruthy();
    expect(((await editor()) as HTMLTextAreaElement).value).toBe(NEW_TAG);
  });

  it("shows what a failed recreate said, with the last file one click away", async () => {
    job = { id: "j1", status: "failed", outcome: "It did not come back", output: "Error: connect ECONNREFUSED" };
    show();
    await edit(NEW_TAG);
    await waitFor(() => expect(button("Save and recreate").disabled).toBe(false));
    fireEvent.click(button("Save and recreate"));
    sayYes("Save and recreate wiki?", "Save and recreate");

    expect(await screen.findByText(/ECONNREFUSED/)).toBeTruthy();
    // Replacing the files waits for a yes too, and says no container changes yet.
    fireEvent.click(await screen.findByRole("button", { name: "Put the last file back" }));
    const putBack = asked("Put the last files of wiki back?");
    expect(within(putBack).getByRole("note").textContent).toContain(
      "No container changes until the stack is recreated",
    );
    expect(asks.some(({ kind }) => kind === "restore")).toBe(false);
    fireEvent.click(within(putBack).getByRole("button", { name: "Put the last files back" }));
    expect(await screen.findByText(/The last file is back/)).toBeTruthy();
    expect(asks.some(({ kind }) => kind === "restore")).toBe(true);
  });

  it("is only looked at when the host keeps it to itself", async () => {
    show(<ComposePanel hostId="h1" project="wiki" readOnly />);
    expect(((await editor()) as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Recreate" })).toBeNull();
  });

  it("says what stops it being opened", async () => {
    read = { error: "Its Compose file is no longer on this host" };
    show();
    expect(await screen.findByText(/no longer on this host/)).toBeTruthy();
  });
});

describe("a stack's row", () => {
  const container = (overrides: Partial<ContainerView>) =>
    ({
      name: "Wiki",
      state: "running",
      health: "healthy",
      handsOff: null,
      image: "wiki:2",
      composeProject: "wiki",
      update: { available: false },
      byItself: { updateLock: null },
      ...overrides,
    }) as unknown as ContainerView;
  const head = (members: ContainerView[]) => <StackHead hostId="h1" stack="wiki" members={members} canRestart />;

  it("stops one that runs once it is said yes to, and starts one that does not at once", async () => {
    show(head([container({}), container({ name: "Wiki-DB", state: "exited" })]));
    fireEvent.click(await screen.findByRole("button", { name: "Stop stack wiki" }));
    // Under its header: which of its containers stop, which are left, and what stopping means.
    const question = asked("Stop stack wiki?");
    expect(within(question).getByText("stops 1: Wiki")).toBeTruthy();
    expect(within(question).getByText("left alone: Wiki-DB")).toBeTruthy();
    expect(within(question).getByRole("note").textContent).toBe("They stay down until the stack is started again.");
    expect(question.className).toContain("ask-band-warning");
    expect(jobs).toEqual([]);
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Stop stack wiki?" })).toBeNull();
    expect(jobs).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Stop stack wiki" }));
    fireEvent.click(within(asked("Stop stack wiki?")).getByRole("button", { name: "Stop stack" }));
    await waitFor(() =>
      expect(jobs).toEqual([{ action: "stack_stop", stack: { project: "wiki", removeData: false } }]),
    );
    cleanup();
    jobs = [];
    show(head([container({ state: "exited" })]));
    fireEvent.click(await screen.findByRole("button", { name: "Start stack wiki" }));
    await waitFor(() =>
      expect(jobs).toEqual([{ action: "stack_start", stack: { project: "wiki", removeData: false } }]),
    );
  });

  describe("opened to update, against each image's last check", () => {
    const checked = (name: string, update: Partial<ContainerView["update"]>, database = false) =>
      container({
        name,
        update: { status: "current", checkedAt: 1, policy: "ask", remote: null, reason: null, ...update },
        byItself: { updateLock: database ? "database" : null },
      } as Partial<ContainerView>);
    const openUpdate = async () => fireEvent.click(await screen.findByRole("button", { name: "Update stack wiki" }));
    const rowOf = (name: string) => screen.getByText(name, { selector: ".network-panel-row .mono" }).closest("div")!;

    it("does not call the images up to date when none was checked with success, and says each one's state", async () => {
      show(
        head([
          checked("Wiki", { status: null, checkedAt: null }),
          checked("Wiki-DB", { reason: "The registry did not answer." }),
          checked("Wiki-Cache", { policy: "off" }),
        ]),
      );
      await openUpdate();

      expect(screen.queryByText(/up to date/)).toBeNull();
      expect(screen.getByText(TEXT.containerImages.notChecked(1))).toBeTruthy();
      expect(screen.getByText(TEXT.containerImages.checkFailed(1))).toBeTruthy();
      expect(within(rowOf("Wiki")).getByText("not checked yet")).toBeTruthy();
      expect(within(rowOf("Wiki-DB")).getByText("could not be checked")).toBeTruthy();
      expect(within(rowOf("Wiki-Cache")).getByText("updates off")).toBeTruthy();
    });

    it("says they are up to date when each was checked and found so", async () => {
      show(head([checked("Wiki", {}), checked("Wiki-DB", {})]));
      await openUpdate();

      expect(screen.getByText(new RegExp(`^${TEXT.containerImages.allCurrent}`))).toBeTruthy();
      expect(within(rowOf("Wiki")).getByText("up to date")).toBeTruthy();
    });

    it("counts and sends only what waits now, as the rows change under an open panel", async () => {
      const waits = { status: "available" as const };
      const shown = render(
        <QueryClientProvider client={new QueryClient()}>
          {head([checked("Wiki", waits), checked("Wiki-Cache", waits), checked("Wiki-DB", waits, true)])}
        </QueryClientProvider>,
      );
      await openUpdate();
      // Databases wait to be ticked; the two others are ticked already.
      expect(button("Update 2 containers").disabled).toBe(false);

      // A refresh finds the cache updated by someone else, and another container now waits.
      shown.rerender(
        <QueryClientProvider client={new QueryClient()}>
          {head([
            checked("Wiki", waits),
            checked("Wiki-Cache", {}),
            checked("Wiki-DB", waits, true),
            checked("Wiki-Worker", waits),
          ])}
        </QueryClientProvider>,
      );
      expect(within(rowOf("Wiki-Cache")).getByText("up to date")).toBeTruthy();
      expect(button("Update 2 containers")).toBeTruthy();
      fireEvent.click(screen.getByRole("checkbox", { name: "Update Wiki-Worker" }));
      expect(button("Update 1 container")).toBeTruthy();
    });

    it("says nothing against a data copy on a host reached over SSH: what is reviewed says what is copied", async () => {
      show(head([checked("Wiki", { status: "available" })]));
      await openUpdate();

      expect(screen.queryByText(/cannot keep a data copy/)).toBeNull();
    });
  });

  it("stops one whose only life is a member Docker keeps starting again", async () => {
    show(head([container({ state: "restarting" }), container({ name: "Cache", state: "exited" })]));
    fireEvent.click(await screen.findByRole("button", { name: "Stop stack wiki" }));
    fireEvent.click(within(asked("Stop stack wiki?")).getByRole("button", { name: "Stop stack" }));
    await waitFor(() =>
      expect(jobs).toEqual([{ action: "stack_stop", stack: { project: "wiki", removeData: false } }]),
    );
    expect(screen.queryByRole("button", { name: "Start stack wiki" })).toBeNull();
  });

  it("opens its Compose file in place", async () => {
    show(head([container({})]));
    fireEvent.click(await screen.findByRole("button", { name: "Compose file of wiki" }));
    expect(await editor()).toBeTruthy();
  });

  it("offers only reading on one the host keeps to itself", async () => {
    show(head([container({ handsOff: "self" as ContainerView["handsOff"] })]));
    expect(await screen.findByRole("button", { name: "Compose file of wiki" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop stack wiki" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Update stack wiki" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove stack wiki" })).toBeNull();
  });

  it("keeps data by default when removing, and says what goes", async () => {
    read = {
      error: null,
      removal: {
        containers: ["Wiki"],
        networks: ["wiki_default"],
        sharedNetworks: ["npm"],
        data: [{ path: `${FOLDER}/db`, sizeBytes: 1_200_000_000 }],
        kept: [],
        outside: ["/mnt/storage"],
        volumes: [],
        dataNotRemovable: null,
      },
    };
    show(head([container({})]));
    fireEvent.click(await screen.findByRole("button", { name: "Remove stack wiki" }));
    expect(await screen.findByText(/1 container, and wiki_default/)).toBeTruthy();
    expect(screen.getByText(/1\.2 GB/)).toBeTruthy();
    expect(screen.getByText(/npm · \/mnt\/storage/)).toBeTruthy();

    fireEvent.click(button("Remove the stack, keep its data"));
    await waitFor(() =>
      expect(jobs).toEqual([{ action: "stack_remove", stack: { project: "wiki", removeData: false } }]),
    );
  });

  it("says what stays even with its data removed, and why", async () => {
    read = {
      error: null,
      removal: {
        containers: ["Wiki"],
        networks: [],
        sharedNetworks: [],
        data: [],
        kept: [
          { path: `${FOLDER}/media`, why: "shared", usedBy: ["jellyfin"] },
          { path: `${FOLDER}/odd`, why: "unresolved", usedBy: [] },
        ],
        outside: [],
        volumes: [],
        dataNotRemovable: null,
      },
    };
    show(head([container({})]));
    fireEvent.click(await screen.findByRole("button", { name: "Remove stack wiki" }));
    expect(await screen.findByText(/media · also used by jellyfin/)).toBeTruthy();
    expect(screen.getByText(/odd · could not be confirmed as only its own/)).toBeTruthy();
  });

  it("removes data only when picked, and sends exactly what it showed would go", async () => {
    read = {
      error: null,
      removal: {
        containers: ["Wiki"],
        networks: [],
        sharedNetworks: [],
        data: [{ path: `${FOLDER}/db`, sizeBytes: null }],
        kept: [{ path: `${FOLDER}/media`, why: "shared", usedBy: ["jellyfin"] }],
        outside: [],
        volumes: ["wiki_data"],
        dataNotRemovable: null,
      },
    };
    show(head([container({})]));
    fireEvent.click(await screen.findByRole("button", { name: "Remove stack wiki" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove its data too" }));
    expect(screen.getByText("wiki_data")).toBeTruthy();
    fireEvent.click(button("Remove the stack and its data"));
    const reviewed = { data: [`${FOLDER}/db`], volumes: ["wiki_data"] };
    await waitFor(() =>
      expect(jobs).toEqual([{ action: "stack_remove", stack: { project: "wiki", removeData: true, reviewed } }]),
    );
  });

  it("does not offer to remove data that cannot all be shown, says why, and still removes the stack alone", async () => {
    const why = "wiki has more data than can be shown for review";
    read = {
      error: null,
      removal: {
        containers: ["Wiki"],
        networks: [],
        sharedNetworks: [],
        data: [{ path: `${FOLDER}/db`, sizeBytes: null }],
        kept: [],
        outside: [],
        volumes: ["wiki_data"],
        dataNotRemovable: why,
      },
    };
    show(head([container({})]));
    fireEvent.click(await screen.findByRole("button", { name: "Remove stack wiki" }));
    expect(await screen.findByText(why)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Remove its data too" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(button("Remove the stack, keep its data"));
    await waitFor(() =>
      expect(jobs).toEqual([{ action: "stack_remove", stack: { project: "wiki", removeData: false } }]),
    );
  });
});

describe("a stack that differs from its files", () => {
  const REVISION = "c".repeat(64);
  const BADGE = "See how wiki differs from its files";
  const RECREATE = "Recreate from its files";
  const drift = (over: Partial<StackDriftView> = {}): StackDriftView => ({
    project: "wiki",
    files: ["compose.yaml"],
    unreadable: false,
    revision: REVISION,
    services: [
      {
        service: "wiki",
        container: "Wiki",
        kind: "source",
        fields: [
          { field: "environment", names: ["DB_PASS"] },
          { field: "image", names: [] },
        ],
      },
      { service: "old", container: "old-1", kind: "extra", fields: [] },
    ],
    firstSeenAt: 1,
    lastObservedAt: 2,
    ...over,
  });
  const running = {
    name: "Wiki",
    state: "running",
    health: "healthy",
    handsOff: null,
    image: "wiki:2",
    composeProject: "wiki",
    update: { available: false },
    byItself: { updateLock: null },
  } as unknown as ContainerView;
  const head = (member = running) => <StackHead hostId="h1" stack="wiki" members={[member]} canRestart />;
  const open = async () => fireEvent.click(await screen.findByRole("button", { name: BADGE }));
  const drifted = () => {
    const calls = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls;
    return calls.some(([url]) => url === apiPath(API_ROUTES.stackDrift, { hostId: "h1" }));
  };

  it("shows nothing on a stack with nothing to say, nor on another stack's report", async () => {
    drifts = [drift({ project: "blog" })];
    show(head());
    await waitFor(() => expect(drifted()).toBe(true));
    await screen.findByRole("button", { name: "Stop stack wiki" });
    expect(screen.queryByRole("button", { name: BADGE })).toBeNull();
  });

  it("reads as names alone, and changes nothing until asked and confirmed", async () => {
    drifts = [drift()];
    show(head());
    await open();
    expect(await screen.findByText("How wiki differs from its files")).toBeTruthy();
    expect(screen.getByText("DB_PASS")).toBeTruthy();
    expect(screen.getByText("Its files changed since this container was made.")).toBeTruthy();
    expect(jobs).toEqual([]);

    fireEvent.click(button(RECREATE));
    expect(jobs).toEqual([]);
    expect(screen.getByText(/This recreates wiki from its files/)).toBeTruthy();
    fireEvent.click(button("Cancel"));
    expect(jobs).toEqual([]);

    fireEvent.click(button(RECREATE));
    fireEvent.click(button("Recreate them"));
    await waitFor(() =>
      expect(jobs).toEqual([
        { action: "stack_up", stack: { project: "wiki", removeData: false, reconcile: { revision: REVISION } } },
      ]),
    );
  });

  it("stays read only on a stack the host keeps, and where only a leftover differs", async () => {
    drifts = [drift()];
    show(head({ ...running, handsOff: { reason: "protected" } } as unknown as ContainerView));
    await open();
    await screen.findByText("How wiki differs from its files");
    expect(screen.queryByRole("button", { name: RECREATE })).toBeNull();
    cleanup();

    drifts = [drift({ services: [{ service: "old", container: "old-1", kind: "extra", fields: [] }] })];
    show(head());
    await open();
    await screen.findByText("How wiki differs from its files");
    expect(screen.queryByRole("button", { name: RECREATE })).toBeNull();
  });

  it("says why when the host refused it, as with a review gone stale", async () => {
    job = { id: "j1", status: "failed", outcome: "It has changed since it was read", output: null };
    drifts = [drift()];
    show(head());
    await open();
    fireEvent.click(await screen.findByRole("button", { name: RECREATE }));
    fireEvent.click(button("Recreate them"));
    expect(await screen.findByText("It has changed since it was read")).toBeTruthy();
  });
});
