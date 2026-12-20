import { describe, expect, it } from "vitest";
import { COMPOSE_EDIT_PROBLEMS } from "../shared/constants.js";
import type { ContainerSettings } from "../shared/protocol.js";
import {
  changesNothingElse,
  composeAgrees,
  editedCompose,
  editedImageTag,
  howComposeDisagrees,
  isEmptyChange,
  leavesOthersAlone,
  servicesMovedByTag,
  settingsChange,
  type SettingsChange,
} from "./compose-edit.js";

const FOLDER = "/srv/wiki";
const ENV = `${FOLDER}/.env`;
const NO_CHANGE: SettingsChange = {
  environment: { set: [], removed: [] },
  labels: { set: [], removed: [] },
  ports: { added: [], removed: [] },
  mounts: { added: [], removed: [] },
  restart: null,
};
const FILE = `# my wiki
services:
  wiki:
    image: wiki:2 # pinned on purpose
    restart: unless-stopped
    env_file: stack.env
    environment:
      # the port it listens on
      - PORT=3000
      - DB_PASS=\${DB_PASS}
      - URL=https://\${DOMAIN}/wiki
      - PASSED
    labels:
      app.kind: "wiki"
    ports:
      - "8080:80"
      - \${ADMIN_PORT}:81
      - target: 443
        published: 8443
    volumes:
      - ./data:/data
      - wiki_cache:/cache:ro
  db:
    image: postgres:16
    environment:
      PORT: 5432

volumes:
  wiki_cache:
`;

const edit = (change: Partial<SettingsChange>, text = FILE, envs: [string, string | null][] = []) =>
  editedCompose({
    text,
    service: "wiki",
    project: "wiki",
    environmentPath: ENV,
    folder: FOLDER,
    envTexts: new Map(envs),
    change: { ...NO_CHANGE, ...change },
  });
const edited = (...args: Parameters<typeof edit>) => {
  const result = edit(...args);
  if (result.problem !== null) throw new Error(result.problem);
  return result;
};

