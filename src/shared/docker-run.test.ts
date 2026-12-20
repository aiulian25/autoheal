import { describe, expect, it } from "vitest";
import { DOCKER_RUN_TEXT } from "./constants.js";
import { DOCKER_RUN_COMMAND, dockerRunToCompose, shellWords, type ConvertedRun } from "./docker-run.js";

const converted = (command: string) => {
  const result = dockerRunToCompose(command);
  if ("problem" in result) throw new Error(result.problem);
  return result as ConvertedRun;
};
const textOf = (command: string) => shellWords(command).map(({ text }) => text);
const askedOf = (command: string) => shellWords(command).flatMap(({ asksShell }) => asksShell);
const BACKTICK = "`";

describe("reading a docker run command", () => {
  it("splits words as a shell does", () => {
    expect(textOf(`docker run -e "A=b c" -e 'D=e f' \\\n  img`)).toEqual([
      "docker",
      "run",
      "-e",
      "A=b c",
      "-e",
      "D=e f",
      "img",
    ]);
  });

  it("keeps a backslash between double quotes where the shell keeps it", () => {
    expect(textOf(String.raw`-e "WIN_PATH=C:\data\new"`)).toEqual(["-e", String.raw`WIN_PATH=C:\data\new`]);
    expect(textOf(String.raw`"say \"hi\" \\o/ \$HOME \`id\`"`)).toEqual([String.raw`say "hi" \o/ $HOME ` + "`id`"]);
  });

  it("joins a line to the next at a backslash, which is text between single quotes", () => {
    expect(textOf("docker run \\\n  -d \\\r\n  alpine \\")).toEqual(["docker", "run", "-d", "alpine"]);
    // A shell would read -d--name there, which nobody means.
    expect(textOf("docker run -d\\\n--name web\\\nalpine")).toEqual(["docker", "run", "-d", "--name", "web", "alpine"]);
    expect(textOf(`sed 's/,/\\\n/g' "one\\\ntwo" "a\\\\\nb"`)).toEqual(["sed", "s/,/\\\n/g", "onetwo", "a\\\nb"]);
  });

  it("ends the command where a shell does, spaced or not, and not between quotes or after a backslash", () => {
    expect(textOf("docker run alpine && echo done")).toEqual(["docker", "run", "alpine"]);
    expect(textOf("docker run alpine;echo done")).toEqual(["docker", "run", "alpine"]);
    expect(textOf("docker run alpine | tee log")).toEqual(["docker", "run", "alpine"]);
    expect(textOf("docker run -d nginx &")).toEqual(["docker", "run", "-d", "nginx"]);
    expect(textOf(`sh -c "a && b | c ; d" 'e;f' g\\;h`)).toEqual(["sh", "-c", "a && b | c ; d", "e;f", "g;h"]);
  });

  it("says what the shell would work out first, and not what quotes or a backslash make plain text", () => {
    expect(askedOf(`-e A=$HOME -e "B=\${DATA}/x" --user $(id -u):$(id -g) -e C=${BACKTICK}date${BACKTICK}`)).toEqual([
      "$HOME",
      "${DATA}",
      "$(id -u)",
      "$(id -g)",
      `${BACKTICK}date${BACKTICK}`,
    ]);
    expect(textOf("--user $(id -u):$(id -g) img")).toEqual(["--user", "$(id -u):$(id -g)", "img"]);
    expect(askedOf(String.raw`'$HOME' '$(id -u)' \$HOME "\$HOME" "a$" $ 5$/kg`)).toEqual([]);
    expect(askedOf(String.raw`-e A=$'a\'\n b' -e B=$"b" "$'x'" '$"y"'`)).toEqual([String.raw`$'a\'\n b'`, '$"b"']);
  });

  it("says where output goes and input comes from, which a shell sees to, and not a placeholder", () => {
    expect(askedOf("nginx > /dev/null 2>&1 >>log a>b <in.txt cat <<EOF --env-file <(echo C=c)")).toEqual([
      "> /dev/null",
      ">&1",
      ">>log",
      ">b",
      "<in.txt",
      "<<EOF",
      "<(echo C=c)",
    ]);
    expect(askedOf(String.raw`-p <port>:80 -e KEY=<your-key> "a > b" '<(c)' \>d <image>`)).toEqual([]);
    expect(textOf("-p <port>:80 -e KEY=<your-key> <image>")).toEqual([
      "-p",
      "<port>:80",
      "-e",
      "KEY=<your-key>",
      "<image>",
    ]);
  });

  it("says where a home folder is meant, which a ~ is at the start of a word alone", () => {
    expect(askedOf("ls ~ ~/a ~ops/b ~:/c ~; echo")).toEqual(["~", "~", "~ops", "~", "~"]);
    expect(askedOf(String.raw`ls a~b c~ ~1.2 /d/~/e "~/f" '~' \~/g ~"/h" --at=~/i`)).toEqual([]);
  });

  it("leaves out a remark, which begins a word and ends with its line", () => {
    expect(textOf("docker run # quietly; `as` a > service\n -d nginx")).toEqual(["docker", "run", "-d", "nginx"]);
    expect(textOf(`a#b http://x/#top '#c' "d"#e \\#f`)).toEqual(["a#b", "http://x/#top", "#c", "d#e", "#f"]);
  });

  it("leaves out a remark between backticks, as LinuxServer.io marks what is optional", () => {
    const optional = `${BACKTICK}#optional${BACKTICK}`;

    expect(shellWords(`-e A=b ${optional} \\\n  -p 80:80 ${optional} img`)).toEqual(shellWords("-e A=b -p 80:80 img"));
    expect(askedOf(`"${optional}" ${BACKTICK}echo #x${BACKTICK}`)).toEqual([optional, `${BACKTICK}echo #x${BACKTICK}`]);
  });

  it("knows one when it sees one", () => {
    expect(DOCKER_RUN_COMMAND.test("sudo docker run nginx")).toBe(true);
    expect(DOCKER_RUN_COMMAND.test("docker container run nginx")).toBe(true);
    expect(DOCKER_RUN_COMMAND.test("docker ps")).toBe(false);
  });

  it("turns a full command into a Compose file, with passwords and IDs in the .env", () => {
    const { compose, env, leftOut, suggestedName } = converted(
      `docker run -d --name Wiki --restart unless-stopped -p 3000:3000 -e TZ=UTC -e PUID=1000 -e DB_PASS='s3 cret' -v /srv/wiki:/data -v cache:/cache --network npm ghcr.io/x/wiki:2 --flag`,
    );
    expect(suggestedName).toBe("wiki");
    expect(leftOut).toEqual([]);
    expect(compose).toContain("  wiki:\n    image: ghcr.io/x/wiki:2\n    container_name: Wiki\n");
    expect(compose).toContain('    restart: "unless-stopped"\n');
    expect(compose).toContain('      - "3000:3000"\n');
    expect(compose).toContain("      - TZ=UTC\n      - PUID=${PUID}\n      - DB_PASS=${DB_PASS}\n");
    expect(compose).not.toContain("s3 cret");
    expect(env).toBe("PUID=1000\nDB_PASS='s3 cret'\n");
    expect(compose).toContain("      - /srv/wiki:/data\n      - cache:/cache\n");
    expect(compose).toContain("volumes:\n  cache:\n    name: cache\n");
    expect(compose).toContain("networks:\n  npm:\n    external: true\n");
    expect(compose).toContain('command: ["--flag"]');
  });

  it("gives host networking its own line, and takes short flags together", () => {
    const { compose } = converted("docker run -dit --net=host --privileged alpine");
    expect(compose).toContain("network_mode: host");
    expect(compose).toContain("privileged: true");
    expect(compose).toContain("tty: true");
    expect(compose).toContain("stdin_open: true");
    expect(compose).not.toContain("networks:");
  });

  it("keeps a password holding a quote and a dollar as typed, where Compose reads the .env", () => {
    // bash passes DB_PASS=p$ss'word. Between double quotes in a .env, Compose would read $ss as a variable.
    const { env } = converted(String.raw`docker run -e DB_PASS='p$ss'\''word' alpine`);
    expect(env).toBe(String.raw`DB_PASS="p\$ss'word"` + "\n");
  });

  it("says when there is no image", () => {
    expect(dockerRunToCompose("docker run -d")).toEqual({ problem: DOCKER_RUN_TEXT.noImage });
    expect(dockerRunToCompose("docker run -e")).toEqual({ problem: DOCKER_RUN_TEXT.noImage });
  });

  describe("a dollar that is text", () => {
    it("is written so that Compose reads a dollar, wherever it stands", () => {
      const { compose } = converted(
        `docker run --name 'a$b' --hostname 'h$1' -p '$P:80' -e PRICE='a$b' -l 'users=admin:$apr1$abc$def' --add-host 'x$y:10.0.0.1' -v '/srv/c$/x:/x' --network 'n$t' 'registry/im$ge' sh -c 'echo $HOME && echo $(date)'`,
      );

      expect(compose).toContain("    image: registry/im$$ge\n");
      expect(compose).toContain("    container_name: a$$b\n");
      expect(compose).toContain("    hostname: h$$1\n");
      expect(compose).toContain('      - "$$P:80"\n');
      expect(compose).toContain("      - PRICE=a$$b\n");
      expect(compose).toContain("      - users=admin:$$apr1$$abc$$def\n");
      expect(compose).toContain("      - x$$y:10.0.0.1\n");
      expect(compose).toContain("      - /srv/c$$/x:/x\n");
      expect(compose).toContain("      - n$$t\n");
      expect(compose).toContain('    command: ["sh","-c","echo $$HOME && echo $$(date)"]\n');
      // A key is not filled in, so the network keeps its one dollar there.
      expect(compose).toContain("networks:\n  n$t:\n    external: true\n");
    });

    it("stays one dollar in the .env, which is not the Compose file", () => {
      const { compose, env } = converted("docker run -e API_TOKEN='t$1' alpine");

      expect(env).toBe("API_TOKEN='t$1'\n");
      expect(compose).toContain("      - API_TOKEN=${API_TOKEN}\n");
    });

    it("keeps a variable whose name Compose could not read back beside its value, not in the .env", () => {
      const { compose, env } = converted("docker run -e my-secret=hunter2 -e spring.token -e DB_PASS alpine");

      // ${my-secret} would be the variable `my`, or `secret` when there is none.
      expect(compose).toContain("      - my-secret=hunter2\n      - spring.token\n      - DB_PASS=${DB_PASS}\n");
      expect(env).toBe("DB_PASS=\n");
    });
  });

  describe("what only the shell it is typed in can work out", () => {
    it.each([
      ["docker run --user $(id -u):$(id -g) alpine", "$(id -u)"],
      ["docker run -e TZ=$TZ alpine", "$TZ"],
      ['docker run -l "users=admin:$apr1$abc$def" traefik', "$apr1"],
      ["docker run nginx:$TAG", "$TAG"],
      ['docker run alpine sh -c "echo $HOME"', "$HOME"],
      [`docker run -e HOST=${BACKTICK}hostname${BACKTICK} alpine`, `${BACKTICK}hostname${BACKTICK}`],
      ["docker run -w $(pwd) alpine", "$(pwd)"],
      ["docker run -v /srv/$USER/data:/data alpine", "$USER"],
      ["docker run -v $HOME/data:/data alpine", "$HOME"],
      ["docker run -v ~/data:/data alpine", "~"],
      ["docker run --env-file ~/app.env alpine", "~"],
      ["docker run -v $PWDX/data:/data alpine", "$PWDX"],
      ["docker run -v $(pwd)/$NAME:/data alpine", "$NAME"],
      ["docker run -e MOTD=$'one\\ntwo' alpine", "$'one\\ntwo'"],
      ["docker run -d nginx > /dev/null 2>&1", "> /dev/null"],
      ["docker run -d \\\n> --name web \\\n> nginx", "> --name"],
    ])("is refused, with what it is: %s", (command, asked) => {
      expect(dockerRunToCompose(command)).toEqual({ problem: DOCKER_RUN_TEXT.asksShell(asked) });
    });

    it("is not asked for a flag this leaves out anyway", () => {
      expect(converted('docker run --health-cmd "test $(date +%s) -gt 0" nginx').leftOut).toEqual(["--health-cmd"]);
    });
  });

  describe("the end of the command", () => {
    it("is where a shell ends it", () => {
      expect(converted("docker run alpine && echo done").compose).not.toContain("echo");
      expect(converted("docker run alpine;echo done").compose).toContain("    image: alpine\n");
    });

    it("is the end of the image's line, whatever the next one asks the shell for", () => {
      const alone = converted("docker run -d --name web nginx nginx-debug").compose;

      expect(converted("docker run -d --name web nginx nginx-debug\ndocker logs $NAME").compose).toBe(alone);
      expect(
        converted("docker run -d --name web \\\n  nginx \\\n  nginx-debug # ready\n\n# then\ndocker ps\n").compose,
      ).toBe(alone);
    });

    it("is not at a line that lost its backslash: before the image, or beginning with a dash", () => {
      const { compose } = converted(
        "docker run -d\n  --name web\n  # the proxy\n  traefik:v3 --api\n  --ping on\n  echo done",
      );

      expect(compose).toContain("    image: traefik:v3\n    container_name: web\n");
      expect(compose).toContain('    command: ["--api","--ping","on"]\n');
    });

    it("is not at what stands between quotes", () => {
      const { compose, leftOut } = converted(
        `docker run -d -e 'GREETING=hello ; world' --health-cmd "wget -qO- http://localhost | grep ok" alpine sh -c "echo one && echo two"`,
      );

      expect(compose).toContain('      - "GREETING=hello ; world"\n');
      expect(compose).toContain("    image: alpine\n");
      expect(compose).toContain('    command: ["sh","-c","echo one && echo two"]\n');
      expect(leftOut).toEqual(["--health-cmd"]);
    });
  });

  describe("text YAML would read as something else", () => {
    it("is put between quotes: numbers, truth values, nothing, and a key", () => {
      const { compose, suggestedName } = converted(
        "docker run --name 2048 --user 1000:1000 --hostname yes --cpus 1.5 -m 512m -e PREFIX=http: -e ON=1 -l NULL --dns 1.1.1.1 -v 9data:/data --network 42 alexwhen/docker-2048 true",
      );

      expect(suggestedName).toBe("2048");
      expect(compose).toContain('services:\n  "2048":\n    image: alexwhen/docker-2048\n    container_name: "2048"\n');
      expect(compose).toContain('    user: "1000:1000"\n');
      expect(compose).toContain('    hostname: "yes"\n');
      expect(compose).toContain('    cpus: "1.5"\n');
      expect(compose).toContain('    mem_limit: "512m"\n');
      expect(compose).toContain('      - "PREFIX=http:"\n      - ON=1\n');
      expect(compose).toContain('    labels:\n      - "NULL"\n');
      expect(compose).toContain('      - "1.1.1.1"\n');
      expect(compose).toContain('      - "9data:/data"\n');
      expect(compose).toContain('    command: ["true"]\n');
      expect(compose).toContain('volumes:\n  "9data":\n    name: "9data"\n');
      expect(compose).toContain('networks:\n  "42":\n    external: true\n');
    });

    it("names the service between quotes when its image's name is a truth value", () => {
      expect(converted("docker run ghcr.io/x/on:1").compose).toContain('  "on":\n    image: ghcr.io/x/on:1\n');
    });

    it("keeps a line break, and the other ways YAML breaks a line, inside one value", () => {
      const { compose } = converted(
        'docker run --name "web\n    privileged: true" -l "a=b\u2028c" -e "A=b\r\n  - C=d" nginx "x\u0085y"',
      );

      expect(compose).toContain('    container_name: "web\\n    privileged: true"\n');
      expect(compose).toContain('      - "a=b\\u2028c"\n');
      expect(compose).toContain('      - "A=b\\r\\n  - C=d"\n');
      expect(compose).toContain('    command: ["x\\u0085y"]\n');
      expect(compose.split("\n")).toEqual([
        "services:",
        "  web-privileged-true:",
        "    image: nginx",
        expect.stringContaining("container_name"),
        "    environment:",
        expect.stringContaining("A=b"),
        "    labels:",
        expect.stringContaining("a=b"),
        expect.stringContaining("command"),
        "",
      ]);
    });
  });

  describe("the flags of docker run", () => {
    it("says what it did not carry over, rather than losing it quietly", () => {
      const { compose, leftOut } = converted(
        "docker run --oom-score-adj=5 -P --oom-kill-disable --memory-swap -1 -c 512 --sig-proxy=false redis redis-server --appendonly yes",
      );

      expect(leftOut).toEqual([
        "--oom-score-adj=5",
        "-P",
        "--oom-kill-disable",
        "--memory-swap",
        "-c",
        "--sig-proxy=false",
      ]);
      expect(compose).toContain("    image: redis\n");
      expect(compose).toContain('    command: ["redis-server","--appendonly","yes"]\n');
    });

    it("takes short flags as Docker does: together, with the next word, or with their value on them", () => {
      const { compose, leftOut } = converted(
        "docker run -dp 8080:80 -p8443:443 -p=9000:9000 -eA=b -e=C=d -v/srv/x:/x -uroot -w/app -m1g -itd=false alpine",
      );

      expect(leftOut).toEqual([]);
      expect(compose).toContain('      - "8080:80"\n      - "8443:443"\n      - "9000:9000"\n');
      expect(compose).toContain("      - A=b\n      - C=d\n");
      expect(compose).toContain("      - /srv/x:/x\n");
      expect(compose).toContain("    user: root\n    working_dir: /app\n");
      expect(compose).toContain('    mem_limit: "1g"\n');
      expect(compose).toContain("    stdin_open: true\n    tty: true\n");
    });

    it("leaves a switch that is turned off as it is by itself, and refuses one that is neither on nor off", () => {
      const off = converted("docker run --privileged=false --init=true --rm=false --read-only=0 alpine");

      expect(off.compose).not.toContain("privileged");
      expect(off.compose).not.toContain("read_only");
      expect(off.compose).toContain("    init: true\n");
      // Given twice, the last one counts.
      const twice = converted("docker run -it --init --init=false -t=false --tty=true --interactive=0 alpine");
      expect(twice.compose).toBe("services:\n  alpine:\n    image: alpine\n    tty: true\n");
      expect(dockerRunToCompose("docker run --privileged=maybe alpine")).toEqual({
        problem: DOCKER_RUN_TEXT.unreadSwitch("--privileged=maybe"),
      });
    });

    it.each([
      ["docker run --frobnicate redis redis-server", "--frobnicate"],
      ["docker run --frobnicate=1 redis", "--frobnicate=1"],
      ["docker run -dx redis", "-x"],
      ["docker run -Zvalue redis", "-Zvalue"],
      ["docker run ---name web redis", "---name"],
    ])("refuses a flag docker run does not have, instead of guessing what it takes: %s", (command, flag) => {
      expect(dockerRunToCompose(command)).toEqual({ problem: DOCKER_RUN_TEXT.unknownFlag(flag) });
    });

    it("reads what follows -- as the image, whatever it looks like", () => {
      expect(converted("docker run -d -- -odd-image --flag").compose).toContain(
        '    image: "-odd-image"\n    command: ["--flag"]\n',
      );
    });
  });

  describe("where a volume is", () => {
    it.each([
      ["$(pwd)/config:/config", "./config:/config"],
      [`${BACKTICK}pwd${BACKTICK}/config:/config`, "./config:/config"],
      ['"$PWD/data":/data', "./data:/data"],
      ["${PWD}/data:/data:ro", "./data:/data:ro"],
      ["$PWD:/app", '".:/app"'],
      ["'$PWD/data':/data", "./data:/data"],
    ])("is the app's own folder for the folder the command is typed in: %s", (typed, mount) => {
      const { compose } = converted(`docker run -d -v ${typed} nginx`);

      expect(compose).toContain(`    volumes:\n      - ${mount}\n`);
      expect(compose).not.toContain("\nvolumes:");
    });

    it("is a folder, a volume by its name, or one with no name, as Docker reads each", () => {
      const { compose } = converted(
        "docker run -v /srv/a:/a -v ./b:/b -v data_1.x-y:/d -v /anonymous --volume=cache:/cache:ro nginx",
      );

      expect(compose).toContain(
        "      - /srv/a:/a\n      - ./b:/b\n      - data_1.x-y:/d\n      - /anonymous\n      - cache:/cache:ro\n",
      );
      expect(compose).toContain("\nvolumes:\n  data_1.x-y:\n    name: data_1.x-y\n  cache:\n    name: cache\n");
    });

    it.each([
      ["docker run -v data/config:/config nginx", "data/config:/config"],
      ["docker run -v '$data':/data nginx", "$data:/data"],
      ["docker run -v '$PWDX/data':/data nginx", "$PWDX/data:/data"],
      ["docker run -v 'my volume:/data' nginx", "my volume:/data"],
      ["docker run -v '~/data':/data nginx", "~/data:/data"],
      ["docker run --volume=~/data:/data nginx", "~/data:/data"],
    ])("is refused when it is neither a folder nor a volume's name: %s", (command, mount) => {
      expect(dockerRunToCompose(command)).toEqual({ problem: DOCKER_RUN_TEXT.volumeUnread(mount) });
    });
  });
});
