import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHASSIS_TYPE_PATH,
  MILLISECONDS_PER_SECOND,
  NVIDIA_CONTAINER_HOOK,
  NVIDIA_GPUS_PATH,
  RUNNER_COMPOSE,
  RUNNER_GPU_OVERRIDE,
  RUNNER_GPU_OVERRIDE_FILE,
  RUNNER_INSTALL_DIRECTORY,
  RUNNER_NAS_TEXT,
  SELF_UPDATE,
  SHUTDOWN_DEADLINE_MILLISECONDS,
} from "./constants.js";
import { COMPOSE_FILE } from "./install.js";
import {
  NAS_UPDATE_COMMAND,
  imageCanBePulled,
  imageCopyCommand,
  installCommand,
  nasApplyCommand,
  nasInstallCommand,
  nasRejoinCommand,
} from "./runner-install.js";

const EXECUTABLE = 0o755;
const DESKTOP = "3";
const NOTEBOOK = "10";
const STARTED = "compose up -d";
// The toolkit's hook by a name no machine has, so this machine's own toolkit stays out of it.
const HOOK = "autoheal-test-container-hook";

interface Machine {
  // Its SMBIOS chassis type; absent where the machine names none.
  chassis?: string;
  // An NVIDIA card with its driver loaded.
  card?: boolean;
  // The NVIDIA Container Toolkit's hook, which Docker hands GPUs through.
  toolkit?: boolean;
  dockerRefusesGpu?: boolean;
  // An override its owner wrote already.
  override?: string;
  // A file where the runner's folder would go, beside a Compose file and a .env of the caller's own.
  folderTaken?: boolean;
  // The runner's folder there, and not to be written in.
  readOnlyFolder?: boolean;
}
const THEIRS = "the caller's own, of another app\n";
const CALLERS_FILES = [COMPOSE_FILE, ".env"];
const READ_AND_ENTER = 0o555;
const OWNER_ONLY = 0o700;

const made: string[] = [];

/**
 * The paste, run by `shell` on a made-up machine: its card, chassis and toolkit where the paste looks for them, and
 * a docker that only notes how it was called.
 */
function install(shell: string, machine: Machine) {
  const root = mkdtempSync(join(tmpdir(), "autoheal-install-"));
  made.push(root);
  const bin = join(root, "bin");
  const gpus = join(root, "gpus");
  const chassis = join(root, "chassis_type");
  const calls = join(root, "docker-calls");
  const folder = join(root, RUNNER_INSTALL_DIRECTORY);
  mkdirSync(bin);
  const executable = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), EXECUTABLE);
  };
  const refuse = machine.dockerRefusesGpu ? `[ -e ${RUNNER_GPU_OVERRIDE_FILE} ] && exit 1` : "";
  executable("docker", `echo "$*" >> ${calls}\n${refuse}\nexit 0`);
  if (machine.toolkit) {
    executable(HOOK, "exit 0");
  }
  if (machine.card) {
    mkdirSync(join(gpus, "0000:01:00.0"), { recursive: true });
  }
  if (machine.chassis !== undefined) {
    writeFileSync(chassis, `${machine.chassis}\n`);
  }
  if (machine.folderTaken) {
    writeFileSync(folder, "not a folder");
    for (const name of CALLERS_FILES) writeFileSync(join(root, name), THEIRS);
  }
  if (machine.readOnlyFolder) {
    mkdirSync(folder);
    chmodSync(folder, READ_AND_ENTER);
  }
  if (machine.override !== undefined) {
    mkdirSync(folder);
    writeFileSync(join(folder, RUNNER_GPU_OVERRIDE_FILE), machine.override);
  }
  const command = installCommand("autoheal:2", "ahj_test")
    .replaceAll(NVIDIA_CONTAINER_HOOK, HOOK)
    .replaceAll(NVIDIA_GPUS_PATH, gpus)
    .replaceAll(CHASSIS_TYPE_PATH, chassis);
  const result = spawnSync(shell, ["-c", command], {
    cwd: root,
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: root },
    encoding: "utf8",
  });
  const override = join(folder, RUNNER_GPU_OVERRIDE_FILE);
  if (machine.readOnlyFolder) chmodSync(folder, OWNER_ONLY);
  return {
    status: result.status,
    override: existsSync(override) ? readFileSync(override, "utf8") : null,
    calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
    ...(machine.folderTaken ? { callers: CALLERS_FILES.map((name) => readFileSync(join(root, name), "utf8")) } : {}),
    ...(machine.readOnlyFolder ? { written: readdirSync(folder) } : {}),
  };
}

