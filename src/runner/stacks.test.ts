import { spawnSync } from "node:child_process";
import { dataMountsOf } from "./data-coverage.js";
import type { ContainerDetails } from "./incident-report.js";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPOSE_EDIT_PROBLEMS, PROVENANCE_MESSAGES, STACK_LIMITS, STACK_OUTCOMES } from "../shared/constants.js";
import type { StackAnswer } from "../shared/stacks.js";
import type { ContainerSummary } from "./docker-client.js";
import { settingsOf } from "./container-settings.js";
import { Stacks, imageExistsWith } from "./stacks.js";
import { PREVIOUS_SUFFIX } from "./stack-transaction.js";
import { parseImageReference } from "./registry-client.js";
import { PROVENANCE_STATUS, type ImageProvenance, type ImageTrustPolicy } from "../shared/image-provenance.js";

const FOLDER = "/home/alex/docker/wiki";
const COMPOSE = `${FOLDER}/docker-compose.yml`;
const ENV = `${FOLDER}/.env`;
const FILE_TEXT = "services:\n  wiki:\n    image: wiki:2\n    env_file: .env\n";
const ENV_TEXT = "DB_PASS=secret\n";
const member = (name: string, service: string, hash: string, state = "running"): ContainerSummary => ({
  Id: name,
  Names: [`/${name}`],
  State: state,
  Status: state,
  Image: "wiki:2",
  Labels: {
    "com.docker.compose.project": "wiki",
    "com.docker.compose.project.working_dir": FOLDER,
    "com.docker.compose.project.config_files": COMPOSE,
    "com.docker.compose.service": service,
    "com.docker.compose.config-hash": hash,
  },
});
const nameOfMember = (container: ContainerSummary) => container.Names[0]!.replace(/^\//, "");
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const encoded = (text: string) => Buffer.from(text).toString("base64");
const MARK = /echo "(AUTOHEAL-[0-9a-f-]+) 0 file"/;

// Answers a read as a host would, and a check with what Compose would say of the files.
function stacksWith(
  overrides: {
    hashes?: string;
    config?: object;
    checkFails?: string;
    files?: Record<string, string | null>;
    settings?: object;
    imageExists?: boolean | null;
    keptVersions?: string[];
    // Where each path really is on the host; null where it cannot be told. Others are as written.
    canonical?: Record<string, string | null>;
    // Files that, once every link is followed, lie outside the stack's folder.
    outside?: string[];
    // What is there once Compose has run, and how each of those looks when inspected; else as before it.
    membersAfterUp?: ContainerSummary[];
    membersBefore?: ContainerSummary[];
    inspected?: Record<string, object>;
    // What Compose says the stack should have; null when it cannot say.
    wantedServices?: object | null;
    // Runs as each script arrives, for what must happen while another is under way.
    duringScript?: (script: string) => Promise<void>;
    // What the deployment script itself answers: a refusal, or a timeout, which has no exit code.
    deployment?: { exitCode: number | null; output: string };
  } = {},
) {
  const scripts: string[] = [];
  const files: Record<string, string | null> = overrides.files ?? { [COMPOSE]: FILE_TEXT, [ENV]: ENV_TEXT };
  const hostScript = vi.fn(async (script: string) => {
    scripts.push(script);
    await overrides.duringScript?.(script);
    if (overrides.deployment !== undefined && / up -d/.test(script)) return overrides.deployment;
    const mark = MARK.exec(script)?.[1];
    if (mark !== undefined) {
      const paths = [...script.matchAll(/if \[ -f '([^']+)' \]/g)].map((match) => match[1]!);
      const output = paths.flatMap((path, index) => {
        const text = files[path] ?? null;
        const kept = overrides.keptVersions?.includes(path) ? [`${mark} ${index} previous`] : [];
        if (overrides.outside?.includes(path)) return [`${mark} ${index} file`, `${mark} ${index} outside`, ...kept];
        return [`${mark} ${index} file`, text === null ? `${mark} ${index} absent` : encoded(text), ...kept];
      });
      return { exitCode: 0, output: output.join("\n") };
    }
    const batch = /echo "(AUTOHEAL-[0-9a-f-]+) \d+ hashes"/.exec(script)?.[1];
    if (batch !== undefined) {
      const asked = [...script.matchAll(/ (\d+) hashes"/g)].map((match) => match[1]!);
      const services = overrides.wantedServices === null ? null : (overrides.wantedServices ?? { wiki: {} });
      const output = asked.flatMap((index) => [
        `${batch} ${index} hashes`,
        encoded(overrides.hashes ?? `wiki ${HASH_A}`),
        `${batch} ${index} config`,
        services === null ? "" : encoded(JSON.stringify({ services })),
      ]);
      return { exitCode: 0, output: output.join("\n") };
    }
    if (script.includes("config --format json") && !script.includes("config --hash")) {
      const marker = /echo "(AUTOHEAL-[0-9a-f-]+)"/.exec(script)?.[1] ?? "";
      if (overrides.wantedServices === null) return { exitCode: 1, output: marker };
      return {
        exitCode: 0,
        output: `${marker}\n${encoded(JSON.stringify({ services: overrides.wantedServices ?? { wiki: {} } }))}`,
      };
    }
    if (script.includes("config --hash")) {
      if (overrides.checkFails !== undefined) return { exitCode: 9, output: overrides.checkFails };
      const marker = /echo "(AUTOHEAL-[0-9a-f-]+)"/.exec(script)?.[1] ?? "";
      const config = overrides.config ?? { services: { wiki: { image: "wiki:2", env_file: [{ path: ".env" }] } } };
      return {
        exitCode: 0,
        output: `${overrides.hashes ?? `wiki ${HASH_A}`}\n${marker}\n${encoded(JSON.stringify(config))}`,
      };
    }
    const asked = [...script.matchAll(/echo "canonical (\d+) \$\(readlink -f -- '([^']+)'/g)];
    if (asked.length > 0) {
      const lines = asked.map(([, index, path]) => {
        const known = overrides.canonical?.[path!];
        return `canonical ${index} ${known === undefined ? path : (known ?? "")}`;
      });
      return { exitCode: 0, output: lines.join("\n") };
    }
    return { exitCode: 0, output: "done" };
  });
  const stacks = new Stacks({
    docker: {
      containerSummaries: async () => {
        const composeRan = scripts.some((script) => / up -d/.test(script));
        if (composeRan && overrides.membersAfterUp !== undefined) return overrides.membersAfterUp;
        return overrides.membersBefore ?? [member("Wiki", "wiki", HASH_A)];
      },
      networks: async () => [],
      volumes: async () => [],
      inspectImage: async () => null,
      pull: async () => undefined,
      inspect: async (name: string) =>
        (overrides.inspected?.[name] ?? {
          Config: {},
          State: { Running: true, Status: "running" },
          RestartCount: 0,
        }) as never,
    },
    hostScript,
    imageExists: async () => overrides.imageExists ?? true,
    settings: {
      containerAccess: true,
      hostDeploy: true,
      dryRun: false,
      protectedContainers: new Set<string>(),
      selfContainerName: "autoheal",
      ...overrides.settings,
    },
    wait: async () => undefined,
    clock: (() => {
      let now = 0;
      return () => (now += 60_000);
    })(),
  });
  const ask = (request: object): Promise<StackAnswer> =>
    stacks.answer({ id: "r1", project: "wiki", ...request } as never);
  return { stacks, ask, scripts };
}
const hashOf = async (ask: ReturnType<typeof stacksWith>["ask"], path: string) =>
  (await ask({ kind: "read" })).files!.files.find((file) => file.path === path)!.hash;

describe("a stack's files", () => {
  it("reads its Compose file and .env from where Compose says it started", async () => {
    const { ask } = stacksWith();

    const { error, files } = await ask({ kind: "read" });

    expect(error).toBeNull();
    expect(files?.folder).toBe(FOLDER);
    expect(files?.files.map(({ path, kind, text }) => [path, kind, text])).toEqual([
      [COMPOSE, "compose", FILE_TEXT],
      [ENV, "env", ENV_TEXT],
    ]);
  });

  it("offers a .env that is not there yet, and says when the Compose file is gone", async () => {
    const noEnv = await stacksWith({ files: { [COMPOSE]: FILE_TEXT } }).ask({ kind: "read" });
    expect(noEnv.files?.files.find(({ path }) => path === ENV)).toMatchObject({ text: null, hash: null });

    const gone = await stacksWith({ files: {} }).ask({ kind: "read" });
    expect(gone.error).toContain("no longer on this host");
  });

  it("will not read anything on a host that keeps containers closed, or for a project not here", async () => {
    expect((await stacksWith({ settings: { containerAccess: false } }).ask({ kind: "read" })).error).toContain("off");
    const elsewhere = await stacksWith().stacks.answer({ id: "r", project: "other", kind: "read" });
    expect(elsewhere.error).toContain("was not started by Compose");
  });

  it("says what a change would recreate, by Compose's own hash against what runs", async () => {
    const unchanged = await stacksWith().ask({ kind: "check", files: [] });
    expect(unchanged.check).toMatchObject({ problem: null, recreate: [], unchanged: ["Wiki"] });

    const changed = await stacksWith({ hashes: `wiki ${HASH_B}\nnew ${HASH_A}` }).ask({ kind: "check", files: [] });
    expect(changed.check).toMatchObject({ recreate: ["Wiki"], unchanged: [], added: ["new"] });

    const gone = await stacksWith({ hashes: `other ${HASH_A}` }).ask({ kind: "check", files: [] });
    expect(gone.check?.removed).toEqual(["Wiki"]);
  });

  it("counts an edited .env as a change to what reads it, though Compose's hash does not", async () => {
    const { ask } = stacksWith();
    const hash = await hashOf(ask, ENV);
    const answer = await ask({ kind: "check", files: [{ path: ENV, text: "NEW=1\n", hash }] });
    expect(answer.check?.recreate).toEqual(["Wiki"]);
  });

  it("warns of an image that cannot be found, without stopping anything", async () => {
    const config = { services: { wiki: { image: "wiki:nope" } } };
    const answer = await stacksWith({ config, imageExists: false }).ask({ kind: "check", files: [] });
    expect(answer.check).toMatchObject({ problem: null });
    expect(answer.check?.warnings[0]).toContain("wiki:nope could not be found");
  });

  it("never writes what Compose cannot read, or over what changed since it was opened", async () => {
    const broken = stacksWith({ checkFails: "yaml: line 9: did not find expected" });
    const hash = await hashOf(broken.ask, COMPOSE);
    const notRead = await broken.ask({ kind: "save", files: [{ path: COMPOSE, text: "nonsense", hash }] });
    expect(notRead.error).toContain("yaml: line 9");
    expect(broken.scripts.some((script) => script.includes("mv "))).toBe(false);

    const stale = stacksWith();
    const old = await stale.ask({ kind: "save", files: [{ path: COMPOSE, text: FILE_TEXT, hash: "old" }] });
    expect(old.error).toContain("changed on the host");
    expect(stale.scripts.some((script) => script.includes("mv "))).toBe(false);
  });

  it("writes in place, keeping the last version, its owner and its mode", async () => {
    const { ask, scripts } = stacksWith();
    const hash = await hashOf(ask, COMPOSE);

    expect((await ask({ kind: "save", files: [{ path: COMPOSE, text: "services: {}\n", hash }] })).error).toBeNull();

    const write = scripts.find((script) => script.includes("mv "))!;
    expect(write).toContain(`cp -p "$old0" '${COMPOSE}.autoheal-previous'`);
    expect(write).toContain(`cp -p '${COMPOSE}' "$new0"`);
    expect(write).toContain(`mv -f "$new0" '${COMPOSE}'`);
  });

  it("forgets the kept version of a file this save did not write, so putting back restores this save alone", async () => {
    const { ask, scripts } = stacksWith({ keptVersions: [COMPOSE, ENV] });
    const hash = await hashOf(ask, COMPOSE);

    await ask({ kind: "save", files: [{ path: COMPOSE, text: "services: {}\n", hash }] });

    const write = scripts.find((script) => script.includes("mv "))!;
    expect(write).toContain(`rm -f -- '${ENV}.autoheal-previous'`);
    expect(write).not.toContain(`&& rm -f -- '${COMPOSE}.autoheal-previous'`);
    expect(write).toContain(`cp -p "$old0" '${COMPOSE}.autoheal-previous'`);
  });

  it("refuses to save a file that is not this stack's", async () => {
    const { ask } = stacksWith();
    const answer = await ask({ kind: "save", files: [{ path: "/etc/passwd", text: "x", hash: null }] });
    expect(answer.error).toContain("not one of this stack's files");
  });

  it.each([
    ["only watches", { dryRun: true }, "only watches"],
    ["keeps a container to itself", { protectedContainers: new Set(["Wiki"]) }, "read only here"],
    ["is the runner's own", { selfContainerName: "Wiki" }, "read only here"],
  ])("changes nothing on a host that %s, though it can still be read", async (_case, settings, refusal) => {
    const { ask, stacks, scripts } = stacksWith({ settings });
    const hash = await hashOf(ask, COMPOSE);
    scripts.length = 0;

    expect((await ask({ kind: "save", files: [{ path: COMPOSE, text: "x", hash }] })).error).toContain(refusal);
    expect((await stacks.run("stack_up", { project: "wiki", removeData: false })).outcome).toContain(refusal);
    expect((await ask({ kind: "restore" })).error).toContain(refusal);
    expect(scripts.some((script) => /mv |up -d|cp -p/.test(script))).toBe(false);
  });

  it("neither opens nor changes a stack's files on a host that keeps changes off, though it still shows its logs", async () => {
    const { ask, stacks, scripts } = stacksWith({ settings: { hostDeploy: false } });

    expect((await ask({ kind: "read" })).error).toBe(STACK_OUTCOMES.filesOff);
    expect((await ask({ kind: "check", files: [] })).error).toBe(STACK_OUTCOMES.filesOff);
    const changesOff = STACK_OUTCOMES.deployOff;
    expect((await ask({ kind: "save", files: [{ path: COMPOSE, text: "x", hash: null }] })).error).toBe(changesOff);
    expect((await stacks.run("stack_up", { project: "wiki", removeData: false })).outcome).toContain(changesOff);
    expect((await ask({ kind: "restore" })).error).toBe(changesOff);
    expect(scripts).toEqual([]);

    expect((await ask({ kind: "logs" })).error).toBeNull();
  });

  describe("its logs", () => {
    const logsWith = (answer: { exitCode: number | null; output: string }) => {
      const { ask, stacks } = stacksWith();
      (stacks as unknown as { dependencies: { hostScript: unknown } }).dependencies.hostScript = async () => answer;
      return ask({ kind: "logs" });
    };

    it("are every container's lines in time order", async () => {
      const output = "db-1    | 2026-12-01T10:00:02Z ready\nwiki-1  | 2026-12-01T10:00:01Z starting\n";
      expect(await logsWith({ exitCode: 0, output })).toEqual({
        error: null,
        logs: "wiki-1  | 2026-12-01T10:00:01Z starting\ndb-1    | 2026-12-01T10:00:02Z ready",
      });
    });

    it("are empty, with no error, when the stack has written none", async () => {
      expect(await logsWith({ exitCode: 0, output: "" })).toEqual({ error: null, logs: "" });
    });

    it.each([
      ["fails part way", 1, "wiki-1  | 2026-12-01T10:00:01Z PASSWORD=hunter2-but-longer\nno such service: wiki"],
      ["is not there", 127, "sh: docker: not found"],
    ])("are none when Compose %s, only why, masked", async (_, exitCode, output) => {
      const answer = await logsWith({ exitCode, output });
      expect(answer).not.toHaveProperty("logs");
      expect(answer.error).toContain("Could not read the logs of wiki.");
      expect(answer.error).toContain(output.split("\n").at(-1));
      expect(answer.error).not.toContain("hunter2-but-longer");
    });
  });

  it("asks Compose nothing about a stack whose Compose file lies outside its folder", async () => {
    const { ask, scripts } = stacksWith({ outside: [COMPOSE] });

    const checked = await ask({ kind: "check", files: [] });

    expect(checked.check?.problem).toBe(STACK_OUTCOMES.outsideFolder(COMPOSE, FOLDER));
    expect(scripts.some((script) => script.includes("config"))).toBe(false);
  });
});

describe("a stack's files, opened only inside its folder", () => {
  const SECRET = "root:not-a-compose-file\n";
  let root: string;
  let folder: string;
  let elsewhere: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "autoheal-stack-inside-"));
    folder = join(root, "wiki");
    elsewhere = join(root, "elsewhere", "secret.yml");
    mkdirSync(folder);
    mkdirSync(join(root, "elsewhere"));
    writeFileSync(join(folder, "docker-compose.yml"), FILE_TEXT);
    writeFileSync(join(folder, ".env"), ENV_TEXT);
    writeFileSync(elsewhere, SECRET);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // Labels as anything may write them, then the real read script run by a real shell over real files.
  const readWith = (workingFolder: string, composeFile: string) => {
    const labelled = member("Wiki", "wiki", HASH_A);
    labelled.Labels = {
      ...labelled.Labels,
      "com.docker.compose.project.working_dir": workingFolder,
      "com.docker.compose.project.config_files": composeFile,
    };
    const stacks = new Stacks({
      docker: {
        containerSummaries: async () => [labelled],
        networks: async () => [],
        volumes: async () => [],
        inspectImage: async () => null,
        pull: async () => undefined,
        inspect: async () => null,
      },
      hostScript: async (script: string) => {
        const ran = spawnSync("sh", ["-c", script], { encoding: "utf8" });
        return { exitCode: ran.status, output: `${ran.stdout}${ran.stderr}` };
      },
      imageExists: async () => true,
      settings: {
        containerAccess: true,
        hostDeploy: true,
        dryRun: false,
        protectedContainers: new Set<string>(),
        selfContainerName: "autoheal",
      },
      wait: async () => undefined,
      clock: () => 0,
    });
    return stacks.answer({ id: "r1", project: "wiki", kind: "read" });
  };

  it("refuses a Compose file outside its folder, whatever its labels say, and shows none of it", async () => {
    expect(await readWith(folder, elsewhere)).toEqual({ error: STACK_OUTCOMES.outsideFolder(elsewhere, folder) });
  });

  it("refuses a Compose file inside its folder that is a link to one outside it", async () => {
    const linked = join(folder, "docker-compose.override.yml");
    symlinkSync(elsewhere, linked);
    expect(await readWith(folder, linked)).toEqual({ error: STACK_OUTCOMES.outsideFolder(linked, folder) });
  });

  it("leaves out its settings files that are links to files outside its folder, and shows none of them", async () => {
    rmSync(join(folder, ".env"));
    symlinkSync(elsewhere, join(folder, ".env"));
    symlinkSync(elsewhere, join(folder, "app.env"));
    const listing = "services:\n  wiki:\n    image: wiki:2\n    env_file:\n      - .env\n      - app.env\n";
    writeFileSync(join(folder, "docker-compose.yml"), listing);
    const answer = await readWith(folder, join(folder, "docker-compose.yml"));
    expect(answer.error).toBeNull();
    expect(answer.files?.files.map(({ path }) => path)).toEqual([join(folder, "docker-compose.yml")]);
    expect(JSON.stringify(answer)).not.toContain("not-a-compose-file");
  });

  it("opens a stack whose folder is reached through a link, as Compose may have been given it", async () => {
    const throughLink = join(root, "stacks");
    symlinkSync(folder, throughLink);
    const answer = await readWith(throughLink, join(throughLink, "docker-compose.yml"));
    expect(answer.error).toBeNull();
    expect(answer.files?.files.map(({ kind, text }) => [kind, text])).toEqual([
      ["compose", FILE_TEXT],
      ["env", ENV_TEXT],
    ]);
  });
});

describe("a stack as one thing", () => {
  describe("while a deployment of it is running", () => {
    // What happens on the host while the Compose script of `project` is still pending.
    const during = (meanwhile: (host: ReturnType<typeof stacksWith>) => Promise<unknown>) => {
      let done = false;
      const host: ReturnType<typeof stacksWith> = stacksWith({
        duringScript: async (script) => {
          if (done || !/ up -d| down| stop| start/.test(script)) return;
          done = true;
          await meanwhile(host);
        },
      });
      return host;
    };

    it("refuses a save of the same stack's files, and writes none of them", async () => {
      let saved: StackAnswer | undefined;
      const host = during(async (running) => {
        const hash = await hashOf(running.ask, COMPOSE);
        saved = await running.ask({ kind: "save", files: [{ path: COMPOSE, text: "services: {}\n", hash }] });
      });

      const phases: string[] = [];
      const ran = await host.stacks.run(
        "stack_up",
        { project: "wiki", removeData: false },
        { enter: (phase) => void phases.push(phase) },
      );

      expect(ran.succeeded).toBe(true);
      // One line under its row says each step, as an update's does.
      expect(phases).toEqual(["recreating", "checking"]);
      expect(saved!.error).toBe(STACK_OUTCOMES.beingChanged("wiki"));
      // Nothing of that save reached the files Compose was reading.
      expect(host.scripts.some((script) => /mv |cp -p/.test(script))).toBe(false);
    });

    it.each(["stack_up", "stack_rebuild", "stack_stop", "stack_start", "stack_remove"])(
      "refuses a save through %s too, and gives the stack up again once it ends",
      async (action) => {
        let saved: StackAnswer | undefined;
        const host = during(async (running) => {
          const hash = await hashOf(running.ask, COMPOSE);
          saved = await running.ask({ kind: "save", files: [{ path: COMPOSE, text: "services: {}\n", hash }] });
        });

        await host.stacks.run(action, { project: "wiki", removeData: false });

        expect(saved!.error).toBe(STACK_OUTCOMES.beingChanged("wiki"));
        // Once it is over the stack is its own again: the next save goes through.
        const hash = await hashOf(host.ask, COMPOSE);
        expect(
          (await host.ask({ kind: "save", files: [{ path: COMPOSE, text: "services: {}\n", hash }] })).error,
        ).toBeNull();
      },
    );

    it("refuses restoring the previous files, and a settings write that would edit them", async () => {
      let restored: StackAnswer | undefined;
      const host = during(async (running) => {
        restored = await running.ask({ kind: "restore" });
      });

      await host.stacks.run("stack_up", { project: "wiki", removeData: false });

      expect(restored!.error).toBe(STACK_OUTCOMES.beingChanged("wiki"));
    });

    it("refuses a second deployment of the same stack while the first is still going", async () => {
      let second: { succeeded: boolean; outcome: string } | undefined;
      const host = during(async (running) => {
        second = await running.stacks.run("stack_stop", { project: "wiki", removeData: false });
      });

      const first = await host.stacks.run("stack_up", { project: "wiki", removeData: false });

      expect(first.succeeded).toBe(true);
      expect(second).toMatchObject({ succeeded: false, outcome: STACK_OUTCOMES.beingChanged("wiki") });
    });

    it.each([
      ["failed", { exitCode: 1, output: "boom" }],
      ["timed out, so has no exit code of its own", { exitCode: null, output: "" }],
    ])("gives the stack up again when the deployment %s", async (_case, deployment) => {
      const host = stacksWith({ deployment });
      const hash = await hashOf(host.ask, COMPOSE);

      expect(await host.stacks.run("stack_up", { project: "wiki", removeData: false })).toMatchObject({
        succeeded: false,
      });

      // Not left held: the editor saves again rather than being locked out until the runner restarts.
      expect(
        (await host.ask({ kind: "save", files: [{ path: COMPOSE, text: "services: {}\n", hash }] })).error,
      ).toBeNull();
    });

    it("leaves another project on the same host free to deploy while this one is held", async () => {
      const otherLabels = { ...member("Other", "other", HASH_A).Labels, "com.docker.compose.project": "other" };
      const elsewhere: ContainerSummary = { ...member("Other", "other", HASH_A), Labels: otherLabels };
      let alongside: { succeeded: boolean; outcome: string } | undefined;
      let ownSave: StackAnswer | undefined;
      const host: ReturnType<typeof stacksWith> = stacksWith({
        membersBefore: [member("Wiki", "wiki", HASH_A), elsewhere],
        duringScript: async (script) => {
          if (alongside !== undefined || !/ up -d/.test(script)) return;
          alongside = { succeeded: false, outcome: "not asked yet" };
          alongside = await host.stacks.run("stack_stop", { project: "other", removeData: false });
          // This stack's own save is still refused meanwhile, so the two are not one lock.
          const hash = await hashOf(host.ask, COMPOSE);
          ownSave = await host.ask({ kind: "save", files: [{ path: COMPOSE, text: "services: {}\n", hash }] });
        },
      });

      expect(await host.stacks.run("stack_up", { project: "wiki", removeData: false })).toMatchObject({
        succeeded: true,
      });
      // Admitted and carried out, not turned away: the other project's lock is its own.
      expect(alongside).toMatchObject({ succeeded: true, outcome: STACK_OUTCOMES.stopped("other") });
      expect(ownSave!.error).toBe(STACK_OUTCOMES.beingChanged("wiki"));
    });
  });

  it("recreates with the host's own Compose, from the stack's own folder and files", async () => {
    const { stacks, scripts } = stacksWith();

    expect(await stacks.run("stack_up", { project: "wiki", removeData: false })).toMatchObject({ succeeded: true });

    const line = scripts.find((script) => script.includes("up -d"))!;
    expect(line).toContain(`--project-directory '${FOLDER}' -p 'wiki' -f '${COMPOSE}'`);
  });

  it.each([
    ["stack_stop", "-p 'wiki' stop"],
    ["stack_start", "-p 'wiki' start"],
    ["stack_remove", "-p 'wiki' down"],
    ["stack_rebuild", "up -d --build"],
  ])("does %s", async (action, expected) => {
    const { stacks, scripts } = stacksWith();
    await stacks.run(action, { project: "wiki", removeData: false });
    expect(scripts.some((script) => script.includes(expected))).toBe(true);
  });

  it("removes data only when asked, and only inside its own folder", async () => {
    const inside = `${FOLDER}/db`;
    const { stacks, scripts } = stacksWith();
    const summaries = async () => [
      {
        ...member("Wiki", "wiki", HASH_A),
        Mounts: [
          { Type: "bind", Source: inside, Destination: "/db" },
          { Type: "bind", Source: "/mnt/storage", Destination: "/nas" },
          { Type: "bind", Source: FOLDER, Destination: "/all" },
        ],
      },
    ];
    (
      stacks as unknown as { dependencies: { docker: { containerSummaries: unknown } } }
    ).dependencies.docker.containerSummaries = summaries;

    await stacks.run("stack_remove", { project: "wiki", removeData: false });
    expect(scripts.some((script) => script.includes("rm -rf"))).toBe(false);

    const reviewed = { data: [inside], volumes: [] };
    await stacks.run("stack_remove", { project: "wiki", removeData: true, reviewed });
    const script = scripts.find((each) => each.includes("rm -rf"))!;
    expect(script).toContain("down -v");
    expect(script).toContain(`rm -rf '${inside}'`);
    expect(script).not.toContain("/mnt/storage");
    expect(script).not.toContain(`rm -rf '${FOLDER}'`);
  });
});

describe("every lifecycle command on one stack", () => {
  const BASE = `${FOLDER}/deploy/base.yaml`;
  const OVERRIDE = `${FOLDER}/deploy/gpu.override.yaml`;
  const ENVIRONMENT = `${FOLDER}/deploy/prod.env`;
  // The real scripts in a real shell, its folder moved under a test's own; Compose is a stand-in saying how it was called.
  function onHost() {
    const root = mkdtempSync(join(tmpdir(), "autoheal-stack-commands-"));
    const folder = join(root, "wiki");
    mkdirSync(join(folder, "deploy"), { recursive: true });
    const moved = (path: string) => path.replace(FOLDER, folder);
    [BASE, OVERRIDE, ENVIRONMENT].forEach((path) => writeFileSync(moved(path), "x: 1\n"));
    // What Compose alone would find by itself in that folder, and must not be what these commands act on.
    writeFileSync(join(folder, "docker-compose.yml"), "services: {}\n");
    mkdirSync(join(root, "bin"));
    const calls = join(root, "calls");
    writeFileSync(
      join(root, "bin", "docker"),
      `#!/bin/sh\n[ "$2" = version ] && exit 0\necho "$(pwd) $*" >> '${calls}'\n`,
    );
    chmodSync(join(root, "bin", "docker"), 0o755);
    const summaries = [
      {
        ...member("Wiki", "wiki", HASH_A),
        Labels: {
          ...member("Wiki", "wiki", HASH_A).Labels,
          "com.docker.compose.project.config_files": `${BASE},${OVERRIDE}`,
          "com.docker.compose.project.environment_file": ENVIRONMENT,
        },
      },
    ];
    const stacks = new Stacks({
      docker: {
        containerSummaries: async () => summaries,
        networks: async () => [],
        volumes: async () => [],
        inspectImage: async () => null,
        pull: async () => undefined,
        inspect: async () => ({ Config: {}, State: { Running: true, Status: "running" }, RestartCount: 0 }) as never,
      },
      hostScript: async (script: string) => {
        const ran = spawnSync("sh", ["-c", script.replaceAll(FOLDER, folder)], {
          encoding: "utf8",
          env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` },
        });
        return { exitCode: ran.status, output: `${ran.stdout}${ran.stderr}`.replaceAll(folder, FOLDER) };
      },
      imageExists: async () => true,
      settings: {
        containerAccess: true,
        hostDeploy: true,
        dryRun: false,
        protectedContainers: new Set<string>(),
        selfContainerName: "autoheal",
      },
      wait: async () => undefined,
      clock: (() => {
        let now = 0;
        return () => (now += 60_000);
      })(),
    });
    return {
      folder,
      moved,
      run: (action: string, removeData = false) => stacks.run(action, { project: "wiki", removeData }),
      calls: () =>
        existsSync(calls)
          ? readFileSync(calls, "utf8")
              .trim()
              .split("\n")
              .map((line) => line.replaceAll(folder, FOLDER))
          : [],
    };
  }
  const EVERYTHING = `--project-directory ${FOLDER} -p wiki -f ${BASE} -f ${OVERRIDE} --env-file ${ENVIRONMENT}`;

  it.each([
    ["stack_stop", "stop"],
    ["stack_start", "start"],
    ["stack_remove", "down --remove-orphans"],
  ])("%s uses the files and settings up does, from the stack's folder", async (action, command) => {
    const host = onHost();
    expect(await host.run(action)).toMatchObject({ succeeded: true });
    expect(host.calls()).toEqual([`${FOLDER} compose ${EVERYTHING} ${command}`]);
  });

  it("keeps asking for a stack's volumes only when asked, and removes its data only after Compose worked", async () => {
    const host = onHost();
    await host.run("stack_remove", true);
    expect(host.calls()).toEqual([`${FOLDER} compose ${EVERYTHING} down -v --remove-orphans`]);
  });

  it("refuses when some of the files are gone, naming them, as they would describe another stack", async () => {
    const host = onHost();
    rmSync(host.moved(OVERRIDE));
    const result = await host.run("stack_stop");
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain("put them back");
    expect(result.output).toContain(OVERRIDE);
    expect(host.calls()).toEqual([]);
  });

  it("refuses when its settings file is gone though its Compose files are there", async () => {
    const host = onHost();
    rmSync(host.moved(ENVIRONMENT));
    const result = await host.run("stack_remove", true);
    expect(result.succeeded).toBe(false);
    expect(result.output).toContain(ENVIRONMENT);
    expect(host.calls()).toEqual([]);
  });

  it("still reaches a stack whose Compose files are all gone, by its name, away from any other file", async () => {
    const host = onHost();
    rmSync(host.moved(BASE));
    rmSync(host.moved(OVERRIDE));
    rmSync(host.moved(ENVIRONMENT));
    expect(await host.run("stack_remove")).toMatchObject({ succeeded: true });
    expect(host.calls()).toEqual(["/ compose -p wiki down"]);
  });
});

describe("a stack compared with its files", () => {
  const HASHES = `wiki ${HASH_A}`;
  const up = (host: ReturnType<typeof stacksWith>, revision: string) =>
    host.stacks.run("stack_up", { project: "wiki", removeData: false, reconcile: { revision } });
  const changed = { services: { wiki: { image: "wiki:9" } } };
  const running = {
    Id: "Wiki",
    Name: "/Wiki",
    Config: {
      Image: "wiki:2",
      Labels: { "com.docker.compose.service": "wiki", "com.docker.compose.config-hash": HASH_A },
    },
    State: { Running: true, Status: "running" },
    RestartCount: 0,
  };
  const stale = (over: Parameters<typeof stacksWith>[0] = {}) =>
    stacksWith({ wantedServices: changed.services, hashes: HASHES, inspected: { Wiki: running }, ...over });

  it("reports what differs, by one script however many stacks", async () => {
    const elsewhere = {
      ...member("Blog", "wiki", HASH_A),
      Labels: {
        ...member("Blog", "wiki", HASH_A).Labels,
        "com.docker.compose.project": "blog",
        "com.docker.compose.project.working_dir": "/home/alex/docker/blog",
        "com.docker.compose.project.config_files": "/home/alex/docker/blog/docker-compose.yml",
      },
    };
    const host = stale({
      membersBefore: [member("Wiki", "wiki", HASH_A), elsewhere],
      inspected: { Wiki: running, Blog: { ...running, Id: "Blog", Name: "/Blog" } },
    });
    await host.stacks.refreshDrift();
    const report = host.stacks.currentDrift()!;
    expect(report.stacks.map(({ project }) => project).sort()).toEqual(["blog", "wiki"]);
    expect(report.stacks[0]!.services[0]).toMatchObject({ service: "wiki", kind: "runtime" });
    expect(host.scripts.filter((script) => script.includes("config --hash"))).toHaveLength(1);
  });

  it("stays quiet of a stack that matches its files", async () => {
    const host = stacksWith({
      wantedServices: { wiki: { image: "wiki:2" } },
      hashes: HASHES,
      inspected: { Wiki: running },
    });
    await host.stacks.refreshDrift();
    expect(host.stacks.currentDrift()!.stacks).toEqual([]);
  });

  it("does not look while a stack's files are being changed", async () => {
    let lookedDuringChange = false;
    const host = stale({
      duringScript: async (script) => {
        if (lookedDuringChange || !script.includes(".autoheal")) return;
        lookedDuringChange = true;
        await host.stacks.refreshDrift();
      },
    });
    await host.ask({ kind: "restore" });
    expect(lookedDuringChange).toBe(true);
    expect(host.stacks.currentDrift()).toBeNull();
  });

  it("names a stack whose files cannot be read, and never recreates it", async () => {
    const host = stale({ wantedServices: null });
    await host.stacks.refreshDrift();
    const { revision, unreadable } = host.stacks.currentDrift()!.stacks[0]!;
    expect(unreadable).toBe(true);
    expect(await up(host, revision)).toMatchObject({ succeeded: false });
    expect(host.scripts.some((script) => / up -d/.test(script))).toBe(false);
  });

  it("looks at nothing where a host keeps its containers closed, and takes back what it said", async () => {
    const host = stale({ settings: { containerAccess: false } });
    await host.stacks.refreshDrift();
    expect(host.stacks.currentDrift()!.stacks).toEqual([]);
    expect(host.scripts).toEqual([]);
  });

  it("reconciles what was reviewed, only the services that differ, recreating them", async () => {
    const host = stale();
    await host.stacks.refreshDrift();
    const { revision } = host.stacks.currentDrift()!.stacks[0]!;
    const result = await up(host, revision);
    expect(result).toMatchObject({ succeeded: true, outcome: STACK_OUTCOMES.reconciled("wiki", ["wiki"]) });
    expect(host.scripts.some((script) => script.includes("up -d --force-recreate --no-deps 'wiki'"))).toBe(true);
  });

  describe("after a change, with no timer's look in between", () => {
    // Long enough for a look that was started to have been written down.
    const LOOK_WOULD_SHOW_MILLISECONDS = 50;

    it("looks again once a stack was brought up, the change having let go", async () => {
      const host = stale();
      await host.stacks.refreshDrift();
      const before = host.stacks.currentDrift()!;

      expect(await up(host, before.stacks[0]!.revision)).toMatchObject({ succeeded: true });

      await vi.waitFor(() => expect(host.stacks.currentDrift()!.checkedAt).toBeGreaterThan(before.checkedAt));
    });

    it("looks again when what came up did not hold", async () => {
      const exited = { ...running, State: { Running: false, Status: "exited", ExitCode: 1 } };
      const host = stale({ inspected: { Wiki: exited } });

      const result = await host.stacks.run("stack_up", { project: "wiki", removeData: false });

      expect(result).toMatchObject({ succeeded: false });
      await vi.waitFor(() => expect(host.stacks.currentDrift()).not.toBeNull());
    });

    it("does not look after a change that was refused", async () => {
      const host = stale();

      expect(await up(host, "0".repeat(64))).toMatchObject({ succeeded: false });
      await new Promise((resolve) => setTimeout(resolve, LOOK_WOULD_SHOW_MILLISECONDS));

      expect(host.stacks.currentDrift()).toBeNull();
    });
  });

  it("refuses a review gone stale, recreating nothing", async () => {
    const host = stale();
    const result = await up(host, "0".repeat(64));
    expect(result).toMatchObject({ succeeded: false, outcome: STACK_OUTCOMES.driftChanged("wiki") });
    expect(host.scripts.some((script) => / up -d/.test(script))).toBe(false);
  });

  it("refuses once nothing differs any more", async () => {
    const host = stacksWith({
      wantedServices: { wiki: { image: "wiki:2" } },
      hashes: HASHES,
      inspected: { Wiki: running },
    });
    expect(await up(host, "0".repeat(64))).toMatchObject({ succeeded: false });
    expect(host.scripts.some((script) => / up -d/.test(script))).toBe(false);
  });

  it.each([
    ["a protected member", { protectedContainers: new Set(["Wiki"]) }, "read only here"],
    ["a dry-run host", { dryRun: true }, "only watches"],
  ])("never recreates %s, though it can be read and reported", async (_name, settings, refusal) => {
    const host = stale({ settings });
    await host.stacks.refreshDrift();
    const { revision } = host.stacks.currentDrift()!.stacks[0]!;
    expect((await up(host, revision)).outcome).toContain(refusal);
    expect(host.scripts.some((script) => / up -d/.test(script))).toBe(false);
  });

  it("leaves a plain recreate as it was", async () => {
    const host = stale();
    await host.stacks.run("stack_up", { project: "wiki", removeData: false });
    expect(host.scripts.some((script) => script.includes("--force-recreate"))).toBe(false);
  });
});

describe("whether a stack really came back", () => {
  const up = (overrides: Parameters<typeof stacksWith>[0]) =>
    stacksWith(overrides).stacks.run("stack_up", { project: "wiki", removeData: false });
  const running = { Config: {}, State: { Running: true, Status: "running" }, RestartCount: 0 };
  const exited = (exitCode: number, restart = "no") => ({
    Config: {},
    HostConfig: { RestartPolicy: { Name: restart } },
    State: { Running: false, Status: "exited", ExitCode: exitCode },
    RestartCount: 0,
  });
  const init = member("Init", "init", HASH_A, "exited");
  const wiki = member("Wiki", "wiki", HASH_A);
  const replacement = { ...member("Wiki", "wiki", HASH_B, "exited"), Id: "new-wiki" };
  const bothServices = { wiki: {}, init: {} };

  it("succeeds when every service is healthy and a setup step finished with exit 0", async () => {
    const result = await up({
      wantedServices: bothServices,
      membersBefore: [wiki],
      membersAfterUp: [wiki, init],
      inspected: { Wiki: running, Init: exited(0) },
    });
    expect(result).toMatchObject({ succeeded: true });
  });

  it("waits out a setup step still running when first looked at, and counts its exit 0", async () => {
    const result = await up({
      wantedServices: bothServices,
      membersBefore: [wiki],
      membersAfterUp: [wiki, { ...init, State: "running" }],
      inspected: { Wiki: running, Init: exited(0, "on-failure") },
    });
    expect(result).toMatchObject({ succeeded: true });
  });

  it("fails a new container that exited 42, saying so", async () => {
    const result = await up({
      wantedServices: bothServices,
      membersBefore: [wiki],
      membersAfterUp: [wiki, init],
      inspected: { Wiki: running, Init: exited(42) },
    });
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain("Init");
    expect(result.outcome).toContain("exit 42");
  });

  it("fails a setup step that failed again, though it had already exited before", async () => {
    const result = await up({
      wantedServices: bothServices,
      membersBefore: [wiki, init],
      membersAfterUp: [wiki, init],
      inspected: { Wiki: running, Init: exited(1) },
    });
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain("exit 1");
  });

  it("fails when a service Compose wants has no container, and names it", async () => {
    const result = await up({
      wantedServices: bothServices,
      membersBefore: [wiki],
      membersAfterUp: [wiki],
      inspected: { Wiki: running },
    });
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain("init");
  });

  it("fails when nothing at all is left of the stack", async () => {
    const result = await up({ wantedServices: { wiki: {} }, membersBefore: [wiki], membersAfterUp: [] });
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain("wiki");
  });

  it("does not claim success when Compose cannot say what the stack should have", async () => {
    const result = await up({ wantedServices: null, membersAfterUp: [wiki], inspected: { Wiki: running } });
    expect(result.succeeded).toBe(false);
  });

  it("does not expect a service set to no copies", async () => {
    const result = await up({
      wantedServices: { wiki: {}, scaled: { deploy: { replicas: 0 } }, old: { scale: 0 } },
      membersAfterUp: [wiki],
      inspected: { Wiki: running },
    });
    expect(result).toMatchObject({ succeeded: true });
  });

  it("fails a service that was up before and whose new container just ended, even with exit 0", async () => {
    const result = await up({
      wantedServices: { wiki: {} },
      membersBefore: [wiki],
      membersAfterUp: [replacement],
      inspected: { [nameOfMember(replacement)]: exited(0) },
    });
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain("exit 0");
  });

  it("fails what should keep restarting yet stopped with exit 0", async () => {
    const result = await up({
      wantedServices: bothServices,
      membersBefore: [wiki],
      membersAfterUp: [wiki, init],
      inspected: { Wiki: running, Init: exited(0, "always") },
    });
    expect(result.succeeded).toBe(false);
  });

  it("leaves out a crashed container of a service no longer in the file, and a one-off", async () => {
    const orphan = member("Old", "old", HASH_A, "exited");
    const oneOff = member("Wiki-run", "wiki", HASH_A, "exited");
    oneOff.Labels!["com.docker.compose.oneoff"] = "True";
    const result = await up({
      wantedServices: { wiki: {} },
      membersBefore: [wiki, orphan, oneOff],
      membersAfterUp: [wiki, orphan, oneOff],
      inspected: { Wiki: running, Old: exited(137), "Wiki-run": exited(2) },
    });
    expect(result).toMatchObject({ succeeded: true });
  });
});

describe("removing a stack with its data, when something else uses that data", () => {
  const INSIDE = `${FOLDER}/db`;
  const OWN = `${FOLDER}/own`;
  const bind = (Source: string) => ({ Type: "bind", Source, Destination: "/mount" });
  const wiki = () => ({ ...member("Wiki", "wiki", HASH_A), Mounts: [bind(INSIDE), bind(OWN)] });
  const other = (name: string, source: string, state = "running") => ({
    Id: name,
    Names: [`/${name}`],
    State: state,
    Status: state,
    Labels: {},
    Mounts: [bind(source)],
  });
  type Fleet = (ReturnType<typeof wiki> | ReturnType<typeof other>)[];
  const withFleet = (fleet: Fleet, canonical?: Record<string, string | null>) => {
    const made = stacksWith(canonical === undefined ? {} : { canonical });
    (
      made.stacks as unknown as { dependencies: { docker: { containerSummaries: unknown } } }
    ).dependencies.docker.containerSummaries = async () => fleet;
    return made;
  };
  const removed = (scripts: readonly string[]) =>
    scripts.flatMap((script) => [...script.matchAll(/rm -rf '([^']+)'/g)].map((match) => match[1]));
  // What the dashboard sends once its review is on the screen: the folders and volumes it was shown would go.
  const reviewedBy = async (stacks: Stacks) => {
    const { removal } = await stacks.answer({ id: "review", project: "wiki", kind: "removal" });
    return { data: removal!.data.map(({ path }) => path), volumes: removal!.volumes };
  };
  const removeAs = (stacks: Stacks, reviewed?: { data: string[]; volumes: string[] }) =>
    stacks.run("stack_remove", { project: "wiki", removeData: true, ...(reviewed === undefined ? {} : { reviewed }) });
  const remove = async (stacks: Stacks) => removeAs(stacks, await reviewedBy(stacks));

  it.each([
    ["the same folder", INSIDE],
    ["a folder inside it", `${INSIDE}/media`],
    ["the folder above it", FOLDER],
    ["the host's root", "/"],
  ])("leaves it when another stack mounts %s, and removes what is its own alone", async (_what, source) => {
    const { stacks, scripts } = withFleet([wiki(), other("neighbour", source)]);
    const { succeeded, outcome } = await remove(stacks);

    expect(succeeded).toBe(true);
    expect(outcome).toContain(INSIDE);
    expect(removed(scripts)).not.toContain(INSIDE);
    if (source === FOLDER || source === "/") return;
    expect(removed(scripts)).toEqual([OWN]);
  });

  it("counts a stopped container, as it can be started again", async () => {
    const { stacks, scripts } = withFleet([wiki(), other("neighbour", INSIDE, "exited")]);
    await remove(stacks);
    expect(removed(scripts)).toEqual([OWN]);
  });

  it("is not fooled by a link: the other's path resolves to the same folder", async () => {
    const { stacks, scripts } = withFleet([wiki(), other("neighbour", "/srv/alias")], { "/srv/alias": INSIDE });
    await remove(stacks);
    expect(removed(scripts)).toEqual([OWN]);
  });

  it("leaves a folder of its own that is really elsewhere, behind a link", async () => {
    const { stacks, scripts } = withFleet([wiki()], { [INSIDE]: "/mnt/storage/everything" });
    await remove(stacks);
    expect(removed(scripts)).toEqual([OWN]);
    expect(scripts.join("\n")).not.toContain("rm -rf '/mnt/storage");
  });

  it("leaves what it cannot place", async () => {
    const { stacks, scripts } = withFleet([wiki()], { [INSIDE]: null });
    const { outcome } = await remove(stacks);
    expect(removed(scripts)).toEqual([OWN]);
    expect(outcome).toContain(INSIDE);
  });

  it("removes nothing when another container's path cannot be placed, as it could be any of these", async () => {
    const { stacks, scripts } = withFleet([wiki(), other("neighbour", "/srv/gone/deep")], { "/srv/gone/deep": null });
    const { outcome } = await remove(stacks);
    expect(removed(scripts)).toEqual([]);
    expect(outcome).toContain(INSIDE);
    expect(outcome).toContain(OWN);
  });

  it("removes nothing when the host cannot say where anything is", async () => {
    const { stacks, scripts } = withFleet([wiki()], { [FOLDER]: null });
    await remove(stacks);
    expect(removed(scripts)).toEqual([]);
  });

  it("leaves a folder that turns out to be a system folder", async () => {
    const { stacks, scripts } = withFleet([wiki()], { [INSIDE]: "/etc" });
    const { removal } = await stacks.answer({ id: "1", project: "wiki", kind: "removal" });
    expect(removal?.kept).toEqual([{ path: INSIDE, why: "host", usedBy: [] }]);
    await remove(stacks);
    expect(removed(scripts)).toEqual([OWN]);
  });

  it("does not take a folder two of its own members share for shared", async () => {
    const second = { ...member("Db", "db", HASH_A), Mounts: [bind(INSIDE)] };
    const { stacks, scripts } = withFleet([wiki(), second]);
    await remove(stacks);
    expect(removed(scripts).toSorted()).toEqual([INSIDE, OWN].toSorted());
  });

  it("removes everything as before when nothing else uses it", async () => {
    const { stacks, scripts } = withFleet([wiki(), other("unrelated", "/srv/unrelated")]);
    const { outcome } = await remove(stacks);
    expect(removed(scripts).toSorted()).toEqual([INSIDE, OWN].toSorted());
    expect(outcome).toBe(STACK_OUTCOMES.removedWithData("wiki"));
  });

  it("shows beforehand what it will leave and why, as it then does", async () => {
    const { stacks, scripts } = withFleet([wiki(), other("neighbour", INSIDE)]);
    const { removal } = await stacks.answer({ id: "1", project: "wiki", kind: "removal" });

    expect(removal?.data.map(({ path }) => path)).toEqual([OWN]);
    expect(removal?.kept).toEqual([{ path: INSIDE, why: "shared", usedBy: ["neighbour"] }]);
    await remove(stacks);
    expect(removed(scripts)).toEqual(removal?.data.map(({ path }) => path));
  });
});

describe("removing a stack with its data, when what would go has changed since the review", () => {
  const INSIDE = `${FOLDER}/db`;
  const OWN = `${FOLDER}/own`;
  const bind = (Source: string) => ({ Type: "bind", Source, Destination: "/mount" });
  const wiki = () => ({ ...member("Wiki", "wiki", HASH_A), Mounts: [bind(INSIDE), bind(OWN)] });
  const neighbour = () => ({
    Id: "neighbour",
    Names: ["/neighbour"],
    State: "running",
    Status: "running",
    Labels: {},
    Mounts: [bind(INSIDE)],
  });
  type Fleet = (ReturnType<typeof wiki> | ReturnType<typeof neighbour>)[];
  const docker = (stacks: Stacks) =>
    (stacks as unknown as { dependencies: { docker: Record<string, unknown> } }).dependencies.docker;
  const withFleet = (fleet: Fleet, canonical?: Record<string, string | null>) => {
    const made = stacksWith(canonical === undefined ? {} : { canonical });
    docker(made.stacks).containerSummaries = async () => fleet;
    return made;
  };
  const reviewedBy = async (stacks: Stacks) => {
    const { removal } = await stacks.answer({ id: "review", project: "wiki", kind: "removal" });
    return { data: removal!.data.map(({ path }) => path), volumes: removal!.volumes };
  };
  const removeAs = (stacks: Stacks, reviewed?: { data: string[]; volumes: string[] }) =>
    stacks.run("stack_remove", { project: "wiki", removeData: true, ...(reviewed === undefined ? {} : { reviewed }) });
  const removed = (scripts: readonly string[]) =>
    scripts.flatMap((script) => [...script.matchAll(/rm -rf '([^']+)'/g)].map((match) => match[1]));
  const composeRan = (scripts: readonly string[]) => scripts.some((script) => script.includes(" down"));
  const setVolumes = (stacks: Stacks, names: string[]) => {
    docker(stacks).volumes = async (label: string) =>
      label === "com.docker.compose.project=wiki" ? names.map((Name) => ({ Name })) : [];
  };

  it("removes nothing when a folder shown as staying would now go, its neighbour gone since", async () => {
    const { stacks, scripts } = withFleet([wiki(), neighbour()]);
    const reviewed = await reviewedBy(stacks);
    expect(reviewed.data).toEqual([OWN]);
    docker(stacks).containerSummaries = async () => [wiki()];

    const { succeeded, outcome } = await removeAs(stacks, reviewed);

    expect(succeeded).toBe(false);
    expect(outcome).toBe(STACK_OUTCOMES.removalChanged("wiki", INSIDE));
    expect(composeRan(scripts)).toBe(false);
    expect(removed(scripts)).toEqual([]);
  });

  it("removes nothing when a folder that could not be placed at the review can be now", async () => {
    const { stacks, scripts } = withFleet([wiki()], { [INSIDE]: null });
    const reviewed = await reviewedBy(stacks);
    expect(reviewed.data).toEqual([OWN]);
    const later = withFleet([wiki()]);

    const { succeeded, outcome } = await removeAs(later.stacks, reviewed);

    expect(succeeded).toBe(false);
    expect(outcome).toContain(INSIDE);
    expect(composeRan([...scripts, ...later.scripts])).toBe(false);
    expect(removed(later.scripts)).toEqual([]);
  });

  it("removes less than was reviewed when a neighbour has come to use a folder since", async () => {
    const { stacks, scripts } = withFleet([wiki()]);
    const reviewed = await reviewedBy(stacks);
    expect(reviewed.data.toSorted()).toEqual([INSIDE, OWN].toSorted());
    docker(stacks).containerSummaries = async () => [wiki(), neighbour()];

    const { succeeded, outcome } = await removeAs(stacks, reviewed);

    expect(succeeded).toBe(true);
    expect(outcome).toContain(INSIDE);
    expect(removed(scripts)).toEqual([OWN]);
  });

  it("removes nothing for a request that says nothing of what was reviewed, as one from before did not", async () => {
    const { stacks, scripts } = withFleet([wiki()]);

    const { succeeded, outcome } = await removeAs(stacks);

    expect(succeeded).toBe(false);
    expect(outcome).toContain(OWN);
    expect(composeRan(scripts)).toBe(false);
  });

  it("still removes a stack with nothing of its own to remove, whatever the request says of a review", async () => {
    const bare = { ...member("Wiki", "wiki", HASH_A), Mounts: [] };
    const made = stacksWith({});
    docker(made.stacks).containerSummaries = async () => [bare];

    const { succeeded } = await removeAs(made.stacks);

    expect(succeeded).toBe(true);
    expect(composeRan(made.scripts)).toBe(true);
  });

  it("shows the volumes Compose made for it, and removes nothing when there is one more than was shown", async () => {
    const { stacks, scripts } = withFleet([wiki()]);
    setVolumes(stacks, ["wiki_data"]);
    const reviewed = await reviewedBy(stacks);
    expect(reviewed.volumes).toEqual(["wiki_data"]);
    setVolumes(stacks, ["wiki_data", "wiki_uploads"]);

    const { succeeded, outcome } = await removeAs(stacks, reviewed);

    expect(succeeded).toBe(false);
    expect(outcome).toBe(STACK_OUTCOMES.removalChanged("wiki", "wiki_uploads"));
    expect(composeRan(scripts)).toBe(false);
  });

  // FIX-199: Compose removes every volume of the project, listed or not, so a list that is cut is no review.
  const volumesNamed = (count: number) => Array.from({ length: count }, (_, index) => `wiki_data_${index}`);

  it.each([STACK_LIMITS.volumes - 1, STACK_LIMITS.volumes])(
    "shows and removes %i volumes, in whatever order they are listed later",
    async (count) => {
      const { stacks, scripts } = withFleet([wiki()]);
      setVolumes(stacks, volumesNamed(count));
      const { removal } = await stacks.answer({ id: "review", project: "wiki", kind: "removal" });
      expect(removal).toMatchObject({ dataNotRemovable: null });
      expect(removal!.volumes).toHaveLength(count);
      const reviewed = await reviewedBy(stacks);
      setVolumes(stacks, volumesNamed(count).reverse());

      expect((await removeAs(stacks, reviewed)).succeeded).toBe(true);
      expect(scripts.some((script) => script.includes("down -v"))).toBe(true);
    },
  );

  it("says its data cannot go when there is one volume more than it can show, and removes nothing if asked anyway", async () => {
    const { stacks, scripts } = withFleet([wiki()]);
    const names = volumesNamed(STACK_LIMITS.volumes + 1);
    setVolumes(stacks, names);
    const { removal } = await stacks.answer({ id: "review", project: "wiki", kind: "removal" });
    const why = STACK_OUTCOMES.removalTooMuch("wiki", removal!.data.length, names.length);
    expect(removal).toMatchObject({ dataNotRemovable: why });
    // Still within what an older dashboard takes.
    expect(removal!.volumes).toHaveLength(STACK_LIMITS.volumes);

    // Even shown every name, as nothing on a screen could have.
    const asked = await removeAs(stacks, { data: removal!.data.map(({ path }) => path), volumes: names });

    expect(asked).toMatchObject({ succeeded: false, outcome: why });
    expect(composeRan(scripts)).toBe(false);
    expect(removed(scripts)).toEqual([]);
  });

  it("removes nothing when its volumes grew past what can be shown after the review", async () => {
    const { stacks, scripts } = withFleet([wiki()]);
    setVolumes(stacks, volumesNamed(STACK_LIMITS.volumes));
    const reviewed = await reviewedBy(stacks);
    setVolumes(stacks, volumesNamed(STACK_LIMITS.volumes + 1));

    expect((await removeAs(stacks, reviewed)).succeeded).toBe(false);
    expect(composeRan(scripts)).toBe(false);
  });

  it("says the same of one folder more than it can show", async () => {
    const folders = Array.from({ length: STACK_LIMITS.files + 1 }, (_, index) => `${FOLDER}/data-${index}`);
    const many = { ...wiki(), Mounts: folders.map(bind) };
    const { stacks, scripts } = withFleet([many]);
    const { removal } = await stacks.answer({ id: "review", project: "wiki", kind: "removal" });
    expect(removal!.data).toHaveLength(STACK_LIMITS.files);
    expect(removal!.dataNotRemovable).toBe(STACK_OUTCOMES.removalTooMuch("wiki", folders.length, 0));

    expect((await removeAs(stacks, { data: folders, volumes: [] })).succeeded).toBe(false);
    expect(composeRan(scripts)).toBe(false);
    expect(removed(scripts)).toEqual([]);
  });

  it("still removes the stack with its data kept, however many volumes it has", async () => {
    const { stacks, scripts } = withFleet([wiki()]);
    setVolumes(stacks, volumesNamed(STACK_LIMITS.volumes + 1));

    const kept = await stacks.run("stack_remove", { project: "wiki", removeData: false });

    expect(kept.succeeded).toBe(true);
    expect(scripts.some((script) => script.includes("down -v"))).toBe(false);
    expect(removed(scripts)).toEqual([]);
  });

  it("removes nothing when what would go could not be looked at", async () => {
    const { stacks, scripts } = withFleet([wiki()]);
    const reviewed = await reviewedBy(stacks);
    (stacks as unknown as { removalFacts: () => Promise<unknown> }).removalFacts = async () => ({ error: "no answer" });

    const asked = await removeAs(stacks, reviewed);

    expect(asked).toMatchObject({ succeeded: false, outcome: STACK_OUTCOMES.removalNotReviewed("wiki") });
    expect(composeRan(scripts)).toBe(false);
  });

  it("says so when one folder would not go, though a later one did", async () => {
    const { stacks, scripts } = withFleet([wiki()]);
    const reviewed = await reviewedBy(stacks);
    const { hostScript } = (stacks as unknown as { dependencies: { hostScript: (script: string) => Promise<unknown> } })
      .dependencies;
    (stacks as unknown as { dependencies: { hostScript: unknown } }).dependencies.hostScript = async (
      script: string,
    ) => {
      if (!script.includes(" down")) return hostScript(script);
      scripts.push(script);
      // What the shell answers when the first folder will not go and the second does.
      return { exitCode: 5, output: STACK_OUTCOMES.notRemoved(INSIDE) };
    };

    const { succeeded, outcome, output } = await removeAs(stacks, reviewed);

    expect(succeeded).toBe(false);
    expect(outcome).toBe(STACK_OUTCOMES.dataLeft("wiki"));
    expect(output).toContain(INSIDE);
    const script = scripts.find((each) => each.includes(" down"))!;
    expect(script.trimEnd().endsWith("exit $left")).toBe(true);
    for (const path of [INSIDE, OWN]) expect(script).toContain(`rm -rf '${path}' || {`);
  });
});

describe("whether an image is there", () => {
  it("counts the host's copy, a registry's yes and no, and says when it could not tell", async () => {
    const local = imageExistsWith(
      async () => ({ Id: "x" }),
      async () => "sha256:x",
    );
    expect(await local("a")).toBe(true);
    const remote = (digest: () => Promise<string | null>) => imageExistsWith(async () => null, digest);
    expect(await remote(async () => "sha256:x")("a")).toBe(true);
    expect(await remote(async () => Promise.reject(new Error("HTTP 404")))("a")).toBe(false);
    expect(await remote(async () => Promise.reject(new Error("connection reset")))("a")).toBeNull();
  });
});

describe("saving several files as one", () => {
  const WIKI_DETAILS = {
    Id: "Wiki",
    Name: "/Wiki",
    Config: {
      Labels: { "com.docker.compose.project": "wiki", "com.docker.compose.service": "wiki" },
      Env: [],
      Image: "wiki:2",
    },
    HostConfig: {},
    Mounts: [],
    NetworkSettings: { Ports: {}, Networks: {} },
    State: { Running: true, Status: "running" },
    RestartCount: 0,
  } as never;
  const JOURNAL = ".autoheal-transaction";
  const NEW_COMPOSE = "services:\n  wiki:\n    image: wiki:3\n";
  const NEW_ENV = "DB_PASS=changed\n";
  // The real scripts, run by a real shell on real files, its folder moved under a test's own; only Compose is faked.
  function onDisk({
    agreeingCompose = false,
    membersAfterUp,
    details = WIKI_DETAILS,
    droppedBySave = {},
    movesAnotherService = false,
  }: {
    agreeingCompose?: boolean;
    membersAfterUp?: ContainerSummary[];
    details?: never;
    // Variables Compose reads before the save that the saved file no longer gives the service.
    droppedBySave?: Record<string, string>;
    // Whether Compose reads a second service of the app differently once the settings are saved.
    movesAnotherService?: boolean;
  } = {}) {
    let composeRan = false;
    const composeCommands: string[] = [];
    const root = mkdtempSync(join(tmpdir(), "autoheal-stack-save-"));
    const folder = join(root, "wiki");
    const shims = join(root, "bin");
    mkdirSync(folder);
    mkdirSync(shims);
    const composeFile = join(folder, "docker-compose.yml");
    const envFile = join(folder, ".env");
    writeFileSync(composeFile, FILE_TEXT);
    writeFileSync(envFile, ENV_TEXT);
    chmodSync(envFile, 0o640);
    const plan = join(root, "plan");
    const tripped = join(root, "tripped");
    // A rename onto .env fails, or kills the script as a lost machine would; "always" fails every one after it too.
    writeFileSync(
      join(shims, "mv"),
      `#!/bin/sh
eval last=\\\${$#}
what=$(cat '${plan}' 2>/dev/null)
[ -f '${tripped}' ] && [ "$what" = always ] && { echo "mv: refused" >&2; exit 1; }
case "$last" in
  */.env)
    case "$what" in
      fail) echo "mv: refused" >&2; exit 1 ;;
      always) : > '${tripped}'; echo "mv: refused" >&2; exit 1 ;;
      kill) kill -9 $PPID; exit 1 ;;
    esac ;;
  */docker-compose.yml)
    [ "$what" = fail-compose ] && { echo "mv: refused" >&2; exit 1; } ;;
esac
exec /usr/bin/mv "$@"
`,
    );
    chmodSync(join(shims, "mv"), 0o755);
    let hold: Promise<void> = Promise.resolve();
    const checks = { started: 0 };
    const hostScript = vi.fn(async (script: string) => {
      if (script.includes("config --hash")) {
        checks.started += 1;
        await hold;
        const marker = /echo "(AUTOHEAL-[0-9a-f-]+)"/.exec(script)?.[1] ?? "";
        const config = { services: { wiki: { image: "wiki:2", env_file: [{ path: ".env" }] } } };
        return { exitCode: 0, output: `wiki ${HASH_A}\n${marker}\n${encoded(JSON.stringify(config))}` };
      }
      // Never this machine's own Compose or Docker.
      if (script.includes("docker compose version")) {
        if (/ up -d/.test(script)) composeRan = true;
        const [command] = /\bup (?:-d|--no-start)[^\n]*/.exec(script) ?? [];
        if (command !== undefined) composeCommands.push(command);
        const marker = /echo "(AUTOHEAL-[0-9a-f-]+)"/.exec(script)?.[1];
        // The service with whatever the settings wanted once they are saved: Compose reads it as it was asked to.
        const saved = readFileSync(composeFile, "utf8").includes("ADDED");
        const environment = saved ? { ADDED: "1" } : droppedBySave;
        const zone = saved ? "Asia/Tokyo" : "Etc/UTC";
        const another = movesAnotherService ? { db: { image: "postgres:16", environment: { TZ: zone } } } : {};
        const config = { services: { wiki: { image: "wiki:2", environment }, ...another } };
        return agreeingCompose && marker !== undefined
          ? { exitCode: 0, output: `${marker}\n${encoded(JSON.stringify(config))}` }
          : { exitCode: 0, output: "" };
      }
      const ran = spawnSync("sh", ["-c", script.replaceAll(FOLDER, folder)], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${shims}:${process.env.PATH}` },
      });
      return { exitCode: ran.status, output: `${ran.stdout}${ran.stderr}`.replaceAll(folder, FOLDER) };
    });
    const stacks = new Stacks({
      docker: {
        containerSummaries: async () =>
          composeRan && membersAfterUp !== undefined ? membersAfterUp : [member("Wiki", "wiki", HASH_A)],
        networks: async () => [],
        volumes: async () => [],
        inspectImage: async () => null,
        pull: async () => undefined,
        inspect: async () => details,
      },
      hostScript,
      imageExists: async () => true,
      settings: {
        containerAccess: true,
        hostDeploy: true,
        dryRun: false,
        protectedContainers: new Set<string>(),
        selfContainerName: "autoheal",
      },
      wait: async () => undefined,
      clock: (() => {
        let now = 0;
        return () => (now += 60_000);
      })(),
    });
    const ask = (request: object): Promise<StackAnswer> =>
      stacks.answer({ id: "r1", project: "wiki", ...request } as never);
    const hashes = async () => {
      const { files } = await ask({ kind: "read" });
      return {
        compose: files!.files.find((file) => file.path === COMPOSE)!.hash,
        env: files!.files.find((file) => file.path === ENV)?.hash ?? null,
      };
    };
    const saveBoth = async (hash: { compose: string | null; env: string | null }) =>
      ask({
        kind: "save",
        files: [
          { path: COMPOSE, text: NEW_COMPOSE, hash: hash.compose },
          { path: ENV, text: NEW_ENV, hash: hash.env },
        ],
      });
    const contents = () => [readFileSync(composeFile, "utf8"), readFileSync(envFile, "utf8")];
    const leftovers = () =>
      readdirSync(folder).filter((name) => name.includes(".autoheal") && !name.endsWith(".autoheal-previous"));
    return {
      stacks,
      composeCommands,
      root,
      folder,
      composeFile,
      envFile,
      checks,
      ask,
      hashes,
      saveBoth,
      contents,
      leftovers,
      hostScript,
      failRenames: (what: string) => writeFileSync(plan, what),
      healRenames: () => writeFileSync(plan, ""),
      holdChecks: () => {
        let release!: () => void;
        hold = new Promise((resolve) => {
          release = resolve;
        });
        return release;
      },
    };
  }
  const OLD = [FILE_TEXT, ENV_TEXT];
  const NEW = [NEW_COMPOSE, NEW_ENV];

  it("writes both, keeps both last versions, leaves nothing else, and puts both back", async () => {
    const host = onDisk();
    chmodSync(host.composeFile, 0o604);
    expect((await host.saveBoth(await host.hashes())).error).toBeNull();
    expect(host.contents()).toEqual(NEW);
    expect(host.leftovers()).toEqual([]);
    expect(readFileSync(`${host.composeFile}.autoheal-previous`, "utf8")).toBe(FILE_TEXT);
    expect(readFileSync(`${host.envFile}.autoheal-previous`, "utf8")).toBe(ENV_TEXT);
    expect(statSync(host.composeFile).mode & 0o777).toBe(0o604);
    expect(statSync(host.envFile).mode & 0o777).toBe(0o640);

    expect((await host.ask({ kind: "restore" })).error).toBeNull();
    expect(host.contents()).toEqual(OLD);
    expect(host.leftovers()).toEqual([]);
    expect(statSync(host.envFile).mode & 0o777).toBe(0o640);
  });

  it("asks the host as few times as it safely can, as each trip starts a helper container on a slow host", async () => {
    const host = onDisk();
    const hash = await host.hashes();

    host.hostScript.mockClear();
    await host.ask({ kind: "read" });
    // Its Compose file and its .env in one trip.
    expect(host.hostScript).toHaveBeenCalledTimes(1);

    host.hostScript.mockClear();
    expect((await host.saveBoth(hash)).error).toBeNull();
    // An unfinished save, the files, Compose's word, the files again just before writing, and the write.
    expect(host.hostScript).toHaveBeenCalledTimes(5);
    expect(host.contents()).toEqual(NEW);
  });

  it("makes a new .env readable only by its owner", async () => {
    const host = onDisk();
    rmSync(host.envFile);
    expect((await host.saveBoth(await host.hashes())).error).toBeNull();
    expect(readFileSync(host.envFile, "utf8")).toBe(NEW_ENV);
    expect(statSync(host.envFile).mode & 0o777).toBe(0o600);
  });

  it("writes no file it did not read as this stack's, however its path is spelled", async () => {
    const host = onDisk();
    for (const path of [`${FOLDER}/../escaped.env`, `${FOLDER}/notes.txt`]) {
      const answer = await host.ask({ kind: "save", files: [{ path, text: "X=1\n", hash: null }] });
      expect(answer.error).toContain("not one of this stack's files");
    }
    expect(existsSync(join(host.root, "escaped.env"))).toBe(false);
    expect(existsSync(join(host.folder, "notes.txt"))).toBe(false);
  });

  it("makes a new settings file its Compose file names only in a folder really inside its own", async () => {
    const host = onDisk();
    writeFileSync(host.composeFile, "services:\n  wiki:\n    image: wiki:2\n    env_file: conf/app.env\n");
    const outside = join(host.root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(host.folder, "conf"));
    const appEnv = `${FOLDER}/conf/app.env`;
    const save = () => host.ask({ kind: "save", files: [{ path: appEnv, text: "X=1\n", hash: null }] });

    expect((await host.ask({ kind: "read" })).files?.files.map(({ path }) => path)).not.toContain(appEnv);
    expect((await save()).error).toContain("not one of this stack's files");
    expect(readdirSync(outside)).toEqual([]);

    // A real folder there: the same new file is made.
    rmSync(join(host.folder, "conf"));
    mkdirSync(join(host.folder, "conf"));
    expect((await save()).error).toBeNull();
    expect(readFileSync(join(host.folder, "conf", "app.env"), "utf8")).toBe("X=1\n");
  });

  it("takes one of two saves of the same version, the other told to look again", async () => {
    const host = onDisk();
    const hash = await host.hashes();
    const release = host.holdChecks();
    const save = (text: string) => host.ask({ kind: "save", files: [{ path: COMPOSE, text, hash: hash.compose }] });
    const first = save("services:\n  first: {}\n");
    await vi.waitFor(() => expect(host.checks.started).toBeGreaterThan(0));
    const second = save("services:\n  second: {}\n");
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const answers = await Promise.all([first, second]);
    expect(answers[0].error).toBeNull();
    expect(answers[1].error).toContain("being changed");
    expect(readFileSync(host.composeFile, "utf8")).toBe("services:\n  first: {}\n");
  });

  it("does not write over what changed on the host while Compose was reading the new version", async () => {
    const host = onDisk();
    const hash = await host.hashes();
    const release = host.holdChecks();
    const saving = host.saveBoth(hash);
    await vi.waitFor(() => expect(host.checks.started).toBeGreaterThan(0));
    writeFileSync(host.composeFile, "edited: by hand\n");
    release();
    expect((await saving).error).toContain("changed on the host");
    expect(host.contents()).toEqual(["edited: by hand\n", ENV_TEXT]);
  });

  it("leaves the whole old version, and the older kept one, when the second rename fails", async () => {
    const host = onDisk();
    writeFileSync(`${host.composeFile}.autoheal-previous`, "older compose\n");
    writeFileSync(`${host.envFile}.autoheal-previous`, "older env\n");
    const hash = await host.hashes();
    host.failRenames("fail");
    const answer = await host.saveBoth(hash);
    expect(answer.error).toContain("Could not write it");
    expect(host.contents()).toEqual(OLD);
    expect(host.leftovers()).toEqual([]);
    expect(readFileSync(`${host.composeFile}.autoheal-previous`, "utf8")).toBe("older compose\n");
    expect(readFileSync(`${host.envFile}.autoheal-previous`, "utf8")).toBe("older env\n");
  });

  it("removes a file it was creating when another of the set fails", async () => {
    const host = onDisk();
    const hash = await host.hashes();
    rmSync(host.envFile);
    const written = await host.ask({
      kind: "save",
      files: [
        { path: ENV, text: NEW_ENV, hash: null },
        { path: COMPOSE, text: NEW_COMPOSE, hash: hash.compose },
      ],
    });
    expect(written.error).toBeNull();
    expect((await host.ask({ kind: "restore" })).error).toBeNull();
    rmSync(host.envFile);
    rmSync(`${host.envFile}.autoheal-previous`, { force: true });
    host.failRenames("fail-compose");
    const latest = await host.hashes();
    const failed = await host.ask({
      kind: "save",
      files: [
        { path: ENV, text: NEW_ENV, hash: null },
        { path: COMPOSE, text: NEW_COMPOSE, hash: latest.compose },
      ],
    });
    expect(failed.error).toContain("Could not write it");
    expect(existsSync(host.envFile)).toBe(false);
    expect(host.leftovers()).toEqual([]);
  });

  it("puts everything back when a script dies between renames, at the next read", async () => {
    const host = onDisk();
    const hash = await host.hashes();
    host.failRenames("kill");
    expect((await host.saveBoth(hash)).error).not.toBeNull();
    expect(host.contents()).toEqual([NEW_COMPOSE, ENV_TEXT]);
    expect(host.leftovers()).toContain(JOURNAL);

    host.healRenames();
    const { files } = await host.ask({ kind: "read" });
    expect(files!.files.find((file) => file.path === COMPOSE)!.text).toBe(FILE_TEXT);
    expect(host.contents()).toEqual(OLD);
    expect(host.leftovers()).toEqual([]);
  });

  it("puts everything back first when the next thing after such a death is another save", async () => {
    const host = onDisk();
    const hash = await host.hashes();
    host.failRenames("kill");
    await host.saveBoth(hash);
    host.healRenames();
    expect((await host.saveBoth(hash)).error).toBeNull();
    expect(host.contents()).toEqual(NEW);
    expect(host.leftovers()).toEqual([]);
    expect(readFileSync(`${host.composeFile}.autoheal-previous`, "utf8")).toBe(FILE_TEXT);
  });

  it("says so and writes nothing more when it cannot put the old version back, until it can", async () => {
    const host = onDisk();
    const hash = await host.hashes();
    host.failRenames("always");
    const answer = await host.saveBoth(hash);
    expect(answer.error).toContain("could not be finished");
    expect(host.contents()).toEqual([NEW_COMPOSE, ENV_TEXT]);
    expect(host.leftovers()).toContain(JOURNAL);
    // The old copy stays while it is the only one there is.
    const keptCopies = host.leftovers().filter((name) => name.startsWith("docker-compose.yml.autoheal."));
    expect(keptCopies.map((name) => readFileSync(join(host.folder, name), "utf8"))).toContain(FILE_TEXT);

    const again = await host.ask({
      kind: "save",
      files: [{ path: COMPOSE, text: "services: {}\n", hash: hash.compose }],
    });
    expect(again.error).toContain("could not be finished");
    expect(host.contents()).toEqual([NEW_COMPOSE, ENV_TEXT]);
    expect(host.leftovers()).toContain(JOURNAL);

    host.healRenames();
    await host.ask({ kind: "read" });
    expect(host.contents()).toEqual(OLD);
    expect(host.leftovers()).toEqual([]);
  });

  it("will not act on a journal naming a file that is not this stack's", async () => {
    const host = onDisk();
    const outside = join(host.root, "outside");
    writeFileSync(outside, "someone's\n");
    writeFileSync(join(host.folder, JOURNAL), `N ${encoded(outside)} abcdef\n`);
    const hash = { compose: "x", env: "x" };
    const answer = await host.saveBoth(hash);
    expect(answer.error).toContain("could not be finished");
    expect(readFileSync(outside, "utf8")).toBe("someone's\n");
    expect(existsSync(join(host.folder, JOURNAL))).toBe(true);
  });

  it("puts back as one too: a failure leaves the version it started from", async () => {
    const host = onDisk();
    expect((await host.saveBoth(await host.hashes())).error).toBeNull();
    host.failRenames("fail");
    expect((await host.ask({ kind: "restore" })).error).toContain("Could not write it");
    expect(host.contents()).toEqual(NEW);
    expect(host.leftovers()).toEqual([]);
    expect(readFileSync(`${host.composeFile}.autoheal-previous`, "utf8")).toBe(FILE_TEXT);
  });

  it("keeps a save out while a person's settings go into the same files, and puts them back if Compose disagrees", async () => {
    const host = onDisk();
    const hash = await host.hashes();
    const release = host.holdChecks();
    const wanted = { ...settingsOf(WIKI_DETAILS, {}), environment: [{ name: "ADDED", value: "1" }] };
    const applying = host.stacks.applySettings("Wiki", wanted);
    await vi.waitFor(() => expect(host.checks.started).toBeGreaterThan(0));

    const save = await host.ask({ kind: "save", files: [{ path: COMPOSE, text: NEW_COMPOSE, hash: hash.compose }] });
    expect(save.error).toContain("being changed");
    release();
    const applied = await applying;

    expect(applied).toMatchObject({ written: false, reason: expect.stringContaining("Compose") });
    expect(host.contents()).toEqual(OLD);
    expect(host.leftovers()).toEqual([]);
  });

  describe("a person's settings going into a Compose app's file", () => {
    const withAdded = () => ({ ...settingsOf(WIKI_DETAILS, {}), environment: [{ name: "ADDED", value: "1" }] });
    const STOPPED = {
      ...(WIKI_DETAILS as object),
      State: { Running: false, Status: "exited", ExitCode: 0 },
    } as never;

    // FIX-094: files left part old and part new are no reason to change the container beside them.
    it("is a failure, never a reason to change the container alone, while a save of its files is neither finished nor put back", async () => {
      const host = onDisk({ agreeingCompose: true });
      // One setting lives in its Compose file and one in its settings file, so the change is to both.
      const before = "services:\n  wiki:\n    image: wiki:2\n    environment:\n      TOKEN: ${TOKEN}\n";
      writeFileSync(host.composeFile, before);
      writeFileSync(host.envFile, "TOKEN=old\n");
      const both = {
        ...settingsOf(WIKI_DETAILS, {}),
        environment: [
          { name: "TOKEN", value: "abc" },
          { name: "ADDED", value: "1" },
        ],
      };
      host.failRenames("always");

      const applied = await host.stacks.applySettings("Wiki", both);

      expect(applied).toMatchObject({ written: true, result: { succeeded: false } });
      expect(applied.written && applied.result.outcome).toContain("could not be finished");
      // Part new, part old: the very state nothing may be built on.
      expect(host.contents()).toEqual([expect.stringContaining("ADDED"), "TOKEN=old\n"]);
      expect(host.leftovers()).toContain(JOURNAL);
      expect(host.composeCommands).toEqual([]);

      // Asked again while it still cannot be put right: the same, and nothing recreated.
      const again = await host.stacks.applySettings("Wiki", both);
      expect(again).toMatchObject({ written: true, result: { succeeded: false } });
      expect(host.composeCommands).toEqual([]);

      // Once the old version can come back it does, before anything else is tried.
      host.healRenames();
      const after = await host.stacks.applySettings("Wiki", both);
      expect(after.written ? after.result.outcome : (after.reason ?? "")).not.toContain("could not be finished");
      expect(host.leftovers()).not.toContain(JOURNAL);
    });

    it("is a failure too beside a record of a save it may not act on", async () => {
      const host = onDisk({ agreeingCompose: true });
      const outside = join(host.root, "outside");
      writeFileSync(outside, "someone's\n");
      writeFileSync(join(host.folder, JOURNAL), `N ${encoded(outside)} abcdef\n`);

      const applied = await host.stacks.applySettings("Wiki", withAdded());

      expect(applied).toMatchObject({ written: true, result: { succeeded: false } });
      expect(host.composeCommands).toEqual([]);
      expect(readFileSync(host.composeFile, "utf8")).toBe(FILE_TEXT);
    });

    it("changes the file, recreates that container alone, and the last file can be put back", async () => {
      const host = onDisk({ agreeingCompose: true });
      const applied = await host.stacks.applySettings("Wiki", withAdded());

      expect(applied).toEqual({
        written: true,
        result: { succeeded: true, outcome: STACK_OUTCOMES.settingsWritten("Wiki", "docker-compose.yml") },
      });
      expect(readFileSync(host.composeFile, "utf8")).toContain("ADDED");
      expect(host.composeCommands).toEqual(["up -d --no-deps 'wiki' 2>&1"]);
      expect(readFileSync(`${host.composeFile}.autoheal-previous`, "utf8")).toBe(FILE_TEXT);

      // Putting back changes the file alone: a recreate is what puts it to use.
      expect((await host.ask({ kind: "restore" })).error).toBeNull();
      expect(readFileSync(host.composeFile, "utf8")).toBe(FILE_TEXT);
      expect(host.composeCommands).toHaveLength(1);
    });

    it("puts the files back when Compose reads them as losing what nobody asked to change", async () => {
      const host = onDisk({ agreeingCompose: true, droppedBySave: { TZ: "Etc/UTC" } });
      const applied = await host.stacks.applySettings("Wiki", withAdded());

      expect(applied).toEqual({ written: false, reason: COMPOSE_EDIT_PROBLEMS.changedMore });
      expect(host.contents()).toEqual(OLD);
      expect(host.composeCommands).toEqual([]);
    });

    it("puts the files back when Compose reads another service as changed by them, and recreates nothing", async () => {
      const host = onDisk({ agreeingCompose: true, movesAnotherService: true });
      const applied = await host.stacks.applySettings("Wiki", withAdded());

      expect(applied).toEqual({ written: false, reason: COMPOSE_EDIT_PROBLEMS.changedOthers });
      expect(host.contents()).toEqual(OLD);
      expect(host.composeCommands).toEqual([]);
    });

    it("leaves a stopped container stopped", async () => {
      const host = onDisk({ agreeingCompose: true, details: STOPPED });
      const applied = await host.stacks.applySettings("Wiki", withAdded());
      expect(applied).toMatchObject({
        written: true,
        result: { succeeded: true, outcome: STACK_OUTCOMES.settingsWrittenStopped("Wiki", "docker-compose.yml") },
      });
      expect(host.composeCommands).toEqual(["up --no-start --no-deps 'wiki' 2>&1"]);
    });
  });

  it("puts settings back when the container they recreated is not there afterwards", async () => {
    const host = onDisk({ agreeingCompose: true, membersAfterUp: [] });
    const wanted = { ...settingsOf(WIKI_DETAILS, {}), environment: [{ name: "ADDED", value: "1" }] };
    const applied = await host.stacks.applySettings("Wiki", wanted);
    expect(applied).toMatchObject({ written: true, result: { succeeded: false } });
    expect(host.contents()).toEqual(OLD);
  });

  describe("settings that did not hold, and what then became of the files", () => {
    const wanted = () => ({ ...settingsOf(WIKI_DETAILS, {}), environment: [{ name: "ADDED", value: "1" }] });
    type Host = ReturnType<typeof onDisk>;
    // From the moment the new settings are in the Compose file, the host refuses to move anything back onto it.
    const refusePuttingBack = (host: Host) => {
      const run = host.hostScript.getMockImplementation()!;
      host.hostScript.mockImplementation(async (script: string) => {
        if (readFileSync(host.composeFile, "utf8").includes("ADDED")) host.failRenames("fail-compose");
        return run(script);
      });
    };
    // Compose recreates once, and refuses every time after.
    const refuseSecondUp = (host: Host) => {
      const run = host.hostScript.getMockImplementation()!;
      let ups = 0;
      host.hostScript.mockImplementation(async (script: string) => {
        const isUp = script.includes("docker compose version") && / up -d/.test(script);
        if (isUp) ups += 1;
        return isUp && ups > 1 ? { exitCode: 1, output: "no such image" } : run(script);
      });
    };

    it("says the files were not put back when they were not, after a container that did not come back", async () => {
      const host = onDisk({ agreeingCompose: true, membersAfterUp: [] });
      refusePuttingBack(host);

      const applied = await host.stacks.applySettings("Wiki", wanted());

      expect(applied).toMatchObject({ written: true, result: { succeeded: false } });
      const outcome = applied.written ? applied.result.outcome : "";
      expect(outcome).toContain("could not be put back");
      expect(outcome).not.toContain(STACK_OUTCOMES.filesPutBack);
      expect(readFileSync(host.composeFile, "utf8")).toContain("ADDED");
      // Nothing is recreated from files that are not the ones of before.
      expect(host.composeCommands).toHaveLength(1);
    });

    it("does not go on to change the container alone, calling its file unchanged, when Compose disagreed and the file stayed changed", async () => {
      const host = onDisk({ agreeingCompose: true, droppedBySave: { TZ: "Etc/UTC" } });
      refusePuttingBack(host);

      const applied = await host.stacks.applySettings("Wiki", wanted());

      expect(applied).toMatchObject({ written: true, result: { succeeded: false } });
      const outcome = applied.written ? applied.result.outcome : "";
      expect(outcome).toContain("could not be put back");
      expect(readFileSync(host.composeFile, "utf8")).toContain("ADDED");
      expect(host.composeCommands).toEqual([]);
    });

    it("says so when the files went back but the container could not be recreated from them", async () => {
      const host = onDisk({ agreeingCompose: true, membersAfterUp: [] });
      refuseSecondUp(host);

      const applied = await host.stacks.applySettings("Wiki", wanted());

      expect(applied).toMatchObject({ written: true, result: { succeeded: false } });
      expect(applied.written ? applied.result.outcome : "").toContain(STACK_OUTCOMES.filesPutBackNotUp("Wiki"));
      expect(host.contents()).toEqual(OLD);
    });

    it("takes away a settings file the save itself made, so nothing of settings that did not hold is read later", async () => {
      const host = onDisk({ agreeingCompose: true, membersAfterUp: [] });
      const before = "services:\n  wiki:\n    image: wiki:2\n    environment:\n      TOKEN: ${TOKEN}\n";
      writeFileSync(host.composeFile, before);
      unlinkSync(host.envFile);
      const withToken = { ...settingsOf(WIKI_DETAILS, {}), environment: [{ name: "TOKEN", value: "abc" }] };
      let made = false;
      const run = host.hostScript.getMockImplementation()!;
      host.hostScript.mockImplementation(async (script: string) => {
        made ||= existsSync(host.envFile);
        return run(script);
      });

      const applied = await host.stacks.applySettings("Wiki", withToken);

      // It was made on the way, and is gone again: the folder is as it was found.
      expect(made).toBe(true);
      expect(existsSync(host.envFile)).toBe(false);
      expect(readFileSync(host.composeFile, "utf8")).toBe(before);
      expect(applied.written ? applied.result.succeeded : false).toBe(false);
    });

    it("says they were put back only when they were, and the container recreated from them", async () => {
      const host = onDisk({ agreeingCompose: true, membersAfterUp: [] });

      const applied = await host.stacks.applySettings("Wiki", wanted());

      expect(applied.written ? applied.result.outcome : "").toContain(STACK_OUTCOMES.filesPutBack);
      expect(host.contents()).toEqual(OLD);
      expect(host.composeCommands).toHaveLength(2);
    });
  });

  it("will not start Compose on what an interrupted save left, putting it right first", async () => {
    const host = onDisk({ agreeingCompose: true });
    const hash = await host.hashes();
    host.failRenames("kill");
    await host.saveBoth(hash);
    host.healRenames();
    const ran = await host.stacks.run("stack_up", { project: "wiki", removeData: false });
    expect(ran.succeeded).toBe(true);
    expect(host.contents()).toEqual(OLD);
    expect(host.leftovers()).toEqual([]);
  });
});

describe("a newer version handed to the agent, its tag changed in its files", () => {
  const TAGGED = "services:\n  wiki:\n    image: wiki:2.0 # pinned\n    env_file: .env\n";
  const imageIn = (text: string) => /image: (\S+)/.exec(text)?.[1] ?? "";

  const STOPS = { exitCode: 0, output: "", stops: true };
  const WIKI_DATA = [{ Type: "volume", Name: "wiki-data", Destination: "/data", RW: true }];
  const PULLED = `sha256:${"d".repeat(64)}`;
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  interface TagHostOptions {
    holdsOnNew?: boolean;
    keeps?: boolean;
    text?: string;
    // A new version that does not hold runs on, unhealthy, instead of exiting at once.
    unhealthyOnNew?: boolean;
    mounts?: object[];
    // What Compose answers when told to stop the new version, and whether it really stops; an error is a host that
    // could not be reached.
    stopOnNew?: { exitCode: number | null; output: string; stops: boolean } | Error;
    // Another container, in no stack, that uses the same data and keeps running.
    sharedWriter?: boolean;
    // What its registry says of the new image's signature, under a rule that asks for one unless `covered` is false.
    provenance?: { found: ImageProvenance; covered?: boolean };
    // Its data too big to copy first: the change goes ahead without a copy, as an update does.
    tooMuchData?: boolean;
    // Compose cannot even make the new version, as when its image cannot be pulled.
    pullFailsOnNew?: boolean;
    // What that other container mounts, where it is not the same data.
    writerMounts?: object[];
    // Where it mounts what a person said to leave out of copies.
    leftOutOfCopy?: string[];
    // What a look at its data, while it still runs, finds in the way of a copy.
    blocked?: { reason: string; notes: string[] };
    // Once stopped, Compose cannot start the old version again.
    cannotStartAgain?: boolean;
    // Compose starts the old version again, and it exits at once.
    exitsOnceStartedAgain?: boolean;
    // Compose says the new version is up, and left the container it had, on the old image, running and well.
    composeKeepsOld?: boolean;
    // What Compose answers when told to stop the old version, and whether it really stops.
    stopOnOld?: { exitCode: number | null; output: string; stops: boolean };
    // It was stopped already when the change began.
    stoppedBefore?: boolean;
    // Once the files are on the new version, Docker has no such container.
    vanishesOnNew?: boolean;
    // Done once its data has been copied aside, before the files are written.
    afterCopy?: (folder: string) => void;
  }

  // The real scripts on real files, under a test's own folder; only Compose and Docker are faked.
  function tagHost({
    holdsOnNew = true,
    keeps = true,
    text = TAGGED,
    unhealthyOnNew = false,
    mounts = [],
    stopOnNew = STOPS,
    sharedWriter = false,
    provenance,
    tooMuchData = false,
    pullFailsOnNew = false,
    blocked,
    writerMounts,
    leftOutOfCopy = [],
    cannotStartAgain = false,
    exitsOnceStartedAgain = false,
    composeKeepsOld = false,
    stopOnOld = STOPS,
    stoppedBefore = false,
    vanishesOnNew = false,
    afterCopy = () => undefined,
  }: TagHostOptions = {}) {
    const root = mkdtempSync(join(tmpdir(), "autoheal-retag-"));
    roots.push(root);
    const folder = join(root, "wiki");
    mkdirSync(folder);
    const composeFile = join(folder, "docker-compose.yml");
    writeFileSync(composeFile, text);
    writeFileSync(join(folder, ".env"), ENV_TEXT);
    const commands: string[] = [];
    const onDiskImage = () => imageIn(readFileSync(composeFile, "utf8"));
    // As Compose's stop and up leave it, and the version its container was made from.
    let running = !stoppedBefore;
    let startedAgain = false;
    let madeFrom = "wiki:2.0";
    const resolved = (script: string) => {
      const edited = /printf %s '([^']+)' \| base64 -d > "\$work\/0"/.exec(script)?.[1];
      const read = edited === undefined ? readFileSync(composeFile, "utf8") : Buffer.from(edited, "base64").toString();
      return { services: { wiki: { image: imageIn(read), env_file: [{ path: ".env" }] } } };
    };
    const hostScript = vi.fn(async (script: string) => {
      const marker = /echo "(AUTOHEAL-[0-9a-f-]+)"/.exec(script)?.[1] ?? "";
      if (script.includes("config --hash")) {
        return { exitCode: 0, output: `wiki ${HASH_A}\n${marker}\n${encoded(JSON.stringify(resolved(script)))}` };
      }
      if (script.includes("config --format json")) {
        return { exitCode: 0, output: `${marker}\n${encoded(JSON.stringify(resolved(script)))}` };
      }
      if (script.includes("docker compose version")) {
        const command = / (stop|start|up -d --no-deps|up --no-start --no-deps) (.*) 2>&1/.exec(script);
        if (command !== null) commands.push(`${command[1]} ${command[2]}`);
        const upping = command?.[1] === "up -d --no-deps" || command?.[1] === "start";
        const making = command?.[1] === "up --no-start --no-deps";
        if (upping && pullFailsOnNew && onDiskImage() === "wiki:2.1") {
          return { exitCode: 1, output: "pull access denied for wiki" };
        }
        if (upping && cannotStartAgain && onDiskImage() === "wiki:2.0") {
          return { exitCode: 1, output: "driver failed programming external connectivity" };
        }
        if (upping) {
          running = true;
          startedAgain = true;
        }
        // Compose makes the container anew for another version, unless it leaves the one it had.
        if ((upping || making) && command?.[1] !== "start" && !composeKeepsOld) madeFrom = onDiskImage();
        if (command?.[1] !== "stop") return { exitCode: 0, output: "" };
        const answer = onDiskImage() === "wiki:2.1" ? stopOnNew : stopOnOld;
        if (answer instanceof Error) throw answer;
        if (answer.stops) running = false;
        return { exitCode: answer.exitCode, output: answer.output };
      }
      const ran = spawnSync("sh", ["-c", script.replaceAll(FOLDER, folder)], { encoding: "utf8" });
      return { exitCode: ran.status, output: `${ran.stdout}${ran.stderr}`.replaceAll(folder, FOLDER) };
    });
    // Running on what it was, or on the new version when that holds; else the new version exits at once, or runs on
    // unhealthy.
    const stateOf = () => {
      if (!running) return { Running: false, Status: "exited", ExitCode: 0 };
      if (exitsOnceStartedAgain && startedAgain)
        return { Running: false, Status: "exited", ExitCode: 1, FinishedAt: "2026-11-07T10:00:00Z" };
      const failing = !holdsOnNew && onDiskImage() === "wiki:2.1";
      if (!failing) return { Running: true, Status: "running" };
      if (unhealthyOnNew) return { Running: true, Status: "running", Health: { Status: "unhealthy" } };
      return { Running: false, Status: "exited", ExitCode: 1, FinishedAt: "2026-11-07T10:00:00Z" };
    };
    // Compose makes the container anew for another version.
    const details = () =>
      ({
        Id: madeFrom === "wiki:2.0" ? "Wiki" : "Wiki-made-on-2.1",
        Name: "/Wiki",
        Config: { Labels: member("Wiki", "wiki", HASH_A).Labels, Image: madeFrom },
        Mounts: mounts,
        State: stateOf(),
        RestartCount: 0,
      }) as never;
    const indexer = {
      Id: "Indexer",
      Name: "/Indexer",
      Config: { Labels: {} },
      Mounts: writerMounts ?? mounts,
      State: { Running: true, Status: "running" },
    } as never;
    const outsider: ContainerSummary = { Id: "Indexer", Names: ["/Indexer"], State: "running", Status: "Up" };
    const pulled: string[] = [];
    const wiki = parseImageReference("wiki:2.1")!;
    const provenanceSource =
      provenance === undefined
        ? null
        : {
            policy: (): ImageTrustPolicy => ({
              revision: 1,
              publishers: [{ name: "example", publicKey: "irrelevant here" }],
              required:
                provenance.covered === false
                  ? []
                  : [{ registry: wiki.registry, repository: wiki.repository, publishers: [] }],
            }),
            read: async () => provenance.found,
          };
    const keeper = {
      // Looked at while it runs, before anything is stopped or written.
      survey: vi.fn(async () => {
        // Nothing has been stopped for the change yet: it is as it was.
        expect(running).toBe(!stoppedBefore);
        expect(onDiskImage()).toBe("wiki:2.0");
        return blocked ?? null;
      }),
      take: vi.fn(async (_name: string, taken: ContainerDetails) => {
        // Copied while the old version is still what the files say.
        expect(onDiskImage()).toBe("wiki:2.0");
        if (tooMuchData)
          return { containerId: "Wiki", mounts: [], complete: false, oversized: true as const, outcome: "" };
        // What a copy holds: every writable mount but one a person said to leave out.
        const held = dataMountsOf(taken).filter(({ target }) => !leftOutOfCopy.includes(target));
        afterCopy(folder);
        return { containerId: "Wiki", mounts: held, complete: keeps, outcome: keeps ? "" : " The copy failed." };
      }),
      restore: vi.fn(async () => ({ at: 1, problem: null })),
      discard: vi.fn(async () => undefined),
    };
    const stacks = new Stacks({
      docker: {
        containerSummaries: async () => [
          member("Wiki", "wiki", HASH_A, stoppedBefore ? "exited" : "running"),
          ...(sharedWriter ? [outsider] : []),
        ],
        networks: async () => [],
        volumes: async () => [],
        inspectImage: async () =>
          provenance === undefined ? null : ({ Id: "sha256:new", RepoDigests: [`wiki@${PULLED}`] } as never),
        pull: async (reference: string) => void pulled.push(reference),
        inspect: async (reference: string) => {
          if (reference === "Indexer") return indexer;
          return vanishesOnNew && onDiskImage() === "wiki:2.1" ? null : details();
        },
      },
      provenance: provenanceSource,
      hostScript,
      imageExists: async () => true,
      settings: {
        containerAccess: true,
        hostDeploy: true,
        dryRun: false,
        protectedContainers: new Set<string>(),
        selfContainerName: "autoheal",
      },
      wait: async () => undefined,
      clock: (() => {
        let now = 0;
        return () => (now += 60_000);
      })(),
    });
    return {
      stacks,
      keeper,
      commands,
      composePath: composeFile,
      composeText: () => readFileSync(composeFile, "utf8"),
      previousText: () => readFileSync(`${composeFile}${PREVIOUS_SUFFIX}`, "utf8"),
      pulled,
    };
  }

  it("changes only the tag, copies the data aside first, recreates it, and drops the copy once it holds", async () => {
    const host = tagHost();
    const phases: string[] = [];

    const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper, { enter: (phase) => void phases.push(phase) });

    expect(ran).toEqual({
      succeeded: true,
      outcome: STACK_OUTCOMES.tagChanged(["Wiki"], "2.1", STACK_OUTCOMES.tagLine("docker-compose.yml")),
      output: null,
      tagEnding: "moved",
    });
    expect(host.composeText()).toBe(TAGGED.replace("wiki:2.0", "wiki:2.1"));
    // With the change let go of, the stack is compared with its files again at once, with no timer's look.
    await vi.waitFor(() => expect(host.stacks.currentDrift()).not.toBeNull());
    expect(host.commands).toEqual(["stop 'wiki'", "up -d --no-deps 'wiki'"]);
    expect(host.keeper.take).toHaveBeenCalledTimes(1);
    expect(host.keeper.discard).toHaveBeenCalledWith("Wiki");
    expect(phases).toEqual(["stopping", "keeping_data", "recreating", "checking"]);
  });

  it("puts the data, the file and the old container back when the new version does not come back well", async () => {
    const host = tagHost({ holdsOnNew: false });

    const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

    expect(ran.succeeded).toBe(false);
    expect(ran.outcome).toContain("were put back on 2.0");
    expect(host.composeText()).toBe(TAGGED);
    expect(host.keeper.restore).toHaveBeenCalledWith("Wiki", expect.objectContaining({ Id: "Wiki" }));
    expect(host.commands).toEqual(["stop 'wiki'", "up -d --no-deps 'wiki'", "stop 'wiki'", "up -d --no-deps 'wiki'"]);
  });

  describe("with data too big to copy first", () => {
    it("goes ahead without a copy, as an update does", async () => {
      const host = tagHost({ tooMuchData: true, mounts: WIKI_DATA });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran).toEqual({
        succeeded: true,
        outcome: STACK_OUTCOMES.tagChanged(["Wiki"], "2.1", STACK_OUTCOMES.tagLine("docker-compose.yml")),
        output: null,
        tagEnding: "moved",
      });
    });

    it("leaves it on the new version when that does not come back well, never the old one over its data", async () => {
      const host = tagHost({ tooMuchData: true, holdsOnNew: false, mounts: WIKI_DATA });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(host.commands).toEqual(["stop 'wiki'", "up -d --no-deps 'wiki'"]);
      expect(host.composeText()).toBe(TAGGED.replace("wiki:2.0", "wiki:2.1"));
      expect(host.previousText()).toBe(TAGGED);
      expect(host.keeper.restore).not.toHaveBeenCalled();
      expect(host.keeper.discard).not.toHaveBeenCalled();
      expect(ran).toEqual({
        succeeded: false,
        outcome: STACK_OUTCOMES.tagLeftOnNew(["Wiki"], "2.0", "Wiki: the new container stopped (exit 1)"),
        output: null,
        tagEnding: "needs_you",
      });
    });
  });

  describe("with data too big to copy first, when Compose could not even make the new version", () => {
    it("puts it back as any other, as the new version never opened its data", async () => {
      const host = tagHost({ tooMuchData: true, pullFailsOnNew: true, mounts: WIKI_DATA });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(host.composeText()).toBe(TAGGED);
      expect(host.commands).toEqual(["stop 'wiki'", "up -d --no-deps 'wiki'", "stop 'wiki'", "up -d --no-deps 'wiki'"]);
      expect(ran).toEqual({
        succeeded: false,
        outcome: STACK_OUTCOMES.tagPutBack(["Wiki"], "2.0", "pull access denied for wiki"),
        output: null,
        tagEnding: "recovered",
      });
    });
  });

  describe("putting it back only once nothing can still write its data", () => {
    const ON_NEW = TAGGED.replace("wiki:2.0", "wiki:2.1");

    it("leaves the data, its copy and the files alone when Compose's stop fails and the new version runs on", async () => {
      const refusal = "Error response from daemon: cannot stop container: permission denied";
      const host = tagHost({
        holdsOnNew: false,
        unhealthyOnNew: true,
        mounts: WIKI_DATA,
        stopOnNew: { exitCode: 1, output: refusal, stops: false },
      });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran).toEqual({
        succeeded: false,
        outcome: STACK_OUTCOMES.tagNotPutBack("Wiki: it reports unhealthy", STACK_OUTCOMES.writerStillRunning("Wiki")),
        output: refusal,
        tagEnding: "needs_you",
      });
      expect(host.keeper.restore).not.toHaveBeenCalled();
      expect(host.keeper.discard).not.toHaveBeenCalled();
      expect(host.composeText()).toBe(ON_NEW);
      expect(host.previousText()).toBe(TAGGED);
      expect(host.commands).toEqual(["stop 'wiki'", "up -d --no-deps 'wiki'", "stop 'wiki'"]);
    });

    it("leaves them alone too when the host cannot be reached to stop it", async () => {
      const host = tagHost({ holdsOnNew: false, mounts: WIKI_DATA, stopOnNew: new Error("the host did not answer") });

      await expect(host.stacks.changeTag("Wiki", "2.1", host.keeper)).rejects.toThrow("the host did not answer");

      expect(host.keeper.restore).not.toHaveBeenCalled();
      expect(host.keeper.discard).not.toHaveBeenCalled();
      expect(host.composeText()).toBe(ON_NEW);
    });

    it("puts its own data back though another container writes the directory a person left out of the copy", async () => {
      const PROJECTS = { Type: "bind", Source: "/srv/docker", Destination: "/srv/docker", RW: true };
      const host = tagHost({
        holdsOnNew: false,
        mounts: [...WIKI_DATA, PROJECTS],
        leftOutOfCopy: ["/srv/docker"],
        sharedWriter: true,
        // It writes its own folder inside that directory, and nothing the copy holds.
        writerMounts: [{ Type: "bind", Source: "/srv/docker/indexer", Destination: "/data", RW: true }],
      });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran.outcome).toContain("were put back on 2.0");
      expect(host.keeper.restore).toHaveBeenCalledTimes(1);
      expect(host.composeText()).toBe(TAGGED);
    });

    it("leaves the data alone while another container that uses it keeps running", async () => {
      const host = tagHost({ holdsOnNew: false, mounts: WIKI_DATA, sharedWriter: true });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran).toEqual({
        succeeded: false,
        outcome: STACK_OUTCOMES.tagNotPutBack(
          "Wiki: the new container stopped (exit 1)",
          STACK_OUTCOMES.writerStillRunning("Indexer"),
        ),
        output: null,
        tagEnding: "needs_you",
      });
      expect(host.keeper.restore).not.toHaveBeenCalled();
      expect(host.composeText()).toBe(ON_NEW);
    });

    it("puts everything back, the data once, when every writer is seen stopped though Compose's stop said it failed", async () => {
      const host = tagHost({
        holdsOnNew: false,
        unhealthyOnNew: true,
        mounts: WIKI_DATA,
        stopOnNew: { exitCode: 1, output: "network wiki_default not found", stops: true },
      });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran.outcome).toBe(STACK_OUTCOMES.tagPutBack(["Wiki"], "2.0", "Wiki: it reports unhealthy"));
      expect(host.keeper.restore).toHaveBeenCalledTimes(1);
      expect(host.keeper.discard).toHaveBeenCalledWith("Wiki");
      expect(host.composeText()).toBe(TAGGED);
    });
  });

  describe("held to the publisher rules an update is held to", () => {
    const said = (status: ImageProvenance["status"], publisher: string | null) => ({
      found: {
        status,
        digest: PULLED,
        publisher,
        checkedAt: 1,
        problem: publisher === null ? "it is not signed" : null,
      },
    });

    it("stops nothing for an image a required publisher did not sign", async () => {
      const host = tagHost({ provenance: said(PROVENANCE_STATUS.unsigned, null) });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran.succeeded).toBe(false);
      expect(ran.outcome).toContain(PROVENANCE_MESSAGES.heldBack("wiki:2.1", "it is not signed"));
      expect(host.commands).toEqual([]);
      expect(host.keeper.take).not.toHaveBeenCalled();
      expect(host.composeText()).toBe(TAGGED);
    });

    it("goes ahead to an image its publisher signed, checking the very one it pulled", async () => {
      const host = tagHost({ provenance: said(PROVENANCE_STATUS.verified, "example") });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran.succeeded).toBe(true);
      expect(host.pulled).toEqual(["wiki:2.1"]);
    });

    it("pulls nothing to check where no rule covers the image", async () => {
      const host = tagHost({ provenance: { ...said(PROVENANCE_STATUS.unsigned, null), covered: false } });

      expect((await host.stacks.changeTag("Wiki", "2.1", host.keeper)).succeeded).toBe(true);
      expect(host.pulled).toEqual([]);
    });
  });

  describe("what Compose says it did, checked against what is there", () => {
    it("is no success while the container is healthy on its old image, and keeps the copy until the change is undone", async () => {
      const host = tagHost({ composeKeepsOld: true, mounts: WIKI_DATA });
      let droppedWhileOnNew = false;
      host.keeper.discard.mockImplementation(async () => {
        droppedWhileOnNew ||= host.composeText() !== TAGGED;
      });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran).toEqual({
        succeeded: false,
        outcome: STACK_OUTCOMES.tagPutBack(["Wiki"], "2.0", "Wiki still runs wiki:2.0, not wiki:2.1"),
        output: null,
        tagEnding: "recovered",
      });
      // The files are back on the old version, and the copy was only dropped once they were.
      expect(host.composeText()).toBe(TAGGED);
      expect(host.keeper.restore).toHaveBeenCalledTimes(1);
      expect(droppedWhileOnNew).toBe(false);
    });

    it("is no success when the container is not there afterwards, even one that was to stay stopped", async () => {
      const host = tagHost({ stoppedBefore: true, vanishesOnNew: true });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran.succeeded).toBe(false);
      expect(ran.outcome).toContain("Wiki is no longer there");
    });

    it("starts again only what ran when a stop fails part-way, and says the tag was not changed", async () => {
      const failing = { exitCode: 1, output: "cannot stop container: timeout", stops: true };
      const host = tagHost({ stopOnOld: failing });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran).toMatchObject({
        succeeded: false,
        outcome: STACK_OUTCOMES.tagNotChanged("cannot stop container: timeout"),
        tagEnding: "blocked",
      });
      expect(host.commands).toEqual(["stop 'wiki'", "start 'wiki'"]);
      expect(host.composeText()).toBe(TAGGED);
      expect(host.keeper.take).not.toHaveBeenCalled();

      // One that was stopped before is not started by the recovery.
      const stopped = tagHost({ stopOnOld: failing, stoppedBefore: true });
      await stopped.stacks.changeTag("Wiki", "2.1", stopped.keeper);
      expect(stopped.commands).toEqual(["stop 'wiki'"]);
    });

    it("says it needs a person when what a failed stop left down does not start again", async () => {
      const host = tagHost({
        stopOnOld: { exitCode: 1, output: "cannot stop container: timeout", stops: true },
        exitsOnceStartedAgain: true,
      });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran.succeeded).toBe(false);
      expect(ran.outcome).toMatch(
        /^The tag was not changed: cannot stop container: timeout\. What was stopped for it did not come back \(.+\): it needs you\.$/,
      );
      expect(ran.tagEnding).toBe("needs_you");
    });

    it("looks that it is back before saying so when the files could not be written", async () => {
      const readOnly = (folder: string) => chmodSync(folder, 0o500);
      const writable = (host: ReturnType<typeof tagHost>) => chmodSync(dirname(host.composePath), 0o700);
      const back = tagHost({ afterCopy: readOnly });
      const ran = await back.stacks.changeTag("Wiki", "2.1", back.keeper).finally(() => writable(back));
      expect(ran.succeeded).toBe(false);
      expect(ran.outcome).toMatch(/^The tag was not changed: /);
      expect(ran.outcome).not.toContain("did not come back");
      expect(ran.tagEnding).toBe("blocked");
      expect(back.commands).toEqual(["stop 'wiki'", "up -d --no-deps 'wiki'"]);

      const down = tagHost({ afterCopy: readOnly, cannotStartAgain: true });
      const left = await down.stacks.changeTag("Wiki", "2.1", down.keeper).finally(() => writable(down));
      expect(left.outcome).toContain("What was stopped for it did not come back");
      expect(left.outcome).toContain("it needs you");
      expect(left.tagEnding).toBe("needs_you");
    });
  });

  describe("when its data cannot be copied aside", () => {
    const TOO_MANY = {
      reason: "checkpoint metadata exceeds the supported entry limit, in what it mounts at /srv",
      notes: ["/app/data lies inside what it also mounts at /srv"],
    };

    it("stops nothing, writes nothing and copies nothing when that shows while it still runs", async () => {
      const host = tagHost({ blocked: TOO_MANY, mounts: WIKI_DATA });
      const phases: string[] = [];

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper, {
        enter: (phase) => void phases.push(phase),
      });

      expect(ran).toEqual({
        succeeded: false,
        outcome:
          "Its data cannot be copied aside first (checkpoint metadata exceeds the supported entry limit, in what it mounts at /srv; /app/data lies inside what it also mounts at /srv), so nothing was stopped and nothing was changed.",
        output: null,
        tagEnding: "blocked",
      });
      // The service ran throughout and the file is as it was.
      expect(host.commands).toEqual([]);
      expect(host.composeText()).toBe(TAGGED);
      expect(host.keeper.take).not.toHaveBeenCalled();
      expect(host.keeper.discard).not.toHaveBeenCalled();
      expect(phases).toEqual([]);
    });

    it("names the other running containers that write the same data", async () => {
      const host = tagHost({ blocked: { ...TOO_MANY, notes: [] }, mounts: WIKI_DATA, sharedWriter: true });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran.outcome).toContain("another container writes there too (Indexer)");
      expect(host.commands).toEqual([]);
    });

    it("says it is back as it was when the copy fails only once it was stopped, having checked that it is", async () => {
      const host = tagHost({ keeps: false });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran).toMatchObject({
        succeeded: false,
        outcome: STACK_OUTCOMES.tagNoCopyBack(" The copy failed."),
        tagEnding: "blocked",
      });
      expect(host.keeper.survey).toHaveBeenCalledTimes(1);
      expect(host.composeText()).toBe(TAGGED);
      expect(host.commands).toEqual(["stop 'wiki'", "up -d --no-deps 'wiki'"]);
    });

    it("says it needs a person when what was stopped for the copy does not come back", async () => {
      const host = tagHost({ keeps: false, cannotStartAgain: true });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran.succeeded).toBe(false);
      expect(ran.outcome).toBe(
        STACK_OUTCOMES.tagNoCopyNotBack(" The copy failed.", "driver failed programming external connectivity"),
      );
      expect(ran.outcome).toContain("did not come back");
      expect(ran.tagEnding).toBe("needs_you");
      expect(host.composeText()).toBe(TAGGED);
    });

    it("leaves one that was stopped before the change stopped, and never starts it to recover", async () => {
      const host = tagHost({ keeps: false, stoppedBefore: true });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran).toMatchObject({ succeeded: false, outcome: STACK_OUTCOMES.tagNoCopyBack(" The copy failed.") });
      // Made again, never started.
      expect(host.commands).toEqual(["stop 'wiki'", "up --no-start --no-deps 'wiki'"]);
    });

    it("does not take Compose's word that it started: one that exits again at once needs a person too", async () => {
      const host = tagHost({ keeps: false, exitsOnceStartedAgain: true });

      const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

      expect(ran.succeeded).toBe(false);
      expect(ran.outcome).toContain("did not come back");
      expect(ran.outcome).toContain("it needs you");
      expect(ran.tagEnding).toBe("needs_you");
      expect(host.commands).toEqual(["stop 'wiki'", "up -d --no-deps 'wiki'"]);
    });
  });

  it("stops nothing and writes nothing for a container whose files hold no tag it can change", async () => {
    const built = "services:\n  wiki:\n    build: .\n";
    const host = tagHost({ text: built });

    const ran = await host.stacks.changeTag("Wiki", "2.1", host.keeper);

    expect(ran.succeeded).toBe(false);
    expect(ran.outcome).toContain("has no image line");
    expect(host.composeText()).toBe(built);
    expect(host.commands).toEqual([]);
    expect(host.keeper.take).not.toHaveBeenCalled();
  });
});

