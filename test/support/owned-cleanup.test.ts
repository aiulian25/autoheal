import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// A drill started with a stand-in for docker, which asks no engine anything: what it removes is what it says exists.
interface Drill {
  script: string;
  // Fixed names a person's own, or another run's, may hold: a failed run must leave them be.
  others: string[];
  // Where the drill first makes something, and a step after it has made some of what it needs, where it gets there.
  first: string;
  later: string | null;
}
const DRILLS: Drill[] = [
  {
    script: "test/boot-drill-fixture/run.sh",
    others: ["container autoheal-boot-fixture", "volume autoheal-boot-fixture-store"],
    first: "run",
    later: "load",
  },
  {
    script: "test/runner-update-drill/run.sh",
    others: [
      "container autoheal-runner-drill",
      "volume autoheal-runner-drill-store",
      "image autoheal:runner-drill-old",
      "image autoheal:runner-drill-new",
    ],
    first: "build",
    later: "save",
  },
  {
    script: "test/assistant-drill/run.sh",
    others: [
      "container autoheal-assistant-drill",
      "volume autoheal-assistant-drill-store",
      "image autoheal:assistant-drill",
      "image autoheal:assistant-drill-app-one",
    ],
    first: "build",
    later: "save",
  },
  {
    script: "test/smoke/run-smoke.sh",
    others: ["network autoheal-smoke", "volume autoheal-smoke-data", "volume autoheal-smoke-join"],
    // It looks at the image before making anything, and a stand-in gets no further.
    first: "inspect",
    later: null,
  },
];
// Another run of the same drill, going on meanwhile, under a name of its own.
const ANOTHER_RUN = "container autoheal-boot-fixture-1700000000-1-1";