afterEach(() => {
  for (const root of made.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe.each(["bash", "sh"])("the install command, pasted into %s", (shell) => {
  it("writes nothing where it was pasted, and starts nothing, when the runner's folder cannot be entered", () => {
    const outcome = install(shell, { chassis: DESKTOP, card: true, toolkit: true, folderTaken: true });

    expect(outcome.status).not.toBe(0);
    expect(outcome.callers).toEqual(CALLERS_FILES.map(() => THEIRS));
    expect(outcome.calls).toEqual([]);
  });

  it("starts nothing when it cannot write the runner's files", () => {
    // Root writes anywhere: a folder's own permissions say nothing to it.
    if (process.getuid?.() === 0) return;
    const outcome = install(shell, { chassis: DESKTOP, readOnlyFolder: true });

    expect(outcome.status).not.toBe(0);
    expect(outcome.written).toEqual([]);
    expect(outcome.calls).toEqual([]);
  });

  it("gives the runner the GPU on a desktop with an NVIDIA card and the toolkit, or one naming no chassis", () => {
    expect(install(shell, { chassis: DESKTOP, card: true, toolkit: true })).toEqual({
      status: 0,
      override: RUNNER_GPU_OVERRIDE,
      calls: [STARTED],
    });
    expect(install(shell, { card: true, toolkit: true }).override).toBe(RUNNER_GPU_OVERRIDE);
  });

  it("leaves a laptop's GPU asleep, and a host without the card or the toolkit as it was", () => {
    for (const machine of [
      { chassis: NOTEBOOK, card: true, toolkit: true },
      { chassis: DESKTOP, toolkit: true },
      { chassis: DESKTOP, card: true },
    ]) {
      expect(install(shell, machine)).toEqual({ status: 0, override: null, calls: [STARTED] });
    }
  });

  it("starts the runner without the GPU when Docker refuses it", () => {
    expect(install(shell, { chassis: DESKTOP, card: true, toolkit: true, dockerRefusesGpu: true })).toEqual({
      status: 0,
      override: null,
      calls: [STARTED, STARTED],
    });
  });

  it("never writes over an override its owner made, nor takes it away", () => {
    const own = "services: {}\n";
    expect(install(shell, { chassis: DESKTOP, card: true, toolkit: true, override: own })).toEqual({
      status: 0,
      override: own,
      calls: [STARTED],
    });
    const refused = install(shell, {
      chassis: DESKTOP,
      card: true,
      toolkit: true,
      override: own,
      dockerRefusesGpu: true,
    });
    expect(refused).toMatchObject({ override: own, calls: [STARTED] });
    expect(refused.status).not.toBe(0);
  });
});

describe("the host's own files, as a runner is given them", () => {
  const HOST_MOUNT = /^\s*- \/:\/host\/root:(\S+)$/m;

  it.each([
    ["the main host's docker-compose.yml", () => readFileSync("docker-compose.yml", "utf8")],
    ["docker-compose.runner.yml", () => readFileSync("docker-compose.runner.yml", "utf8")],
    ["a generated runner's", () => RUNNER_COMPOSE("autoheal:test")],
  ])("are read-only and follow a disk the host mounts later, in %s", (_name, compose) => {
    expect(HOST_MOUNT.exec(compose())?.[1]).toBe("ro,rslave");
  });

  it("are not given to a containers-only runner at all", () => {
    expect(HOST_MOUNT.test(RUNNER_COMPOSE("autoheal:test", false))).toBe(false);
  });
});

describe("how long Docker lets Autoheal finish before killing it", () => {
  const graceIn = (compose: string) => {
    const [, seconds] = /^\s*stop_grace_period: (\d+)s$/m.exec(compose) ?? [];
    return Number(seconds) * MILLISECONDS_PER_SECOND;
  };

  it.each([
    ["the main host's docker-compose.yml", () => readFileSync("docker-compose.yml", "utf8")],
    ["docker-compose.runner.yml", () => readFileSync("docker-compose.runner.yml", "utf8")],
    ["a generated runner's", () => RUNNER_COMPOSE("autoheal:test")],
    ["a generated containers-only runner's", () => RUNNER_COMPOSE("autoheal:test", false)],
  ])("is longer than its own deadline to finish, in %s", (_name, compose) => {
    expect(graceIn(compose())).toBeGreaterThan(SHUTDOWN_DEADLINE_MILLISECONDS);
  });

  it("is longer than that deadline when it replaces itself too", () => {
    expect(SELF_UPDATE.stopTimeoutSeconds * MILLISECONDS_PER_SECOND).toBeGreaterThan(SHUTDOWN_DEADLINE_MILLISECONDS);
  });
});

describe("the install command for a NAS", () => {
  const LOCAL_IMAGE = "autoheal:dev-latest";
  const OLD_COMPOSE = "services:\n  autoheal:\n    image: ghcr.io/owner/autoheal:1\n";
  const OLD_ENV = "AUTOHEAL_JOIN=ahj_before\nDOCKER_GID=101\n";
  // Docker's own words where a kernel cannot limit a container's CPU.
  const CPU_LIMIT_REFUSED =
    "Error response from daemon: NanoCPUs can not be set, as your kernel does not support CPU CFS scheduler or the cgroup is not mounted";
  const nas = (
    image: string,
    machine: {
      compose?: "plugin" | "old" | "none";
      imageThere?: boolean;
      imageFile?: boolean;
      refusesCpu?: boolean;
      // The start fails for another reason, said in these words.
      startFails?: string;
      // A runner's files already there, from an install before.
      existing?: boolean;
      // Which of the two files cannot be written.
      cannotWrite?: "compose" | "env";
    },
  ) => {
    const root = mkdtempSync(join(tmpdir(), "autoheal-nas-"));
    made.push(root);
    const bin = join(root, "bin");
    const folder = join(root, "volume1", "docker", "autoheal");
    const calls = join(root, "calls");
    mkdirSync(bin);
    const executable = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), EXECUTABLE);
    };
    if (machine.imageFile) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "autoheal-image.tar.gz"), "image");
    }
    // Reads its input, as a program may: anything run without care would swallow the rest of the script.
    const reading = "cat > /dev/null";
    const refusal = machine.startFails !== undefined ? `echo "${machine.startFails}" >&2; exit 1` : ":";
    const up = machine.refusesCpu
      ? `if grep -q "cpus:" docker-compose.yml; then echo "${CPU_LIMIT_REFUSED}" >&2; exit 1; fi`
      : refusal;
    if (machine.existing || machine.cannotWrite !== undefined) mkdirSync(folder, { recursive: true });
    if (machine.existing) {
      writeFileSync(join(folder, "docker-compose.yml"), OLD_COMPOSE);
      writeFileSync(join(folder, ".env"), OLD_ENV);
    }
    // A folder where the new file would be written: the write fails, as on a full or read-only disk.
    if (machine.cannotWrite === "compose") mkdirSync(join(folder, "docker-compose.yml.autoheal-new"));
    if (machine.cannotWrite === "env") mkdirSync(join(folder, ".env.autoheal-new"));
    const hasPlugin = (machine.compose ?? "plugin") === "plugin";
    executable(
      "docker",
      [
        reading,
        `echo "$*" >> ${calls}`,
        `case "$*" in`,
        `"compose version") ${hasPlugin ? "exit 0" : "exit 1"};;`,
        `"compose up -d") ${up};;`,
        `image\\ inspect*) ${machine.imageThere === false ? "exit 1" : "exit 0"};;`,
        "esac",
      ].join("\n"),
    );
    if (machine.compose === "old") {
      executable(
        "docker-compose",
        [reading, `echo "old $*" >> ${calls}`, `[ "$*" != "up -d" ] || { ${up}; }`].join("\n"),
      );
    }
    executable("sudo", `echo sudo >> ${calls}\nexec "$@"`);
    const result = spawnSync("sh", ["-c", nasInstallCommand(image, "ahj_test", folder)], {
      cwd: root,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root },
      encoding: "utf8",
    });
    const file = (name: string) => (existsSync(join(folder, name)) ? readFileSync(join(folder, name), "utf8") : null);
    const said = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
    return { status: result.status, stderr: result.stderr, said, file, folder, root };
  };
  const ups = (said: string[]) => said.filter((line) => line.endsWith("up -d"));

  it("runs under sudo in the folder asked for, not where it was pasted, writing all it needs", () => {
    const { status, said, file, root } = nas("ghcr.io/owner/autoheal:2", {});
    expect(status).toBe(0);
    expect(said[0]).toBe("sudo");
    expect(ups(said)).toEqual(["compose up -d"]);
    expect(file("docker-compose.yml")).toContain("image: ghcr.io/owner/autoheal:2");
    expect(file(".env")).toMatch(/^AUTOHEAL_JOIN=ahj_test\nDOCKER_GID=\d+\n$/);
    expect(existsSync(join(root, "autoheal"))).toBe(false);
  });

  it("keeps its .env to its owner", () => {
    const { folder } = nas("ghcr.io/owner/autoheal:2", {});
    expect(statSync(join(folder, ".env")).mode & 0o777).toBe(0o600);
  });

  it("looks for no GPU, and reads none of the machine's files", () => {
    const command = nasInstallCommand("a/b:1", "ahj_test", "/volume1/docker/autoheal");
    expect(command).not.toContain(NVIDIA_CONTAINER_HOOK);
    expect(command).not.toContain("/host/root");
  });

  it("uses the older docker-compose where that is what it has", () => {
    const { status, said } = nas("ghcr.io/owner/autoheal:2", { compose: "old" });
    expect(status).toBe(0);
    expect(ups(said)).toEqual(["old up -d"]);
  });

  it("says so, and writes nothing, where it has no compose at all", () => {
    const { status, stderr, file } = nas("ghcr.io/owner/autoheal:2", { compose: "none" });
    expect(status).toBe(1);
    expect(stderr).toContain(RUNNER_NAS_TEXT.noCompose);
    expect(file(".env")).toBeNull();
  });

  it.each([
    ["the plugin", "plugin", "compose up -d"],
    ["the older docker-compose", "old", "old up -d"],
  ] as const)(
    "starts without the CPU limit where the kernel refuses it, keeping the other limits, with %s",
    (_has, compose, up) => {
      const { status, stderr, said, file } = nas("ghcr.io/owner/autoheal:2", { refusesCpu: true, compose });
      expect(status).toBe(0);
      expect(ups(said)).toEqual([up, up]);
      expect(stderr).toContain(CPU_LIMIT_REFUSED);
      expect(file("docker-compose.yml")).not.toContain("cpus:");
      expect(file("docker-compose.yml")).toContain("mem_limit:");
    },
  );

  // FIX-093: nothing starts from files that were not both written, and one start is tried unless the CPU limit is why.
  it.each([
    ["the plugin", "plugin"],
    ["the older docker-compose", "old"],
  ] as const)("tells any other failure to start as it is, with %s: one try, the CPU limit kept", (_has, compose) => {
    const why = "Error response from daemon: pull access denied for owner/autoheal";
    const { status, stderr, said, file } = nas("ghcr.io/owner/autoheal:2", { startFails: why, compose });
    expect(status).not.toBe(0);
    expect(stderr).toContain(why);
    expect(ups(said)).toHaveLength(1);
    expect(file("docker-compose.yml")).toContain("cpus:");
  });

  it.each([
    ["its Compose file", "compose"],
    ["its .env", "env"],
  ] as const)(
    "starts nothing when %s cannot be written, and leaves the files of an install before as they were",
    (_what, cannotWrite) => {
      const { status, stderr, said, file, folder } = nas("ghcr.io/owner/autoheal:2", { existing: true, cannotWrite });
      expect(status).toBe(1);
      expect(stderr).toContain(RUNNER_NAS_TEXT.notWritten(folder));
      expect(ups(said)).toEqual([]);
      expect(file("docker-compose.yml")).toBe(OLD_COMPOSE);
      expect(file(".env")).toBe(OLD_ENV);
      // Nothing half-written is left beside them, but for what stood in the way.
      const left = readdirSync(folder).filter((name) => name.includes(".autoheal-"));
      expect(left).toEqual([cannotWrite === "compose" ? "docker-compose.yml.autoheal-new" : ".env.autoheal-new"]);
    },
  );

  it.each([
    ["its Compose file", "compose"],
    ["its .env", "env"],
  ] as const)(
    "starts nothing and leaves neither file when %s cannot be written on a first install",
    (_what, cannotWrite) => {
      const { status, said, file } = nas("ghcr.io/owner/autoheal:2", { cannotWrite });
      expect(status).toBe(1);
      expect(ups(said)).toEqual([]);
      expect(file("docker-compose.yml")).toBeNull();
      expect(file(".env")).toBeNull();
    },
  );

  it("takes the place of the files of an install before, both of them, and leaves nothing else behind", () => {
    const { status, said, file, folder } = nas("ghcr.io/owner/autoheal:2", { existing: true });
    expect(status).toBe(0);
    expect(ups(said)).toEqual(["compose up -d"]);
    expect(file("docker-compose.yml")).toContain("image: ghcr.io/owner/autoheal:2");
    expect(file(".env")).toMatch(/^AUTOHEAL_JOIN=ahj_test\nDOCKER_GID=\d+\n$/);
    expect(statSync(join(folder, ".env")).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder).sort()).toEqual([".env", "docker-compose.yml"]);
  });

  it("loads a home-built image from the file copied there", () => {
    const { status, said } = nas(LOCAL_IMAGE, { imageThere: false, imageFile: true });
    expect(status).toBe(0);
    expect(said).toContain("load -i autoheal-image.tar.gz");
    expect(ups(said)).toEqual(["compose up -d"]);
  });

  it("does not load it again once it is there", () => {
    const { said } = nas(LOCAL_IMAGE, { imageThere: true, imageFile: true });
    expect(said.some((line) => line.startsWith("load"))).toBe(false);
  });

  it("says where to put it when it is not there yet, leaving no join code behind", () => {
    const { status, stderr, said, file, folder } = nas(LOCAL_IMAGE, { imageThere: false });
    expect(status).toBe(1);
    expect(stderr).toContain(RUNNER_NAS_TEXT.noImage(folder));
    expect(ups(said)).toEqual([]);
    expect(file(".env")).toBeNull();
  });

  it("tells a home-built image from one that can be downloaded", () => {
    expect(imageCanBePulled(LOCAL_IMAGE)).toBe(false);
    expect(imageCanBePulled("ghcr.io/owner/autoheal:2")).toBe(true);
    expect(imageCopyCommand(LOCAL_IMAGE)).toBe(
      "docker save autoheal:dev-latest | gzip -1 > ~/autoheal-image.tar.gz && ls -lh ~/autoheal-image.tar.gz",
    );
  });
});

