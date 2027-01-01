import { describe, expect, it } from "vitest";
import {
  firstServiceOf,
  issuesOfComposeError,
  lineOfPath,
  lintOwnFiles,
  misplacedLine,
  projectNameOf,
  withFix,
} from "./compose-lint.js";

const FILE = `services:
  wiki:
    image: a:1
    ports:
      - "3000:3000"
    environment:
      DB_PASS: \${DB_PASSWORD}
      POSTGRES_PASSWORD: hunter2
      OPTIONAL: \${MAYBE:-x}
      ESCAPED: $$NOT_A_VARIABLE
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/data
`;

describe("what the files alone can tell", () => {
  it("finds a variable with no value, at its line, offering a place in the .env", () => {
    const [issue] = lintOwnFiles(FILE, "").filter(({ level }) => level === "error");
    expect(issue).toMatchObject({ line: 7, fix: { env: [{ name: "DB_PASSWORD", value: null }] } });
  });

  it("takes a value that is present, even blank, and one with a default", () => {
    expect(lintOwnFiles(FILE, "DB_PASSWORD=\n").filter(({ level }) => level === "error")).toEqual([]);
  });

  it("tells of a password in the file, and moves it", () => {
    const issue = lintOwnFiles(FILE, "DB_PASSWORD=x\n").find(({ line }) => line === 8)!;
    expect(issue.level).toBe("warning");
    const fixed = withFix({ compose: FILE, env: "DB_PASSWORD=x\n" }, issue.fix!, () => "made");
    expect(fixed.compose).toContain("      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}\n");
    expect(fixed.compose).not.toContain("hunter2");
    expect(fixed.env).toBe("DB_PASSWORD=x\nPOSTGRES_PASSWORD=hunter2\n");
  });

  it("tells of the Docker socket without stopping anything", () => {
    expect(lintOwnFiles(FILE, "DB_PASSWORD=x\n").find(({ line }) => line === 12)?.level).toBe("warning");
  });

  it("flags a setting nothing uses, and sees a misspelling for what it is", () => {
    const issues = lintOwnFiles(FILE, "DB_PASSWRD=x\n");
    const unused = issues.find(({ file }) => file === "env")!;
    expect(unused.fix?.label).toContain("DB_PASSWORD");
    const fixed = withFix({ compose: FILE, env: "DB_PASSWRD=x\n" }, unused.fix!, () => "made");
    expect(fixed.env).toBe("DB_PASSWORD=x\n");
    expect(lintOwnFiles(FILE, "UNRELATED=1\nDB_PASSWORD=x\n").find(({ file }) => file === "env")?.level).toBe(
      "warning",
    );
  });

  it("counts every setting as used when the service reads the .env whole", () => {
    const file = "services:\n  a:\n    image: b\n    env_file: .env\n";
    expect(lintOwnFiles(file, "ANYTHING=1\n")).toEqual([]);
  });

  it("makes up a password for a secret, and leaves anything else blank", () => {
    const fix = {
      label: "",
      lines: [],
      env: [
        { name: "API_TOKEN", value: null },
        { name: "COLOUR", value: null },
      ],
    };
    expect(withFix({ compose: "", env: "" }, fix, () => "made").env).toBe("API_TOKEN=made\nCOLOUR=\n");
  });
});