describe("a drill that fails part-way", () => {
  let root: string;
  let world: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "autoheal-drill-cleanup-"));
    mkdirSync(join(root, "bin"));
    mkdirSync(join(root, "home", ".cache"), { recursive: true });
    mkdirSync(join(root, "tmp"));
    copyFileSync("test/support/fake-docker.sh", join(root, "bin", "docker"));
    chmodSync(join(root, "bin", "docker"), 0o755);
    world = join(root, "world");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const ran = (
    drill: Pick<Drill, "script" | "others">,
    failing: string,
    engine: Record<string, string> = {},
    words: string[] = [],
  ) => {
    writeFileSync(world, [...drill.others, ANOTHER_RUN].map((line) => `${line}\n`).join(""));
    const { status, stderr } = spawnSync("bash", [drill.script, ...words], {
      encoding: "utf8",
      timeout: 30_000,
      env: {
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HOME: join(root, "home"),
        TMPDIR: join(root, "tmp"),
        FAKE_DOCKER_WORLD: world,
        FAKE_DOCKER_CALLS: join(root, "calls"),
        FAKE_DOCKER_FAIL: failing,
        ...engine,
      },
    });
    return { status, stderr, left: readFileSync(world, "utf8").trim().split("\n") };
  };

  it("removes what it made on the engine it was started against, not on another", () => {
    const outer = "unix:///run/fake-outer/docker.sock";
    ran(DRILLS[0]!, "load", { DOCKER_HOST: outer });
    const removals = readFileSync(join(root, "calls"), "utf8")
      .split("\n")
      .filter((call) => / rm -f /.test(call));
    expect(removals).toHaveLength(1);
    expect(removals[0]).toMatch(new RegExp(`^${outer} rm -f autoheal-boot-fixture-\\d+-\\d+-\\d+$`));
  });

  it("says what it made and could not remove", () => {
    const { stderr, left } = ran(DRILLS[0]!, "load rm");
    const engine = left.find(
      (line) => line !== ANOTHER_RUN && /^container autoheal-boot-fixture-\d+-\d+-\d+$/.test(line),
    );
    expect(engine).toBeDefined();
    expect(stderr).toContain(`LEFT BEHIND: ${engine}`);
  });

  describe("the SSH sandbox, whose engine variables are pointed into the sandbox part-way", () => {
    const SANDBOX = { script: "test/ssh-sandbox/run.sh", others: ["container someone-elses-app"] };
    const OUTER = "unix:///run/fake-outer/docker.sock";
    const INNER = "tcp://127.0.0.1:23760";
    const ITS_OWN = [
      "container autoheal-ssh-sandbox",
      "volume autoheal-ssh-sandbox_store",
      "network autoheal-ssh-sandbox_default",
    ];
    const ranSandbox = (failing: string) => {
      // The machine's resolver is not asked: the stand-in knows of none.
      writeFileSync(join(root, "bin", "resolvectl"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
      return ran(SANDBOX, failing, { DOCKER_HOST: OUTER, SANDBOX_START_SECONDS: "1" }, ["autoheal:made-up"]);
    };
    const calls = () => readFileSync(join(root, "calls"), "utf8").trim().split("\n");
    const others = [...SANDBOX.others, ANOTHER_RUN].toSorted();

    it("takes itself down on the engine it was started on, once its variables name the engine inside it", () => {
      const { status, stderr, left } = ranSandbox("load");

      expect(status).not.toBe(0);
      expect(calls().some((call) => call.startsWith(`${INNER} load `))).toBe(true);
      expect(calls().filter((call) => / down /.test(call))).toEqual([
        expect.stringMatching(new RegExp(`^${OUTER} compose .* down -v --remove-orphans$`)),
      ]);
      // Each of its own is then looked for there by name, and nothing else is asked about or removed.
      expect(calls().filter((call) => / inspect /.test(call))).toEqual(
        ITS_OWN.map((own) => `${OUTER} ${own.replace(" ", " inspect ")}`),
      );
      expect(left.toSorted()).toEqual(others);
      expect(stderr).not.toContain("LEFT BEHIND");
    });

    it("says what is left there when its removal is refused, beside why it failed in the first place", () => {
      const { status, stderr, left } = ranSandbox("exec compose-down");

      expect(status).not.toBe(0);
      expect(stderr).toContain("SANDBOX FAILED: the sandbox engine started");
      expect(stderr).toContain("LEFT BEHIND: docker compose down did not finish");
      for (const own of ITS_OWN) expect(stderr).toContain(`LEFT BEHIND: ${own}`);
      expect(left.toSorted()).toEqual([...others, ...ITS_OWN].toSorted());
      expect(calls().every((call) => call.startsWith(`${OUTER} `))).toBe(true);
    });

    it("leaves nothing and reports nothing when its engine never starts", () => {
      const { status, stderr, left } = ranSandbox("exec");

      expect(status).not.toBe(0);
      expect(stderr).toContain("SANDBOX FAILED: the sandbox engine started");
      expect(stderr).not.toContain("LEFT BEHIND");
      expect(left.toSorted()).toEqual(others);
    });
  });

  // FIX-221: the sandbox's own exit, run by itself: what a run ends with once its removal could not be seen to finish.
  describe("the SSH sandbox's exit, when its removal cannot be seen to finish", () => {
    const script = readFileSync("test/ssh-sandbox/run.sh", "utf8");
    const exitPart = script.slice(script.indexOf("TEARDOWN_UNVERIFIED="), script.indexOf("trap cleanup EXIT"));
    // The exit as the script has it, over stand-ins: every command on the outer engine fails or succeeds as told.
    const endedWith = (body: number, outerAnswers: number) => {
      const work = mkdtempSync(join(tmpdir(), "autoheal-sandbox-exit-"));
      const lines = [
        `work=${JSON.stringify(work)}`,
        "compose=(docker compose)",
        'own=("container autoheal-ssh-sandbox")',
        // Compose's "down" answers as told; a look for what was made finds nothing.
        `outer() { [[ "$*" == *" inspect "* ]] && return 1; return ${outerAnswers}; }`,
        exitPart,
        "trap cleanup EXIT",
        `exit ${body}`,
      ];
      return spawnSync("bash", ["-c", lines.join("\n")], { encoding: "utf8" });
    };

    it("fails a run that went well when its removal did not finish, saying what may be left", () => {
      const ended = endedWith(0, 1);

      expect(ended.status).not.toBe(0);
      expect(ended.stderr).toContain("LEFT BEHIND: docker compose down did not finish");
    });

    it("keeps the code a run already failed with", () => {
      expect(endedWith(17, 1).status).toBe(17);
    });

    it("ends as the run did when everything is seen to be gone", () => {
      expect([endedWith(0, 0).status, endedWith(17, 0).status]).toEqual([0, 17]);
      expect(endedWith(0, 0).stderr).not.toContain("LEFT BEHIND");
    });
  });

  describe.each(DRILLS)("$script", (drill) => {
    it("removes none of what it did not make, failing where it first makes something", () => {
      const { status, left } = ran(drill, drill.first);
      expect(status).not.toBe(0);
      expect(left.toSorted()).toEqual([...drill.others, ANOTHER_RUN].toSorted());
    });

    it.skipIf(drill.later === null)("removes all it made, and only that, failing after it made some", () => {
      const { status, stderr, left } = ran(drill, drill.later!);
      expect(status).not.toBe(0);
      expect(left.toSorted()).toEqual([...drill.others, ANOTHER_RUN].toSorted());
      expect(stderr).not.toContain("LEFT BEHIND");
      expect(readdirSync(join(root, "home", ".cache"))).toEqual([]);
      expect(readdirSync(join(root, "tmp"))).toEqual([]);
    });
  });
});