describe("editing a Compose file", () => {
  it("changes a value where it stands, and nothing else", () => {
    const { text } = edited({ environment: { set: [{ name: "PORT", value: "4000" }], removed: [] } });
    expect(text).toBe(FILE.replace("- PORT=3000", "- PORT=4000"));
  });

  it("leaves another service's value of the same name", () => {
    const { text } = edited({ environment: { set: [{ name: "PORT", value: "4000" }], removed: [] } });
    expect(text).toContain("PORT: 5432");
  });

  it("changes a variable's value in the .env, leaving the file's reference", () => {
    const result = edited({ environment: { set: [{ name: "DB_PASS", value: "new one" }], removed: [] } }, FILE, [
      [ENV, "# keep\nDB_PASS=old\nOTHER=1\n"],
    ]);
    expect(result.text).toBe(FILE);
    expect(result.envTexts.get(ENV)).toBe("# keep\nDB_PASS='new one'\nOTHER=1\n");
  });

  it("gives a value the file leaves to the shell a place in the .env", () => {
    const result = edited({ environment: { set: [{ name: "PASSED", value: "yes" }], removed: [] } }, FILE, [
      [ENV, null],
    ]);
    expect(result.envTexts.get(ENV)).toBe("PASSED=yes\n");
  });

  it("refuses a variable inside a longer value rather than write the whole thing out", () => {
    const result = edit({ environment: { set: [{ name: "URL", value: "https://x/wiki" }], removed: [] } });
    expect(result.problem).toContain("URL");
  });

  it("changes a value that comes from the service's own settings file there", () => {
    const stack = `${FOLDER}/stack.env`;
    const result = edited({ environment: { set: [{ name: "FROM_FILE", value: "2" }], removed: [] } }, FILE, [
      [stack, "FROM_FILE=1\n"],
    ]);
    expect(result.text).toBe(FILE);
    expect(result.envTexts.get(stack)).toBe("FROM_FILE=2\n");
  });

  it("adds a new setting, a password going to the .env", () => {
    const result = edited(
      {
        environment: {
          set: [
            { name: "LANGUAGE", value: "en" },
            { name: "API_TOKEN", value: "abc" },
          ],
          removed: [],
        },
      },
      FILE,
      [[ENV, "A=1\n"]],
    );
    expect(result.text).toContain(`      - LANGUAGE=en\n      - "API_TOKEN=\${API_TOKEN}"\n`);
    expect(result.text).not.toContain("abc");
    expect(result.envTexts.get(ENV)).toBe("A=1\nAPI_TOKEN=abc\n");
  });

  it("writes a dollar so that Compose reads a dollar", () => {
    const { text } = edited({ environment: { set: [{ name: "PORT", value: "a$b" }], removed: [] } });
    expect(text).toContain('- "PORT=a$$b"');
  });

  it("removes a value, keeping the comment above the next", () => {
    const file = "services:\n  wiki:\n    environment:\n      - A=1\n      # about B\n      - B=2\n";
    const { text } = edited({ environment: { set: [], removed: ["A"] } }, file);
    expect(text).toBe("services:\n  wiki:\n    environment:\n      # about B\n      - B=2\n");
  });

  it("takes the key away with its last item", () => {
    const file = "services:\n  wiki:\n    image: a\n    environment:\n      - A=1\n    restart: always\n";
    const { text } = edited({ environment: { set: [], removed: ["A"] } }, file);
    expect(text).toBe("services:\n  wiki:\n    image: a\n    restart: always\n");
  });

  it("gives a service the key it does not have yet", () => {
    const file = "services:\n  wiki:\n    image: a\n\nnetworks: {}\n";
    const { text } = edited({ environment: { set: [{ name: "A", value: "1" }], removed: [] } }, file);
    expect(text).toBe("services:\n  wiki:\n    image: a\n    environment:\n      - A=1\n\nnetworks: {}\n");
  });

  it("keeps a map a map", () => {
    const { text } = edited({ labels: { set: [{ name: "app.kind", value: "docs" }], removed: [] } });
    expect(text).toContain('app.kind: "docs"');
  });

  it("changes a published port in place, one given by a variable too", () => {
    const { text } = edited({
      ports: {
        removed: [
          { target: 80, protocol: "tcp", published: 8080, address: "" },
          { target: 81, protocol: "tcp", published: 9000, address: "" },
        ],
        added: [
          { target: 80, protocol: "tcp", published: 8081, address: "127.0.0.1" },
          { target: 81, protocol: "tcp", published: 9001, address: "" },
        ],
      },
    });
    expect(text).toContain('      - "127.0.0.1:8081:80/tcp"\n      - "9001:81/tcp"\n      - target: 443');
  });

  it("refuses a port written in the long form", () => {
    const result = edit({
      ports: { removed: [{ target: 443, protocol: "tcp", published: 8443, address: "" }], added: [] },
    });
    expect(result.problem).toContain("8443");
  });

  it("keeps a mount's source as the file wrote it when only read-only changes", () => {
    const bind = (readOnly: boolean) => ({
      kind: "bind" as const,
      source: "/srv/wiki/data",
      target: "/data",
      readOnly,
    });
    const { text } = edited({ mounts: { removed: [bind(false)], added: [bind(true)] } });
    expect(text).toContain('- "./data:/data:ro"');
  });

  it("calls a project's volume by its short name, and declares one from outside", () => {
    const volume = (source: string, target: string) => ({ kind: "volume" as const, source, target, readOnly: false });
    const { text } = edited({
      mounts: { removed: [], added: [volume("wiki_cache", "/more"), volume("shared", "/shared")] },
    });
    expect(text).toContain('- "wiki_cache:/more"');
    expect(text).toContain('- "shared:/shared"');
    expect(text).toContain('volumes:\n  wiki_cache:\n  "shared":\n    external: true\n');
  });

  it("quotes a restart policy YAML would read as false", () => {
    const { text } = edited({ restart: { policy: "no", retries: 0 } });
    expect(text).toContain('    restart: "no"\n');
    expect(text).not.toContain("unless-stopped");
  });

  it("refuses what it cannot read rather than guess", () => {
    const inline = "services:\n  wiki:\n    environment: {A: 1}\n";
    expect(edit({ environment: { set: [{ name: "A", value: "2" }], removed: [] } }, inline).problem).toContain(
      "environment",
    );
    expect(edit({ restart: { policy: "always", retries: 0 } }, "services: {wiki: {image: a}}\n").problem).toContain(
      "wiki",
    );
  });

  it("finds a settings file's line by the whole name, never reading the name as a pattern", () => {
    const named = "services:\n  wiki:\n    image: wiki:2\n    env_file: stack.env\n";
    const stack = `${FOLDER}/stack.env`;

    const dotted = edited({ environment: { set: [{ name: "a.b", value: "new" }], removed: [] } }, named, [
      [stack, "aXb=keep\n"],
    ]);
    expect(dotted.envTexts.has(stack)).toBe(false);
    expect(dotted.text).toContain("      - a.b=new\n");

    const bracket = () =>
      edit({ environment: { set: [{ name: "X[", value: "1" }], removed: [] } }, named, [[stack, "Y=1\n"]]);
    expect(bracket).not.toThrow();
  });

  describe("a service that takes its keys from a shared block", () => {
    // Compose merges `<<:` shallowly: a key the service writes itself replaces the shared block's key whole.
    const SHARED = `x-common: &common
  environment:
    TZ: Etc/UTC
    PUID: "1000"
  labels:
    proxy.enable: "true"
  ports:
    - "8080:80"
  volumes:
    - wiki_data:/var/lib/wiki
services:
  wiki:
    <<: *common
    image: wiki:2
volumes:
  wiki_data:
`;
    const mount = { kind: "bind", source: "/srv/wiki/extra", target: "/extra", readOnly: true } as const;
    const port = { target: 443, protocol: "tcp", published: 8443, address: "" } as const;

    it.each([
      ["a variable", "environment", { environment: { set: [{ name: "NEW", value: "1" }], removed: [] } }],
      ["a label", "labels", { labels: { set: [{ name: "wiki.note", value: "x" }], removed: [] } }],
      ["a port", "ports", { ports: { added: [port], removed: [] } }],
      ["a mount", "volumes", { mounts: { added: [mount], removed: [] } }],
    ])("refuses to add %s, which would drop everything the block gives it", (_what, key, change) => {
      expect(edit(change as Partial<SettingsChange>, SHARED).problem).toBe(COMPOSE_EDIT_PROBLEMS.sharedBlock(key));
    });

    it("refuses to change the value of a variable the block gives it", () => {
      const change = { environment: { set: [{ name: "TZ", value: "Etc/GMT" }], removed: [] } };
      expect(edit(change, SHARED).problem).toBe(COMPOSE_EDIT_PROBLEMS.sharedBlock("environment"));
    });

    it("still edits a key the service writes itself beside the block, and its restart policy", () => {
      const own = SHARED.replace("    image: wiki:2\n", "    image: wiki:2\n    environment:\n      - OWN=1\n");
      const { text } = edited({ environment: { set: [{ name: "NEW", value: "1" }], removed: [] } }, own);
      expect(text).toContain("      - OWN=1\n      - NEW=1\n");
      expect(edited({ restart: { policy: "always", retries: 0 } }, SHARED).text).toContain('    restart: "always"\n');
    });
  });
});

