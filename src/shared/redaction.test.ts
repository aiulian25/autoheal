import { describe, expect, it } from "vitest";
import { LOG_READ_LIMIT_BYTES, REDACTED } from "./constants.js";
import { redactSecrets, redactYamlSecrets } from "./redaction.js";

// Generous: masking the largest log read takes a few milliseconds, and took minutes to days before.
const MASKING_BUDGET_MILLISECONDS = 2_000;

// Park and Miller's generator: a seed gives the same numbers at every run, so a word that fails can be made again.
const GENERATOR_MULTIPLIER = 48_271;
const GENERATOR_MODULUS = 2_147_483_647;
const seededNumbers = (seed: number) => {
  let state = seed;
  return (below: number) => {
    state = (state * GENERATOR_MULTIPLIER) % GENERATOR_MODULUS;
    return state % below;
  };
};
const oneOf = <Piece>(numberBelow: (count: number) => number, pieces: readonly Piece[]) =>
  pieces[numberBelow(pieces.length)]!;

const SECRET_WORDS = ["password", "TOKEN", "api_key", "secret", "access-key", "credentials"];
// Characters of a name, and secret words cut short: no row of these holds a secret word.
const PLAIN_NAME_PIECES = ["a", "B", "7", "_", ".", "-", "pass", "tok", "api", "credent"];

const LONG_WORD_SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
const PIECES_IN_A_LONG_WORD = 4;
const longWordFrom = (seed: number) => {
  const numberBelow = seededNumbers(seed);
  const pieces = [...PLAIN_NAME_PIECES, ...SECRET_WORDS];
  const chosen = Array.from({ length: PIECES_IN_A_LONG_WORD }, () => oneOf(numberBelow, pieces));
  let word = "";
  while (word.length < LOG_READ_LIMIT_BYTES) word += oneOf(numberBelow, chosen);
  return word;
};

const NAMES_SEED = 20_261_212;
const NAMES_MADE = 500;
const PIECES_BESIDE_A_SECRET_WORD = [0, 1, 2, 3, 4];
const BEFORE_A_NAME = ["", "started with ", "GET /search?", "(", "--"];
const BETWEEN_NAME_AND_VALUE = ["=", ": ", " = ", ":"];
const AFTER_A_VALUE = ["", " and more", "&next=1", ", then", ";"];
const SECRET_VALUE = "hunter2-hunter2";

