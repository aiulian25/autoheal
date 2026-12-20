import { describe, expect, it } from "vitest";
import { editedCompose, type SettingsChange } from "../../src/runner/compose-edit.js";
import { dockerRunToCompose, type ConvertedRun } from "../../src/shared/docker-run.js";

// Adversarial audit, 2026-12-12. Each test states the behaviour a correct build has; one that fails is a finding.

const converted = (command: string): ConvertedRun => {
  const result = dockerRunToCompose(command);
  if ("problem" in result) throw new Error(`Refused: ${result.problem}`);
  return result;
};

describe("adversarial audit: a pasted docker run as a Compose file", () => {
  // AUD-RUN-01: Compose fills in every $NAME it reads, in labels and commands as much as in variables.
  it("keeps a dollar in a label and in the command as a dollar, as it does in a variable", () => {
    const { compose } = converted(
      "docker run -d --name web -l 'traefik.http.middlewares.auth.basicauth.users=admin:$apr1$abc$def' nginx sh -c 'echo $HOME'",
    );

    expect(compose).toContain("admin:$$apr1$$abc$$def");
    expect(compose).toContain("echo $$HOME");
  });

  // AUD-RUN-02
  it("reads && and | inside quotes as part of the quoted text", () => {
    const joined = converted('docker run --name job alpine sh -c "echo one && echo two"');
    const piped = converted('docker run -d --health-cmd "wget -qO- http://localhost | grep ok" nginx');

    expect(joined.compose).toContain("echo one && echo two");
    expect(piped.compose).toContain("image: nginx");
  });

  // AUD-RUN-02
  it("takes a variable whose quoted value holds a semicolon", () => {
    expect(dockerRunToCompose("docker run -d -e 'GREETING=hello ; world' nginx")).not.toHaveProperty("problem");
  });

  // AUD-RUN-03
  it("writes a name made of digits as text, and a name with a line break as one value", () => {
    const numbered = converted("docker run -d --name 2048 -p 8080:80 alexwhen/docker-2048");
    const broken = converted('docker run -d --name "web\n    privileged: true" nginx');

    expect(numbered.compose).toContain('container_name: "2048"');
    expect(broken.compose.split("\n")).not.toContain("    privileged: true");
  });

  // AUD-RUN-04
  it("does not take the image for the value of a flag that has none", () => {
    const { compose } = converted("docker run --oom-kill-disable redis redis-server --appendonly yes");

    expect(compose).toContain("image: redis\n");
  });

  // AUD-RUN-05
  it("does not declare a folder written with $PWD or $(pwd) as a named volume", () => {
    const { compose } = converted('docker run -d -v $(pwd)/config:/config -v "$PWD/data":/data nginx');

    expect(compose).not.toContain("\nvolumes:\n  $");
  });
});

describe("adversarial audit: Edit settings on one service of a Compose app", () => {
  const FOLDER = "/srv/app";
  const ENVIRONMENT_PATH = `${FOLDER}/.env`;
  const COMPOSE_TEXT = [
    "services:",
    "  app:",
    "    image: example/app",
    "    environment:",
    "      - TZ=${TZ}",
    "  worker:",
    "    image: example/worker",
    "    environment:",
    "      - TZ=${TZ}",
    "",
  ].join("\n");
  const ENVIRONMENT_TEXT = "TZ=Europe/Lisbon\n";
  const nothing = { set: [], removed: [] };
  const change: SettingsChange = {
    environment: { set: [{ name: "TZ", value: "Asia/Tokyo" }], removed: [] },
    labels: nothing,
    ports: { added: [], removed: [] },
    mounts: { added: [], removed: [] },
    restart: null,
  };

  // AUD-EDIT-01: the edit is for `app`; `worker` reads the same ${TZ} and is neither asked about nor recreated.
  it("leaves alone the value another service reads from the same variable", () => {
    const edit = editedCompose({
      text: COMPOSE_TEXT,
      service: "app",
      project: "app",
      environmentPath: ENVIRONMENT_PATH,
      folder: FOLDER,
      envTexts: new Map([[ENVIRONMENT_PATH, ENVIRONMENT_TEXT]]),
      change,
    });

    const refused = edit.problem !== null;
    const sharedValueKept =
      edit.problem === null && (edit.envTexts.get(ENVIRONMENT_PATH) ?? ENVIRONMENT_TEXT) === ENVIRONMENT_TEXT;
    expect(refused || sharedValueKept).toBe(true);
  });
});