describe("a value that is not the edited service's alone", () => {
  const set = (name: string, value: string) => ({ environment: { set: [{ name, value }], removed: [] } });
  const taken = (name: string) => ({ environment: { set: [], removed: [name] } });
  const SHARED_ENV = "TZ=Europe/Lisbon\n";
  const sharing = (wiki: string, db: string) =>
    `services:\n  wiki:\n    image: wiki:2\n${wiki}  db:\n    image: postgres:16\n${db}`;
  const OWN_VARIABLE = "    environment:\n      - TZ=${TZ}\n";
  const STACK_ENV = `${FOLDER}/stack.env`;
  const NAMES_STACK_ENV = "    env_file: stack.env\n";

  it.each([
    ["another service reads the same variable", sharing(OWN_VARIABLE, OWN_VARIABLE)],
    ["another service builds a longer value of it", sharing(OWN_VARIABLE, "    command: serve --zone $TZ\n")],
    ["another service leaves it to the shell", sharing(OWN_VARIABLE, "    environment:\n      - TZ\n")],
    ["another service leaves it to the shell, in a map", sharing(OWN_VARIABLE, "    environment:\n      TZ:\n")],
    ["another service is handed the whole .env", sharing(OWN_VARIABLE, "    env_file: .env\n")],
    [
      "the service itself reads it in a second place",
      sharing(`${OWN_VARIABLE}    labels:\n      zone: "\${TZ:-Etc/UTC}"\n`, ""),
    ],
    ["a part of the file outside its services reads it", `${sharing(OWN_VARIABLE, "")}x-zone: \${TZ}\n`],
  ])("is left as it was when %s, and says whose it is", (_what, file) => {
    const result = edit(set("TZ", "Asia/Tokyo"), file, [[ENV, SHARED_ENV]]);
    expect(result).toEqual({ problem: COMPOSE_EDIT_PROBLEMS.readElsewhere("TZ") });
  });

  it.each([
    ["a variable of a longer name", "    environment:\n      - ZONE=${TZ_NAME}\n      - OTHER=$TZ2\n"],
    ["a doubled dollar, which is a dollar", "    environment:\n      - NOTE=$$TZ and $${TZ}\n"],
    ["a line that is a comment", "    # environment:\n    #   - TZ=${TZ}\n"],
    ["the same name with a value of its own", "    environment:\n      - TZ=Etc/UTC\n"],
  ])("is changed in the .env when all another service has is %s", (_what, db) => {
    const result = edited(set("TZ", "Asia/Tokyo"), sharing(OWN_VARIABLE, db), [[ENV, SHARED_ENV]]);
    expect(result.envTexts.get(ENV)).toBe("TZ=Asia/Tokyo\n");
  });

  it("is left as it was when the service leaves it to the shell and another reads it", () => {
    const file = sharing("    environment:\n      - TZ\n", OWN_VARIABLE);
    expect(edit(set("TZ", "Asia/Tokyo"), file, [[ENV, SHARED_ENV]]).problem).toBe(
      COMPOSE_EDIT_PROBLEMS.readElsewhere("TZ"),
    );
  });

  it("is left in a settings file another service names too, whether changed or taken away", () => {
    const file = sharing(NAMES_STACK_ENV, NAMES_STACK_ENV);
    const envs: [string, string][] = [[STACK_ENV, "FROM_FILE=1\n"]];

    expect(edit(set("FROM_FILE", "2"), file, envs).problem).toBe(COMPOSE_EDIT_PROBLEMS.readElsewhere("FROM_FILE"));
    expect(edit(taken("FROM_FILE"), file, envs).problem).toBe(COMPOSE_EDIT_PROBLEMS.readElsewhere("FROM_FILE"));
  });

  it("is changed and taken away in a settings file only the service names", () => {
    const file = sharing(NAMES_STACK_ENV, "    env_file: other.env\n");
    const envs: [string, string][] = [[STACK_ENV, "FROM_FILE=1\nKEPT=1\n"]];

    expect(edited(set("FROM_FILE", "2"), file, envs).envTexts.get(STACK_ENV)).toBe("FROM_FILE=2\nKEPT=1\n");
    expect(edited(taken("FROM_FILE"), file, envs).envTexts.get(STACK_ENV)).toBe("KEPT=1\n");
  });

  describe("a new password whose name another service already reads", () => {
    const file = sharing("", "    environment:\n      - API_TOKEN=${API_TOKEN}\n");

    it("is refused when it would give the other a new value", () => {
      const result = edit(set("API_TOKEN", "mine"), file, [[ENV, "API_TOKEN=theirs\n"]]);
      expect(result).toEqual({ problem: COMPOSE_EDIT_PROBLEMS.readElsewhere("API_TOKEN") });
    });

    it("is written as the variable when the .env already holds that very value", () => {
      const result = edited(set("API_TOKEN", "theirs"), file, [[ENV, "API_TOKEN='theirs'\n"]]);
      expect(result.text).toContain('      - "API_TOKEN=${API_TOKEN}"\n');
      expect(result.envTexts.get(ENV)).toBe("API_TOKEN=theirs\n");
    });
  });
});