describe("redactSecrets", () => {
  it("replaces the container's own environment values of 8+ characters with their name", () => {
    const environment = ["DB_PASSWORD=s3cr3t-value!", "LOG_LEVEL=info", "PORT=8080", "FEATURE=true", "EMPTY="];
    const text = "connecting with s3cr3t-value! on 8080 at info level, feature true";
    expect(redactSecrets(text, environment)).toBe(
      "connecting with [REDACTED:DB_PASSWORD] on 8080 at info level, feature true",
    );
  });

  it("prefers the longest value when one contains another", () => {
    const environment = ["SHORT=abcdefgh", "LONG=abcdefgh-ijklmnop"];
    expect(redactSecrets("x abcdefgh-ijklmnop y abcdefgh", environment)).toBe("x [REDACTED:LONG] y [REDACTED:SHORT]");
  });

  it("treats values with regex characters literally", () => {
    expect(redactSecrets("key is a.b*c+d?(e)", ["SECRET=a.b*c+d?(e)"])).toBe("key is [REDACTED:SECRET]");
  });

  it.each([
    ["password=hunter2-hunter2", "password=[REDACTED]"],
    ['{"db_password": "hunter2"}', '{"db_password": "[REDACTED]"}'],
    ["API_KEY: abc123def456", "API_KEY: [REDACTED]"],
    ["Authorization: Bearer eyAbCdEfGhIjKlMnOp", "Authorization: Bearer [REDACTED]"],
    ["postgres://paperless:topsecret@db:5432/paperless", "postgres://paperless:[REDACTED]@db:5432/paperless"],
    ["token gtfya.4JMEGPaNGyVnLmm9caxNGVFcXu", "token [REDACTED]"],
    ["key AKIAABCDEFGHIJKLMNOP used", "key [REDACTED] used"],
    ["OPENAI sk-abcdefghijklmnopqrstuvwxyz0123", "OPENAI [REDACTED]"],
    ["slack xoxb-123456789012-abcdefghijkl", "slack [REDACTED]"],
    ["telegram 123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi", "telegram [REDACTED]"],
    ["https://discord.com/api/webhooks/123456/abcDEF_xyz-123 sent", "https://discord.com/api/webhooks/[REDACTED] sent"],
    ["password: 'hunter 2 hunter'", "password: '[REDACTED]'"],
    ["{'api_key': 'it''s secret', 'user': 'bob'}", "{'api_key': '[REDACTED]', 'user': 'bob'}"],
    ['secret="a \\"b\\" c" next', 'secret="[REDACTED]" next'],
    ["token: 'left open to the end", "token: '[REDACTED]'"],
  ])("masks %s", (text, expected) => {
    expect(redactSecrets(text)).toBe(expected);
  });

  it("masks private keys and JWTs", () => {
    const key = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----";
    expect(redactSecrets(`loaded ${key} ok`)).toBe("loaded [REDACTED PRIVATE KEY] ok");
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    expect(redactSecrets(`session ${jwt}`)).toBe("session [REDACTED JWT]");
  });

  it("leaves ordinary log lines alone", () => {
    const line = "2026-10-20 12:00:01 ERROR connection refused to tika:9998 after 3 retries";
    expect(redactSecrets(line, ["TIKA_URL=http://tika:9998"])).toBe(line);
  });

  it.each([
    ["--db-password=hunter2 --verbose", "--db-password=[REDACTED] --verbose"],
    ["app.db.password: hunter2", "app.db.password: [REDACTED]"],
    ["git+ssh://deploy:hunter2@git.example/repo", "git+ssh://deploy:[REDACTED]@git.example/repo"],
    ["1.2-postgres://paperless:topsecret@db", "1.2-postgres://paperless:[REDACTED]@db"],
    ["see https://example.com:443 and bob@example.com", "see https://example.com:443 and bob@example.com"],
    ["ssh://git@github.com:22/owner/repo", "ssh://git@github.com:22/owner/repo"],
  ])("masks %s as it did before the patterns were anchored", (text, expected) => {
    expect(redactSecrets(text)).toBe(expected);
  });

  it.each([
    ["with no user name", "redis://:hunter2-hunter2@cache:6379/0", "redis://:[REDACTED]@cache:6379/0"],
    ["percent-encoded", "redis://:p%40ss%2Fw%3Ard@cache", "redis://:[REDACTED]@cache"],
    ["of signs an address may hold", "postgres://app:a!$&'()*+,;=:b@db/app", "postgres://app:[REDACTED]@db/app"],
    ["holding an @", "redis://:p@ss@w#rd@cache:6379", "redis://:[REDACTED]@cache:6379"],
    ["of a camera", "RTSP://admin:P@ssw0rd@10.0.0.9:554/1: refused", "RTSP://admin:[REDACTED]@10.0.0.9:554/1: refused"],
    ["of a user named by mail", "smtp://ops@example.com:pass@mail:587", "smtp://ops@example.com:[REDACTED]@mail:587"],
    ["holding a quote", 'amqp://:say"hi"@queue', "amqp://:[REDACTED]@queue"],
    [
      "in JSON, before a mail address",
      '{"url":"redis://:p@ss@cache:6379","mail":"ops@example.com"}',
      '{"url":"redis://:[REDACTED]@cache:6379","mail":"ops@example.com"}',
    ],
    [
      "before a mail address in what follows",
      "postgres://app:hunter2@db?notify=ops@example.com",
      "postgres://app:[REDACTED]@db?notify=ops@example.com",
    ],
    [
      "of each of several",
      "amqp://u:one@h1:5672,amqp://:tw@o@h2:5672",
      "amqp://u:[REDACTED]@h1:5672,amqp://:[REDACTED]@h2:5672",
    ],
  ])("masks the whole password of an address and nothing beside it: one %s", (_, text, expected) => {
    expect(redactSecrets(text)).toBe(expected);
  });

  it.each([
    "listening on http://:8080/ for ops@example.com",
    "https://registry.example:4873/@scope/pkg",
    "docker://registry.example:5000/app@sha256:0123abcd",
    "sftp://bob@files:22 and sftp://ops@files",
  ])("leaves an address with no password in it as it is: %s", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });

  it("masks a JWT written straight after a dash, and keeps what stands before it", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
    expect(redactSecrets(`cookie session-${jwt};`)).toBe("cookie session-[REDACTED JWT];");
    expect(redactSecrets(`one.${jwt}`)).toBe("one.[REDACTED JWT]");
  });

  it("masks each private key that closes, and leaves an opening marker that never does", () => {
    const key = "-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END RSA PRIVATE KEY-----";
    const unclosed = "-----BEGIN PRIVATE KEY-----\nMIIEvQ";
    expect(redactSecrets(`a ${key} b ${key} c ${unclosed}`)).toBe(
      `a [REDACTED PRIVATE KEY] b [REDACTED PRIVATE KEY] c ${unclosed}`,
    );
    // An opening left open is closed by the next closing marker, as one block.
    expect(redactSecrets(`${unclosed}\n${key} after`)).toBe("[REDACTED PRIVATE KEY] after");
  });

  // What a container logs is not ours: a request path or a user agent can be one word as long as the log read.
  it.each([
    ["a secret word joined by dots", "password."],
    ["a secret word on end", "password"],
    ["letters joined by dots", "a."],
    ["letters joined by dashes", "a-"],
    ["the start of a JWT joined by dashes", "eyJaaaaaaaaaa-"],
    ["the start of a JWT joined by dots", "eyJaaaaaaaaaa."],
    ["an opening key marker", "-----BEGIN PRIVATE KEY-----"],
    ["an address with no password", "a://b"],
    ["a bearer with no token", "Bearer  "],
  ])("masks a log made of %s in the time its length allows", (_name, piece) => {
    const text = piece.repeat(Math.ceil(LOG_READ_LIMIT_BYTES / piece.length));

    const started = performance.now();
    redactSecrets(text);
    redactYamlSecrets(text);

    expect(performance.now() - started).toBeLessThan(MASKING_BUDGET_MILLISECONDS);
  });

  // The shapes above are the ones somebody thought of; a long word is whatever its sender wrote.
  it.each(LONG_WORD_SEEDS)(
    "masks one long word of name characters, made from seed %i, in the time its length allows",
    (seed) => {
      const word = longWordFrom(seed);

      const started = performance.now();
      redactSecrets(word);
      redactYamlSecrets(word);

      expect(performance.now() - started).toBeLessThan(MASKING_BUDGET_MILLISECONDS);
    },
  );

  // A name is looked into once and taken whole, from where its run of characters starts: the secret word in it may
  // stand anywhere.
  it("masks the value of a name that holds a secret word anywhere in it, keeps the name, and masks no other value", () => {
    const numberBelow = seededNumbers(NAMES_SEED);
    const plainPieces = () =>
      Array.from({ length: oneOf(numberBelow, PIECES_BESIDE_A_SECRET_WORD) }, () =>
        oneOf(numberBelow, PLAIN_NAME_PIECES),
      ).join("");

    for (let made = 0; made < NAMES_MADE; made += 1) {
      const start = plainPieces();
      const end = plainPieces();
      const secretName = `${start}${oneOf(numberBelow, SECRET_WORDS)}${end}`;
      const plainName = `${start}${end}`;
      const before = oneOf(numberBelow, BEFORE_A_NAME);
      const between = oneOf(numberBelow, BETWEEN_NAME_AND_VALUE);
      const after = oneOf(numberBelow, AFTER_A_VALUE);
      const written = (name: string, value: string) => `${before}${name}${between}${value}${after}`;

      expect(redactSecrets(written(secretName, SECRET_VALUE))).toBe(written(secretName, REDACTED));
      expect(redactSecrets(written(plainName, SECRET_VALUE))).toBe(written(plainName, SECRET_VALUE));
      expect(redactYamlSecrets(`${secretName}: ${SECRET_VALUE}`)).toBe(`${secretName}: ${REDACTED}`);
    }
  });
});

describe("redactYamlSecrets", () => {
  it("masks a value named like a secret however YAML writes it, and leaves what is beside it", () => {
    const yaml = [
      "data:",
      "  password: plain words here",
      "  credentials:",
      "    user: nested",
      "",
      "    pass: nested too",
      "  note: kept",
      "list:",
      "  - token: >-",
      "      folded",
      "    kept: item sibling",
      "  - 'secret': \"wraps",
      '      on"',
      "other: {api_key: inline, name: kept}",
    ].join("\n");
    expect(redactYamlSecrets(yaml)).toBe(
      [
        "data:",
        "  password: [REDACTED]",
        "  credentials: [REDACTED]",
        "  note: kept",
        "list:",
        "  - token: [REDACTED]",
        "    kept: item sibling",
        "  - 'secret': [REDACTED]",
        "other: {api_key: [REDACTED], name: kept}",
      ].join("\n"),
    );
    expect(redactYamlSecrets("password: plain words\r\nnote: kept\r")).toBe("password: [REDACTED]\nnote: kept\r");
  });
});