// FIX-230: a runner already on a NAS is joined again, updated by hand and started again with whichever Compose it has.
describe("the commands for a runner already on a NAS", () => {
  const OLD_ENV = "AUTOHEAL_JOIN=ahj_old\nDOCKER_GID=101\n";
  const NEW_ENV = "AUTOHEAL_JOIN=ahj_new\nDOCKER_GID=101\n";
  interface Machine {
    plugin?: boolean;
    standalone?: boolean;
    // The Compose it has refuses to start the runner.
    upFails?: boolean;
    // Pasted somewhere other than the runner's folder.
    elsewhere?: boolean;
  }
  const onNas = (command: (folder: string) => string, machine: Machine, pastedIn: "folder" | "root" = "folder") => {
    const root = mkdtempSync(join(tmpdir(), "autoheal-nas-"));
    made.push(root);
    const bin = join(root, "bin");
    const folder = join(root, "volume1", "docker", "autoheal");
    const calls = join(root, "calls");
    mkdirSync(bin);
    mkdirSync(folder, { recursive: true });
    if (!machine.elsewhere) {
      writeFileSync(join(folder, COMPOSE_FILE), "services: {}\n");
      writeFileSync(join(folder, ".env"), OLD_ENV);
    }
    const executable = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), EXECUTABLE);
    };
    const reading = "cat > /dev/null";
    const up = machine.upFails ? "echo refused >&2; exit 1" : ":";
    executable(
      "docker",
      [
        reading,
        `echo "plugin $* in $(pwd)" >> ${calls}`,
        `case "$*" in`,
        `"compose version") ${machine.plugin ? "exit 0" : "exit 1"};;`,
        `"compose up -d") ${up};;`,
        "esac",
      ].join("\n"),
    );
    if (machine.standalone) {
      executable(
        "docker-compose",
        [reading, `echo "standalone $* in $(pwd)" >> ${calls}`, `[ "$*" != "up -d" ] || { ${up}; }`].join("\n"),
      );
    }
    executable("sudo", `echo sudo >> ${calls}\nexec "$@"`);
    const result = spawnSync("sh", ["-c", command(folder)], {
      cwd: pastedIn === "folder" ? folder : root,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root },
      encoding: "utf8",
    });
    const said = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [];
    // What was asked of Compose, and through which of the two, the question of which one it has left out.
    const asked = said.filter((line) => line !== "sudo" && !line.startsWith("plugin compose version"));
    const env = existsSync(join(folder, ".env")) ? readFileSync(join(folder, ".env"), "utf8") : null;
    return { status: result.status, stderr: result.stderr, said, asked, env, folder };
  };
  const rejoin = () => nasRejoinCommand("ahj_new");
  const update = () => NAS_UPDATE_COMMAND;

  it.each([
    ["only the plugin", { plugin: true }, "plugin compose"],
    ["only the older docker-compose", { standalone: true }, "standalone"],
    ["both, where the plugin is the one used", { plugin: true, standalone: true }, "plugin compose"],
  ])(
    "joins again with %s: the new code in its .env, the rest kept, and the runner started",
    (_has, machine, through) => {
      const { status, said, asked, env, folder } = onNas(rejoin, machine);
      expect(status).toBe(0);
      expect(said[0]).toBe("sudo");
      expect(env).toBe(NEW_ENV);
      expect(asked).toEqual([`${through} up -d in ${folder}`]);
    },
  );

  it.each([
    ["only the plugin", { plugin: true }, "plugin compose"],
    ["only the older docker-compose", { standalone: true }, "standalone"],
    ["both, where the plugin is the one used", { plugin: true, standalone: true }, "plugin compose"],
  ])("updates by hand with %s: the image its file names, then the runner started", (_has, machine, through) => {
    const { status, asked, env, folder } = onNas(update, machine);
    expect(status).toBe(0);
    expect(asked).toEqual([`${through} pull in ${folder}`, `${through} up -d in ${folder}`]);
    expect(env).toBe(OLD_ENV);
  });

  it.each([
    ["only the plugin", { plugin: true }, "plugin compose"],
    ["only the older docker-compose", { standalone: true }, "standalone"],
    ["both, where the plugin is the one used", { plugin: true, standalone: true }, "plugin compose"],
  ])(
    "starts it again after a changed setting with %s, in its folder wherever it is pasted",
    (_has, machine, through) => {
      const { status, said, asked, folder } = onNas(nasApplyCommand, machine, "root");
      expect(status).toBe(0);
      expect(said[0]).toBe("sudo");
      expect(asked).toEqual([`${through} up -d in ${folder}`]);
    },
  );

  it.each([
    ["joining again", rejoin],
    ["updating by hand", update],
    ["starting it again", nasApplyCommand],
  ])("%s on a machine with neither says so, and leaves its settings as they were", (_what, command) => {
    const { status, stderr, asked, env } = onNas(command, {});
    expect(status).toBe(1);
    expect(stderr).toContain(RUNNER_NAS_TEXT.noCompose);
    expect(asked).toEqual([]);
    expect(env).toBe(OLD_ENV);
  });

  it.each([
    ["joining again", rejoin, 1],
    ["updating by hand", update, 2],
    ["starting it again", nasApplyCommand, 1],
  ])("%s tells the failure of the Compose it chose, and never tries the other one", (_what, command, steps) => {
    const { status, stderr, asked } = onNas(command, { plugin: true, standalone: true, upFails: true });
    expect(status).not.toBe(0);
    expect(stderr).toContain("refused");
    expect(asked).toHaveLength(steps);
    expect(asked.every((line) => line.startsWith("plugin compose"))).toBe(true);
  });

  it.each([
    ["joining again", rejoin],
    ["updating by hand", update],
  ])("%s outside the runner's folder says so, and asks nothing of Compose", (_what, command) => {
    const { status, stderr, asked, env } = onNas(command, { plugin: true, elsewhere: true });
    expect(status).toBe(1);
    expect(stderr).toContain(RUNNER_NAS_TEXT.notItsFolder);
    expect(asked).toEqual([]);
    expect(env).toBeNull();
  });
});