describe("what changed", () => {
  const settings: ContainerSettings = {
    environment: [{ name: "A", value: "1" }],
    labels: [{ name: "com.docker.compose.service", value: "wiki" }],
    ports: [],
    mounts: [],
    restart: { policy: "always", retries: 0 },
  };

  it("is nothing when nothing changed, or only Compose's own labels", () => {
    const labels = [{ name: "com.docker.compose.service", value: "other" }];
    expect(isEmptyChange(settingsChange(settings, settings))).toBe(true);
    expect(isEmptyChange(settingsChange(settings, { ...settings, labels }))).toBe(true);
  });

  it("names what was set and what went", () => {
    const change = settingsChange(settings, { ...settings, environment: [{ name: "B", value: "2" }] });
    expect(change.environment).toEqual({ set: [{ name: "B", value: "2" }], removed: ["A"] });
  });
});

describe("whether Compose agrees", () => {
  const change: SettingsChange = {
    ...NO_CHANGE,
    environment: { set: [{ name: "A", value: "a$b" }], removed: ["GONE"] },
    ports: {
      added: [{ target: 80, protocol: "tcp", published: 8081, address: "" }],
      removed: [{ target: 80, protocol: "tcp", published: 8080, address: "" }],
    },
    restart: { policy: "on-failure", retries: 3 },
  };
  const right = {
    environment: { A: "a$$b" },
    ports: [{ target: 80, published: "8081", protocol: "tcp" }],
    restart: "on-failure:3",
  };

  it("does when the service reads as asked", () => {
    expect(composeAgrees(right, change)).toBe(true);
  });

  it("does not when anything reads otherwise, or the service is not there", () => {
    expect(composeAgrees({ ...right, environment: { A: "other" } }, change)).toBe(false);
    expect(composeAgrees({ ...right, environment: { A: "a$$b", GONE: "1" } }, change)).toBe(false);
    expect(composeAgrees({ ...right, ports: [] }, change)).toBe(false);
    expect(composeAgrees({ ...right, restart: "always" }, change)).toBe(false);
    expect(composeAgrees(undefined, change)).toBe(false);
  });
});