describe("a stack brought up, held to the publisher rules an update is held to", () => {
  const PULLED_DIGEST = `sha256:${"c".repeat(64)}`;
  const said = (status: ImageProvenance["status"], publisher: string | null): ImageProvenance => ({
    status,
    digest: PULLED_DIGEST,
    publisher,
    checkedAt: 1,
    problem: publisher === null ? "it is not signed" : null,
  });
  const UNSIGNED = said(PROVENANCE_STATUS.unsigned, null);
  const SIGNED = said(PROVENANCE_STATUS.verified, "example");

  // Compose's reading of the stack's one service, under a rule for wiki, with what the host holds and what the
  // registry says of the signature of any image of it.
  function upHost(wiki: object | null, { found = UNSIGNED, here = [] as string[] } = {}) {
    const scripts: string[] = [];
    const pulled: string[] = [];
    const onHost = new Set(here);
    const covered = parseImageReference("wiki:2")!;
    const stacks = new Stacks({
      docker: {
        containerSummaries: async () => [member("Wiki", "wiki", HASH_A)],
        networks: async () => [],
        volumes: async () => [],
        inspectImage: async (reference: string) =>
          onHost.has(reference) ? ({ Id: "sha256:here", RepoDigests: [`wiki@${PULLED_DIGEST}`] } as never) : null,
        pull: async (reference: string) => {
          pulled.push(reference);
          onHost.add(reference);
        },
        inspect: async () => ({ Config: {}, State: { Running: true, Status: "running" }, RestartCount: 0 }) as never,
      },
      provenance: {
        policy: (): ImageTrustPolicy => ({
          revision: 1,
          publishers: [{ name: "example", publicKey: "irrelevant here" }],
          required: [{ registry: covered.registry, repository: covered.repository, publishers: [] }],
        }),
        read: async () => found,
      },
      hostScript: vi.fn(async (script: string) => {
        scripts.push(script);
        const marker = /echo "(AUTOHEAL-[0-9a-f-]+)"/.exec(script)?.[1] ?? "";
        if (!script.includes("config --format json")) return { exitCode: 0, output: "" };
        const services = wiki === null ? {} : { wiki };
        return { exitCode: 0, output: `${marker}\n${encoded(JSON.stringify({ services }))}` };
      }),
      imageExists: async () => true,
      settings: {
        containerAccess: true,
        hostDeploy: true,
        dryRun: false,
        protectedContainers: new Set<string>(),
        selfContainerName: "autoheal",
      },
      wait: async () => undefined,
      clock: (() => {
        let now = 0;
        return () => (now += 60_000);
      })(),
    });
    return {
      pulled,
      composeRan: () => scripts.some((script) => / up -d/.test(script)),
      up: (action = "stack_up") => stacks.run(action, { project: "wiki", removeData: false }),
    };
  }

  it("pulls a covered image the host lacks and checks it first, bringing nothing up that is not signed", async () => {
    const host = upHost({ image: "wiki:2" });

    const ran = await host.up();

    expect(ran).toMatchObject({
      succeeded: false,
      outcome: PROVENANCE_MESSAGES.heldBack("wiki:2", "it is not signed"),
    });
    expect(host.pulled).toEqual(["wiki:2"]);
    expect(host.composeRan()).toBe(false);
  });

  it("brings it up once the image it pulled is signed", async () => {
    const host = upHost({ image: "wiki:2" }, { found: SIGNED });

    expect(await host.up()).toMatchObject({ succeeded: true });
    expect(host.pulled).toEqual(["wiki:2"]);
    expect(host.composeRan()).toBe(true);
  });

  it("starts what the host already holds as Compose would, and pulls nothing for an image no rule covers", async () => {
    const held = upHost({ image: "wiki:2" }, { here: ["wiki:2"] });
    const uncovered = upHost({ image: "other:1" });

    expect(await held.up()).toMatchObject({ succeeded: true });
    expect(await uncovered.up()).toMatchObject({ succeeded: true });
    expect([...held.pulled, ...uncovered.pulled]).toEqual([]);
  });

  it("brings nothing up whose pull_policy has Compose pull it again after any check", async () => {
    const host = upHost({ image: "wiki:2", pull_policy: "always" }, { found: SIGNED, here: ["wiki:2"] });

    const ran = await host.up();

    expect(ran).toMatchObject({ succeeded: false, outcome: PROVENANCE_MESSAGES.pulledAgain("wiki:2", "always") });
    expect(host.composeRan()).toBe(false);
  });

  it("checks an image pinned to a digest as well", async () => {
    const pinned = `wiki@${PULLED_DIGEST}`;
    const host = upHost({ image: pinned });

    expect(await host.up()).toMatchObject({ succeeded: false });
    expect(host.pulled).toEqual([pinned]);
    expect(host.composeRan()).toBe(false);
  });

  it("leaves an image a rebuild makes on the host to be built, but checks it on an up, where Compose pulls it first", async () => {
    const service = { image: "wiki:2", build: { context: "." } };
    const rebuilt = upHost(service);
    const upped = upHost(service);

    expect(await rebuilt.up("stack_rebuild")).toMatchObject({ succeeded: true });
    expect(rebuilt.pulled).toEqual([]);
    expect(await upped.up()).toMatchObject({ succeeded: false });
    expect(upped.pulled).toEqual(["wiki:2"]);
  });

  it("brings nothing up where Compose cannot say what it would run", async () => {
    const host = upHost(null);

    expect(await host.up()).toMatchObject({ succeeded: false, outcome: STACK_OUTCOMES.unreadable });
    expect(host.composeRan()).toBe(false);
  });
});