describe("a variable named where Compose substitutes nothing", () => {
  const missingIn = (file: string, env = "") =>
    lintOwnFiles(file, env)
      .filter(({ level }) => level === "error")
      .map(({ message }) => message);
  const service = (line: string) => `services:\n  app:\n${line}\n`;

  it.each([
    ["after a value", service("    image: alpine # use $TAG for custom builds")],
    ["on a line of its own", service("    # image: alpine:${TAG}\n    image: alpine")],
    [
      "after a value, in a file written with Windows line ends",
      service("    image: alpine # $TAG").replaceAll("\n", "\r\n"),
    ],
    ["after a quoted value", service('    image: "alpine" # ${TAG}')],
  ])("is no missing setting when it is in a comment %s", (_where, file) => {
    expect(missingIn(file)).toEqual([]);
  });

  it.each([
    ["in double quotes", service('    command: "echo # $TAG"')],
    ["in single quotes, a doubled quote among them", service("    command: 'it''s # $TAG'")],
    ["before a comment", service("    image: alpine:${TAG} # pinned")],
    ["after a # with no space before it", service("    command: echo a#$TAG")],
    [
      "in block text, where a # is the text's own",
      service("    command: |\n      echo hello # $TAG\n      # $TAG too"),
    ],
  ])("is still missing when it is substituted %s", (_where, file) => {
    expect(missingIn(file)).toEqual([expect.stringContaining("TAG")]);
  });

  // FIX-105: a comment is no key, whatever it ends in.
  it.each([
    ["a pipe", "services: # example: |"],
    ["a folded mark", "services: # e.g. command: >-"],
  ])("does not take a comment ending in %s for the start of block text", (_mark, first) => {
    const file = `${first}\n  # $TAG\n  app:\n    image: alpine\n`;

    expect(missingIn(file)).toEqual([]);
    expect(misplacedLine(file)).toBeNull();
  });

  it("still reads the text under a real block, a list item's too, as text whose # is its own", () => {
    expect(missingIn(service("    command: | # run it\n      echo # $TAG"))).toEqual([expect.stringContaining("TAG")]);
    expect(missingIn(service("    command:\n      - >-\n        echo # $TAG\n      - done"))).toEqual([
      expect.stringContaining("TAG"),
    ]);
    // Past the block, a comment is a comment again.
    expect(missingIn(service("    command: |\n      echo hello\n    # $LATER\n    image: alpine"))).toEqual([]);
  });

  it("reads a quoted value that runs over lines as one value, its # and its variables with it", () => {
    const file = service(
      '    command: "echo one\n      # $TAG is used here\n      two"\n    image: alpine # $NOT_USED',
    );

    expect(missingIn(file)).toEqual([expect.stringContaining("TAG")]);
    expect(missingIn(file, "TAG=1\n")).toEqual([]);
  });

  it("takes a question mark inside a default for part of the default, and one that is the operator for required", () => {
    const withDefault = service("    environment:\n      URL: ${URL:-https://example.test/?page=1}");
    const required = service("    environment:\n      URL: ${URL:?set the address}\n      KEY: ${KEY?needed}");

    expect(missingIn(withDefault)).toEqual([]);
    expect(missingIn(required)).toEqual([expect.stringContaining("URL"), expect.stringContaining("KEY")]);
  });

  it("leaves an escaped dollar alone, and says where a real one is", () => {
    const file = service("    command: echo $$HOME costs $$5\n    image: alpine:${TAG}");
    const issues = lintOwnFiles(file, "").filter(({ level }) => level === "error");

    expect(issues).toMatchObject([{ line: 4, message: expect.stringContaining("TAG") }]);
  });

  it("takes a quote inside a plain value for a letter of it, so a # after it still begins a comment", () => {
    expect(missingIn(service("    command: echo don't # $TAG"))).toEqual([]);
  });

  it("counts a setting named only in a comment as unused, and one substituted as used", () => {
    const unused = (file: string) =>
      lintOwnFiles(file, "TAG=1\n").filter(({ file: which, level }) => which === "env" && level === "warning");
    expect(unused(service("    image: alpine # $TAG"))).toHaveLength(1);
    expect(unused(service("    image: alpine:$TAG"))).toEqual([]);
  });
});