describe("whether the edit changed anything else", () => {
  const mount = { kind: "bind", source: "/srv/wiki/extra", target: "/extra", readOnly: true } as const;
  const change: SettingsChange = {
    environment: { set: [{ name: "A", value: "2" }], removed: ["GONE"] },
    labels: { set: [{ name: "wiki.note", value: "x" }], removed: [] },
    ports: {
      added: [{ target: 80, protocol: "tcp", published: 8081, address: "" }],
      removed: [{ target: 80, protocol: "tcp", published: 8080, address: "" }],
    },
    mounts: { added: [mount], removed: [] },
    restart: null,
  };
  const before = {
    image: "wiki:2",
    environment: { A: "1", GONE: "x", TZ: "Etc/UTC" },
    labels: { "proxy.enable": "true" },
    ports: [
      { mode: "ingress", target: 80, published: "8080", protocol: "tcp" },
      { mode: "ingress", target: 9000, published: "9000", protocol: "tcp" },
    ],
    volumes: [{ type: "volume", source: "wiki_data", target: "/var/lib/wiki", volume: {} }],
    restart: "unless-stopped",
  };
  const after = {
    ...before,
    environment: { A: "2", TZ: "Etc/UTC" },
    labels: { "proxy.enable": "true", "wiki.note": "x" },
    ports: [{ mode: "ingress", target: 80, published: "8081", protocol: "tcp" }, before.ports[1]],
    volumes: [...before.volumes, { type: "bind", source: "/srv/wiki/extra", target: "/extra", read_only: true }],
  };

  it("has not when only what was asked reads differently", () => {
    expect(changesNothingElse(before, after, change)).toBe(true);
    const restart = { policy: "always", retries: 0 } as const;
    expect(changesNothingElse(before, { ...after, restart: "always" }, { ...change, restart })).toBe(true);
  });

  it.each([
    ["a variable nobody asked about is gone", { environment: { A: "2" } }],
    ["a variable nobody asked for appears", { environment: { A: "2", TZ: "Etc/UTC", EXTRA: "1" } }],
    ["a label is gone", { labels: { "wiki.note": "x" } }],
    ["a port nobody asked about is gone", { ports: [after.ports[0]] }],
    ["the data volume is no longer mounted", { volumes: [after.volumes[1]] }],
    ["the restart policy moved", { restart: "always" }],
    ["the rest of the service moved", { image: "wiki:3" }],
  ])("has when %s", (_what, moved) => {
    expect(changesNothingElse(before, { ...after, ...moved }, change)).toBe(false);
  });

  it("has when Compose could not read either side", () => {
    expect(changesNothingElse(undefined, after, change)).toBe(false);
    expect(changesNothingElse(before, undefined, change)).toBe(false);
  });

  describe("for the other services of the app", () => {
    const db = { image: "postgres:16", environment: { TZ: "Etc/UTC" } };
    const dbMoved = { db: { ...db, environment: { TZ: "Asia/Tokyo" } } };

    it("has not when Compose reads each of them as it did", () => {
      expect(leavesOthersAlone({ wiki: before, db }, { wiki: after, db: { ...db } }, "wiki")).toBe(true);
      expect(howComposeDisagrees({ wiki: before, db }, { wiki: after, db }, "wiki", change)).toBeNull();
    });

    it.each([
      ["one reads a value differently", dbMoved],
      ["one is gone", {}],
      ["one is new", { db, cache: { image: "redis:7", restart: "always" } }],
    ])("has when %s, though the edited one reads as asked", (_what, others) => {
      expect(leavesOthersAlone({ wiki: before, db }, { wiki: after, ...others }, "wiki")).toBe(false);
      expect(howComposeDisagrees({ wiki: before, db }, { wiki: after, ...others }, "wiki", change)).toBe(
        COMPOSE_EDIT_PROBLEMS.changedOthers,
      );
    });

    it("says first what is wrong with the edited service itself", () => {
      const moreMoved = { wiki: { ...after, image: "wiki:3" }, ...dbMoved };
      expect(howComposeDisagrees({ wiki: before, db }, dbMoved, "wiki", change)).toBe(COMPOSE_EDIT_PROBLEMS.disagrees);
      expect(howComposeDisagrees({ wiki: before, db }, moreMoved, "wiki", change)).toBe(
        COMPOSE_EDIT_PROBLEMS.changedMore,
      );
    });
  });
});

