import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  COMPOSE_WORKING_DIR_LABEL,
  INSTALL_OUTCOMES,
  OWN_COMPOSE_TEXT,
} from "../shared/constants.js";
import { COMPOSE_FILE, ENV_FILE } from "../shared/install.js";
import type { OwnIssue, OwnRetry, OwnRun } from "../shared/own-compose.js";
import type { ContainerSummary } from "./docker-client.js";
import { OwnCompose } from "./own-compose.js";

const COMPOSE = "services:\n  wiki:\n    image: wiki:2\n";
const ENV = "DB_PASS=first\n";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const RETRY: OwnRetry = { composeSha256: sha256(COMPOSE), envSha256: sha256(ENV) };
const report = { enter: () => undefined, pulled: () => undefined };

describe("a second try at an install of a person's own files", () => {
  let root: string;
  let folder: string;
  let containers: ContainerSummary[];
  let ups: number;
  let protectedContainers: Set<string>;
  let held: Set<string>;
  let now = 0;
  // The files as Compose reads them, and what its `up` leaves of each service: a container in that state, or none.
  let resolved: { services: Record<string, { image: string; deploy?: { replicas: number } }> };
  let upMakes: (service: string) => "running" | "exited" | null;
  // How many containers `up` makes of each service; one unless a test says.
  let upCount: (service: string) => number;
  // What Docker says of a container looked at by name: as it was listed, an ended one with exit code 0, unless a test
  // says otherwise (undefined: no exit code given; null: gone since it was listed).
  let endedWith: Map<string, number | undefined | null>;
  const inspected = (name: string) => {
    const listed = containers.find((container) => container.Names[0] === `/${name}`);
    if (listed?.State !== "exited") return { State: { Running: true, Status: "running" }, RestartCount: 0 };
    const exitCode = endedWith.has(name) ? endedWith.get(name) : 0;
    if (exitCode === null) return null;
    return { State: { Running: false, Status: "exited", ...(exitCode === undefined ? {} : { ExitCode: exitCode }) } };
  };

  // The files and their checks really run; Compose itself and Docker do not.
  const hostScript = async (script: string) => {
    if (script.includes("config --no-path-resolution")) {
      const mark = /echo "(AUTOHEAL-[0-9a-f-]+)"/.exec(script)![1]!;
      const config = Buffer.from(JSON.stringify(resolved)).toString("base64");
      return { exitCode: 0, output: `${mark}\n${config}\n${mark}\n\n${mark}\n0\n` };
    }
    if (/\bup -d\b/.test(script)) {
      ups += 1;
      for (const [service, { deploy }] of Object.entries(resolved.services)) {
        const made = containers.some((container) => container.Labels?.[COMPOSE_SERVICE_LABEL] === service);
        const state = upMakes(service);
        if (made || deploy?.replicas === 0 || state === null) continue;
        for (let replica = 1; replica <= upCount(service); replica += 1)
          containers.push({ ...member(`wiki-${service}-${replica}`, "wiki", folder, service), State: state });
      }
      return { exitCode: 0, output: "" };
    }
    if (script.includes("writable=") || script.includes("taken=")) {
      const taken = existsSync(folder) && readdirSync(folder).length > 0 ? "taken=1\n" : "";
      return { exitCode: 0, output: `${taken}writable=1\n` };
    }
    const ran = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    return { exitCode: ran.status ?? 1, output: `${ran.stdout}${ran.stderr}` };
  };
  const member = (
    name: string,
    project: string,
    workingDirectory: string,
    service: string = project,
  ): ContainerSummary => ({
    Id: name,
    Names: [`/${name}`],
    State: "running",
    Status: "Up",
    Image: "wiki:2",
    Labels: {
      [COMPOSE_PROJECT_LABEL]: project,
      [COMPOSE_WORKING_DIR_LABEL]: workingDirectory,
      [COMPOSE_SERVICE_LABEL]: service,
    },
  });
  const own = () =>
    new OwnCompose({
      docker: {
        containerSummaries: async () => containers,
        inspect: async (name: string) => inspected(name) as never,
        inspectImage: async () => ({ Id: "wiki:2" }) as never,
        pull: async () => undefined,
        networks: async () => [],
        allVolumes: async () => [],
      } as never,
      files: {} as never,
      hostRoot: "/",
      hostScript,
      imageExists: async () => true,
      settings: {
        hostDeploy: true,
        containerAccess: true,
        dryRun: false,
        selfContainerName: "autoheal",
        protectedContainers,
      },
      maintenanceHeld: (name) => held.has(name),
      wait: async () => undefined,
      clock: () => (now += 60_000),
    });
  const run = (retry: OwnRetry | null, change: Partial<OwnRun> = {}): OwnRun => ({
    own: true,
    folder,
    compose: `${COMPOSE}# edited\n`,
    env: ENV,
    retry,
    ...change,
  });
  const leftBehind = () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, COMPOSE_FILE), COMPOSE);
    writeFileSync(join(folder, ENV_FILE), ENV);
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "autoheal-own-compose-"));
    folder = join(root, "wiki");
    containers = [];
    ups = 0;
    protectedContainers = new Set();
    held = new Set();
    resolved = { services: { wiki: { image: "wiki:2" } } };
    upMakes = () => "running";
    upCount = () => 1;
    endedWith = new Map();
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  describe("the ports its files publish, against those published already", () => {
    const publishing = (
      name: string,
      ports: { IP?: string; PrivatePort: number; PublicPort: number; Type: string }[],
    ): ContainerSummary => ({ ...member(name, name, `/srv/${name}`), Ports: ports });
    const issuesFor = (ports: object[]) => {
      const compose = `services:\n  app:\n    image: app:1\n    ports:\n      - "${(ports[0] as { published: string }).published}:1"\n`;
      const config = { services: { app: { image: "app:1", ports } } };
      return (
        own() as unknown as {
          hostIssues(config: object, files: object, project: string, folder: null): Promise<OwnIssue[]>;
        }
      ).hostIssues(config, { compose, env: "", retry: null }, "app", null);
    };

    it("takes the same port over another transport, or at another address, as free", async () => {
      containers = [
        publishing("dns", [{ IP: "0.0.0.0", PrivatePort: 53, PublicPort: 53, Type: "udp" }]),
        publishing("admin", [{ IP: "127.0.0.1", PrivatePort: 80, PublicPort: 8080, Type: "tcp" }]),
      ];
      expect(await issuesFor([{ published: "53", target: 53, protocol: "tcp" }])).toEqual([]);
      expect(await issuesFor([{ published: "8080", target: 80, protocol: "tcp", host_ip: "192.168.10.5" }])).toEqual(
        [],
      );
      const wildcard = await issuesFor([{ published: "8080", target: 80, protocol: "tcp" }]);
      expect(wildcard.map(({ message }) => message)).toEqual([OWN_COMPOSE_TEXT.portTaken(8080, "admin")]);
      expect(wildcard[0]?.fix?.label).toBe(OWN_COMPOSE_TEXT.usePort(8081));
    });

    it("offers no port past the last there is", async () => {
      containers = [publishing("top", [{ IP: "0.0.0.0", PrivatePort: 1, PublicPort: 65535, Type: "tcp" }])];
      const issues = await issuesFor([{ published: "65535", target: 1, protocol: "tcp" }]);
      expect(issues.map(({ message }) => message)).toEqual([OWN_COMPOSE_TEXT.portTaken(65535, "top")]);
      expect(issues[0]?.fix).toBeNull();
    });
  });

  describe("what its Compose start shows", () => {
    it("is not running while no container of its service has appeared", async () => {
      upMakes = () => null;
      const result = await own().install(run(null), report);
      expect(result).toMatchObject({ succeeded: false, outcome: INSTALL_OUTCOMES.servicesMissing("wiki", ["wiki"]) });
    });

    it("names the services missing when only some appeared", async () => {
      resolved = { services: { wiki: { image: "wiki:2" }, db: { image: "postgres:17" } } };
      upMakes = (service) => (service === "wiki" ? "running" : null);
      const result = await own().install(run(null), report);
      expect(result).toMatchObject({ succeeded: false, outcome: INSTALL_OUTCOMES.servicesMissing("wiki", ["db"]) });
    });

    it("is running once every service it starts is there, one scaled to none left out", async () => {
      resolved = { services: { wiki: { image: "wiki:2" }, spare: { image: "wiki:2", deploy: { replicas: 0 } } } };
      const result = await own().install(run(null), report);
      expect(result).toMatchObject({ succeeded: true, outcome: INSTALL_OUTCOMES.running("wiki") });
    });

    it("takes a setup step that ran and ended well for one that is there", async () => {
      resolved = { services: { wiki: { image: "wiki:2" }, setup: { image: "wiki:2" } } };
      upMakes = (service) => (service === "setup" ? "exited" : "running");
      expect(await own().install(run(null), report)).toMatchObject({ succeeded: true });
    });

    // FIX-152: finished well is what Docker says in so many words, and every container asked for is counted.
    describe("a setup step that has ended", () => {
      const withSetup = () => {
        resolved = { services: { wiki: { image: "wiki:2" }, setup: { image: "wiki:2" } } };
        upMakes = (service) => (service === "setup" ? "exited" : "running");
      };

      it.each([
        ["is gone by the time it is looked at", null, OWN_COMPOSE_TEXT.endUnknown],
        ["has no exit code to show", undefined, OWN_COMPOSE_TEXT.endUnknown],
        ["ended with an error", 1, OWN_COMPOSE_TEXT.exited],
      ])("is not taken as finished when it %s", async (_how, exitCode, problem) => {
        withSetup();
        endedWith.set("wiki-setup-1", exitCode);

        const result = await own().install(run(null), report);

        expect(result).toMatchObject({
          succeeded: false,
          outcome: INSTALL_OUTCOMES.startedBadly("wiki-setup-1", problem),
          logsOf: "wiki-setup-1",
        });
      });

      it("is taken as finished on an exit code of 0, beside a member that runs", async () => {
        withSetup();
        endedWith.set("wiki-setup-1", 0);

        expect(await own().install(run(null), report)).toMatchObject({ succeeded: true });
      });
    });

    describe("a service asked for more than once", () => {
      const scaled = (replicas: number) => {
        resolved = { services: { wiki: { image: "wiki:2", deploy: { replicas } } } };
      };

      it.each([
        [0, 2],
        [1, 2],
      ])("is not running with %i of %i made, and says how many", async (made, replicas) => {
        scaled(replicas);
        upCount = () => made;

        const result = await own().install(run(null), report);

        const missing = [OWN_COMPOSE_TEXT.replicasShort("wiki", made, replicas)];
        expect(result).toMatchObject({ succeeded: false, outcome: INSTALL_OUTCOMES.servicesMissing("wiki", missing) });
      });

      it("is running once both are there", async () => {
        scaled(2);
        upCount = () => 2;

        expect(await own().install(run(null), report)).toMatchObject({ succeeded: true });
      });

      it("is shown before the install as the two containers it will be, and as none when scaled to none", async () => {
        scaled(2);
        expect((await own().check(run(null))).plan?.containers).toEqual(["wiki-wiki-1", "wiki-wiki-2"]);

        resolved = { services: { wiki: { image: "wiki:2" }, spare: { image: "wiki:2", deploy: { replicas: 0 } } } };
        expect((await own().check(run(null))).plan?.containers).toEqual(["wiki-wiki-1"]);
      });
    });

    it("is not running when its files start nothing", async () => {
      resolved = { services: { wiki: { image: "wiki:2", deploy: { replicas: 0 } } } };
      const result = await own().install(run(null), report);
      expect(result).toMatchObject({ succeeded: false, outcome: INSTALL_OUTCOMES.startsNothing("wiki") });
    });
  });

  it("goes ahead over what that install left, replacing its files", async () => {
    leftBehind();
    containers = [member("wiki-1", "wiki", folder)];
    const result = await own().install(run(RETRY), report);
    expect(result.succeeded, result.outcome).toBe(true);
    expect(readFileSync(join(folder, COMPOSE_FILE), "utf8")).toContain("# edited");
    expect(ups).toBe(1);
  });

  it("leaves no settings file behind when the second try asks for none, so what starts is what was reviewed", async () => {
    leftBehind();

    const result = await own().install(run(RETRY, { env: "" }), report);

    expect(result.succeeded).toBe(true);
    expect(existsSync(join(folder, ENV_FILE))).toBe(false);
    expect(readFileSync(join(folder, COMPOSE_FILE), "utf8")).toBe(`${COMPOSE}# edited\n`);
    expect(ups).toBe(1);
    // And a third try, told the last one wrote no settings, finds the folder as that one left it.
    const again = await own().install(
      run({ composeSha256: sha256(`${COMPOSE}# edited\n`), envSha256: sha256("") }),
      report,
    );
    expect(again.succeeded).toBe(true);
  });

  it("still keeps out when the settings file there is not the one the first try wrote, asking for none or not", async () => {
    leftBehind();
    writeFileSync(join(folder, ENV_FILE), "SOMEONE=else\n");

    const result = await own().install(run(RETRY, { env: "" }), report);

    expect(result.succeeded).toBe(false);
    expect(readFileSync(join(folder, ENV_FILE), "utf8")).toBe("SOMEONE=else\n");
    expect(ups).toBe(0);
  });

  it("makes no settings file, and removes none, on a first try that asks for none", async () => {
    const result = await own().install(run(null, { env: "" }), report);

    expect(result.succeeded).toBe(true);
    expect(readdirSync(folder)).toEqual([COMPOSE_FILE]);
  });

  it("goes ahead when that install stopped before writing anything", async () => {
    expect((await own().install(run(RETRY), report)).succeeded).toBe(true);
    expect(readFileSync(join(folder, ENV_FILE), "utf8")).toBe(ENV);
  });

  // FIX-105: the host's own check reads the files as the page does.
  describe("held to what its files really ask for", () => {
    const commented = (rest: string) =>
      `services: # example: |\n  # $TAG is a comment here\n  wiki:\n    image: wiki:2\n${rest}`;

    it("installs files whose comment ends in a pipe, though the comment under it names a variable", async () => {
      const result = await own().install(run(null, { compose: commented(""), env: "" }), report);

      expect(result.succeeded, result.outcome).toBe(true);
      expect(ups).toBe(1);
    });

    it("still refuses a variable the files really use and no setting gives, writing and starting nothing", async () => {
      const uses = commented("    environment:\n      TOKEN: ${TOKEN}\n");

      const result = await own().install(run(null, { compose: uses, env: "" }), report);

      expect(result.succeeded).toBe(false);
      expect(result.outcome).toContain("TOKEN");
      expect(result.outcome).not.toContain("TAG");
      expect(ups).toBe(0);
      expect(existsSync(join(folder, COMPOSE_FILE))).toBe(false);
    });
  });

  it("still refuses an existing folder when it is no retry", async () => {
    leftBehind();
    const result = await own().install(run(null), report);
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain(OWN_COMPOSE_TEXT.folderTaken(folder));
    expect(readFileSync(join(folder, COMPOSE_FILE), "utf8")).toBe(COMPOSE);
    expect(ups).toBe(0);
  });

  it.each([
    ["its Compose file", COMPOSE_FILE],
    ["its settings", ENV_FILE],
  ])("leaves %s alone when someone changed it since", async (_name, changed) => {
    leftBehind();
    writeFileSync(join(folder, changed), "changed by hand\n");
    const result = await own().install(run(RETRY), report);
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain(OWN_COMPOSE_TEXT.folderChanged(folder));
    expect(readFileSync(join(folder, changed), "utf8")).toBe("changed by hand\n");
    expect(ups).toBe(0);
  });

  it("leaves them alone when they change after the look, at the moment of writing", async () => {
    leftBehind();
    const compose = own();
    const racing = compose as unknown as { hostIssues: () => Promise<unknown[]> };
    racing.hostIssues = async () => {
      writeFileSync(join(folder, ENV_FILE), "changed by hand\n");
      return [];
    };
    const result = await compose.install(run(RETRY), report);
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain(OWN_COMPOSE_TEXT.folderChanged(folder));
    expect(readFileSync(join(folder, ENV_FILE), "utf8")).toBe("changed by hand\n");
    expect(ups).toBe(0);
  });

  it("keeps out of a folder holding someone's settings and nothing else, at the look and at the write", async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, ENV_FILE), "SECRET=theirs\n");
    const refused = await own().install(run(null), report);
    expect(refused.outcome).toContain(OWN_COMPOSE_TEXT.folderTaken(folder));

    const compose = own();
    (compose as unknown as { hostIssues: () => Promise<unknown[]> }).hostIssues = async () => [];
    expect((await compose.install(run(null), report)).succeeded).toBe(false);

    expect(readFileSync(join(folder, ENV_FILE), "utf8")).toBe("SECRET=theirs\n");
    expect(existsSync(join(folder, COMPOSE_FILE))).toBe(false);
    expect(ups).toBe(0);
  });

  it("installs into a folder already there when it is empty", async () => {
    mkdirSync(folder, { recursive: true });
    expect((await own().install(run(null), report)).succeeded).toBe(true);
    expect(readFileSync(join(folder, ENV_FILE), "utf8")).toBe(ENV);
  });

  it("writes nothing through a folder that is a link, on a first try or a second", async () => {
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, folder);
    expect((await own().install(run(null), report)).succeeded).toBe(false);
    expect(readdirSync(elsewhere)).toEqual([]);

    // Where it points holds just what a failed install would have left.
    writeFileSync(join(elsewhere, COMPOSE_FILE), COMPOSE);
    writeFileSync(join(elsewhere, ENV_FILE), ENV);
    const retried = await own().install(run(RETRY), report);
    expect(retried.succeeded).toBe(false);
    expect(retried.outcome).toContain(OWN_COMPOSE_TEXT.folderChanged(folder));
    expect(readFileSync(join(elsewhere, COMPOSE_FILE), "utf8")).toBe(COMPOSE);
    expect(ups).toBe(0);
  });

  it("does not take someone's files for what a failed install left, though neither of its files is there", async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "notes.txt"), "kept\n");
    const result = await own().install(run(RETRY), report);
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain(OWN_COMPOSE_TEXT.folderChanged(folder));
    expect(existsSync(join(folder, COMPOSE_FILE))).toBe(false);
    expect(readFileSync(join(folder, "notes.txt"), "utf8")).toBe("kept\n");
    expect(ups).toBe(0);
  });

  it("still will not write over a file that appears after the look, when it is no retry", async () => {
    const compose = own();
    (compose as unknown as { hostIssues: () => Promise<unknown[]> }).hostIssues = async () => {
      leftBehind();
      return [];
    };
    const result = await compose.install(run(null), report);
    expect(result.succeeded).toBe(false);
    expect(readFileSync(join(folder, COMPOSE_FILE), "utf8")).toBe(COMPOSE);
    expect(ups).toBe(0);
  });

  it.each([
    ["kept hands-off", () => protectedContainers.add("wiki-1"), OWN_COMPOSE_TEXT.memberProtected("wiki-1")],
    ["under maintenance", () => held.add("wiki-1"), OWN_COMPOSE_TEXT.memberHeld("wiki-1")],
  ])("will not replace a member %s", async (_name, arrange, said) => {
    leftBehind();
    containers = [member("wiki-1", "wiki", folder)];
    arrange();
    const result = await own().install(run(RETRY), report);
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain(said);
    expect(readFileSync(join(folder, COMPOSE_FILE), "utf8")).toBe(COMPOSE);
    expect(ups).toBe(0);
  });

  it("will not replace Autoheal itself", async () => {
    leftBehind();
    containers = [member("autoheal", "wiki", folder)];
    const result = await own().install(run(RETRY), report);
    expect(result.outcome).toContain(OWN_COMPOSE_TEXT.memberIsSelf("autoheal"));
    expect(ups).toBe(0);
  });

  it("does not take a same-named app in another folder for its own", async () => {
    leftBehind();
    containers = [member("wiki-1", "wiki", "/somewhere/else/wiki")];
    const result = await own().install(run(RETRY), report);
    expect(result.succeeded).toBe(false);
    expect(result.outcome).toContain(OWN_COMPOSE_TEXT.nameTaken("wiki"));
    expect(ups).toBe(0);
  });

  it("says the same when only checking, changing nothing", async () => {
    const files = {
      filesystem: async () => [],
      system: async () => null,
    };
    leftBehind();
    writeFileSync(join(folder, ENV_FILE), "changed by hand\n");
    protectedContainers.add("wiki-1");
    containers = [member("wiki-1", "wiki", folder)];
    const compose = own();
    (compose as unknown as { dependencies: { files: unknown } }).dependencies.files = files;
    const check = await compose.check(run(RETRY));
    const messages = check.issues.map(({ message }) => message);
    expect(messages).toContain(OWN_COMPOSE_TEXT.folderChanged(folder));
    expect(messages).toContain(OWN_COMPOSE_TEXT.memberProtected("wiki-1"));
    expect(readFileSync(join(folder, ENV_FILE), "utf8")).toBe("changed by hand\n");
  });
});