describe("a line in the wrong place", () => {
  const compose = (...lines: string[]) => `services:\n  wiki:\n    image: a\n${lines.join("\n")}\n`;

  it("sees a key that lines up with nothing", () => {
    const issue = misplacedLine(compose("    depends_on:", "      - db", "   db:", "    image: b"))!;
    expect(issue.line).toBe(6);
    expect(issue.message).toContain("wiki");
    expect(issue.fix?.lines[0]?.text).toBe("  db:");
  });

  it("lines a key between two levels up with the one its own lines say", () => {
    const issue = misplacedLine(compose("   ports:", '      - "1:1"'))!;
    expect(issue.message).toContain("image");
    expect(issue.fix?.lines[0]?.text).toBe("    ports:");
  });

  it("sees a key too far in under a value", () => {
    const issue = misplacedLine(compose("      ports: 3"))!;
    expect(issue.line).toBe(4);
    expect(issue.fix?.lines[0]?.text).toBe("    ports: 3");
  });

  it("sees a tab, and a missing colon", () => {
    expect(misplacedLine("services:\n  wiki:\n\timage: a\n")?.fix?.lines[0]?.text).toBe("  image: a");
    const noColon = misplacedLine("services:\n  wiki\n    image: a\n")!;
    expect(noColon.line).toBe(2);
    expect(noColon.fix?.lines[0]?.text).toBe("  wiki:");
  });

  it("leaves a right file alone, block text and same-indent lists included", () => {
    const file = `services:
  wiki:
    image: a
    command: |
      run this
         and this
    ports:
    - "1:1"
    - "2:2"
    labels:
      a: b
`;
    expect(misplacedLine(file)).toBeNull();
    expect(misplacedLine(FILE)).toBeNull();
  });
});

describe("what Compose said", () => {
  const issue = (output: string, file = FILE) => issuesOfComposeError(output, file)[0]!;

  it("takes either form of a YAML error's line", () => {
    const file = 'services:\n  wiki:\n    image: "a\n    ports: 1\n';
    const newer =
      "failed to parse x: go-yaml load error in scanner (while scanning a quoted scalar) at L3.C12-L5.C1: found";
    expect(issue(newer, file).line).toBe(5);
    expect(issue("yaml: line 3: found unexpected end of stream", file).line).toBe(3);
  });

  it("prefers the line it can see is wrong to the one a parser gave up on", () => {
    const file = "services:\n  wiki:\n    image: a\n   db:\n    image: b\n";
    const said = "failed to parse x: go-yaml load error in parser at L2.C3-L9.C4: did not find expected key";
    expect(issue(said, file)).toMatchObject({ line: 4, fix: { lines: [{ text: "  db:" }] } });
  });

  it("finds the line of a setting Compose does not know", () => {
    const file = "services:\n  wiki:\n    imag: a\n";
    const found = issue("validating x/docker-compose.yml: services.wiki.imag false schema", file);
    expect(found.line).toBe(3);
    expect(found.message).toContain("imag");
  });

  it("names the service that needs an image, or waits for one that is not there", () => {
    const file = "services:\n  wiki:\n    restart: always\n    depends_on:\n      - db\n";
    expect(issue('service "wiki" has neither an image nor a build context specified: invalid', file).line).toBe(2);
    expect(issue('service "wiki" depends on undefined service "db": invalid compose project', file).line).toBe(4);
  });

  it("points a .env problem at the .env", () => {
    expect(issue("failed to read /x/.env: line 3: key cannot contain a space")).toMatchObject({ file: "env", line: 3 });
  });

  it("says Compose's own words when it knows no better, without its warnings", () => {
    const said = 'time="x" level=warning msg="obsolete"\nsomething unusual';
    expect(issue(said).message).toBe("Compose says: something unusual");
  });

  it("finds a path's line", () => {
    expect(lineOfPath(FILE, "services.wiki.ports.0")).toBe(5);
    expect(lineOfPath(FILE, "services.wiki.volumes.1")).toBe(13);
    expect(lineOfPath(FILE, "services.other")).toBe(1);
  });
});

describe("names", () => {
  it("uses Compose's own rule for a folder's project name", () => {
    expect(projectNameOf("/srv/My.App_1")).toBe("myapp_1");
  });

  it("calls an app by its first service", () => {
    expect(firstServiceOf(FILE)).toBe("wiki");
    expect(firstServiceOf("version: 3\n")).toBeNull();
  });
});