describe("a newer version's tag, changed where the file writes it", () => {
  const retag = (text: string, env: string | null = null, tag = "2.1") =>
    editedImageTag({ text, service: "app", environmentPath: ENV, envTexts: new Map([[ENV, env]]), tag });

  it("changes a tag written in the image line, and only it, keeping its quotes and its comment", () => {
    const edit = retag('services:\n  app:\n    image: "ghcr.io/example/app:2.0" # pinned\n    restart: always\n');
    expect(edit).toEqual({
      problem: null,
      text: 'services:\n  app:\n    image: "ghcr.io/example/app:2.1" # pinned\n    restart: always\n',
      envTexts: new Map(),
      place: { variable: null },
    });
  });

  it("changes the variable that holds the tag, or the whole image, in the .env, leaving the file as it is", () => {
    const tagged = retag(
      "services:\n  app:\n    image: ghcr.io/example/app:${APP_VERSION:-release}\n",
      "APP_VERSION=2.0\nTZ=UTC\n",
    );
    expect(tagged).toMatchObject({ place: { variable: "APP_VERSION", path: ENV } });
    expect(tagged.problem === null && tagged.envTexts.get(ENV)).toBe("APP_VERSION=2.1\nTZ=UTC\n");
    const whole = retag("services:\n  app:\n    image: ${APP_IMAGE}\n", "APP_IMAGE=registry.lan:5000/app:2.0\n");
    expect(whole.problem === null && whole.envTexts.get(ENV)).toBe("APP_IMAGE=registry.lan:5000/app:2.1\n");
  });

  it("leaves alone what it cannot change safely, and says why", () => {
    expect(retag("services:\n  app:\n    build: .\n").problem).toContain("has no image line");
    expect(retag("services:\n  app:\n    image: example/app@sha256:abc\n").problem).toContain("pinned by its digest");
    expect(retag("services:\n  app:\n    image: example/app:${MAJOR}.${MINOR}\n").problem).toContain("left alone");
    expect(retag("services:\n  app:\n    image: ${APP_IMAGE}\n", "").problem).toContain("APP_IMAGE has no value");
    expect(retag("services:\n  other:\n    image: example/other:1\n").problem).toContain("does not define app");
  });
});

describe("what a tag change moves, as Compose reads the files before and after", () => {
  const before = {
    server: { image: "ghcr.io/immich-app/immich-server:v3.3.6", environment: { IMMICH_VERSION: "v3.3.6", TZ: "UTC" } },
    learning: { image: "ghcr.io/immich-app/immich-machine-learning:v3.3.6" },
    database: { image: "postgres:16" },
  };
  const moved = (after: Record<string, object>) => servicesMovedByTag(before, after, "v3.4.0", "IMMICH_VERSION");

  it("names every service the shared tag moves, and none it leaves", () => {
    expect(
      moved({
        server: {
          image: "ghcr.io/immich-app/immich-server:v3.4.0",
          environment: { IMMICH_VERSION: "v3.4.0", TZ: "UTC" },
        },
        learning: { image: "ghcr.io/immich-app/immich-machine-learning:v3.4.0" },
        database: { image: "postgres:16" },
      }),
    ).toEqual(["server", "learning"]);
  });

  it("is null when anything but the tag changed: another setting, another image, another tag, another service", () => {
    const server = {
      image: "ghcr.io/immich-app/immich-server:v3.4.0",
      environment: { IMMICH_VERSION: "v3.4.0", TZ: "UTC" },
    };
    expect(
      moved({ ...before, server: { ...server, environment: { IMMICH_VERSION: "v3.4.0", TZ: "CET" } } }),
    ).toBeNull();
    expect(moved({ ...before, server: { ...server, image: "ghcr.io/someone/else:v3.4.0" } })).toBeNull();
    expect(moved({ ...before, server: { ...server, image: "ghcr.io/immich-app/immich-server:v9" } })).toBeNull();
    expect(moved({ server, learning: before.learning })).toBeNull();
  });
});
