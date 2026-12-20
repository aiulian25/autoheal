import {
  ENVIRONMENT_ENTRY_SEPARATOR,
  NOT_SECRET_VALUE_PATTERN,
  PRIVATE_KEY_BLOCK,
  REDACTED,
  REDACTION_MINIMUM_VALUE_LENGTH,
  SECRET_PATTERNS,
  YAML_SECRET_KEY,
  redactedEnvironmentValue,
} from "./constants.js";

const EVERY_MATCH = "g";

function secretEnvironmentValues(environment: readonly string[]): [name: string, value: string][] {
  return environment
    .flatMap((entry): [string, string][] => {
      const separatorAt = entry.indexOf(ENVIRONMENT_ENTRY_SEPARATOR);
      return separatorAt < 0 ? [] : [[entry.slice(0, separatorAt), entry.slice(separatorAt + 1)]];
    })
    .filter(([, value]) => value.length >= REDACTION_MINIMUM_VALUE_LENGTH && !NOT_SECRET_VALUE_PATTERN.test(value))
    .sort(([, first], [, second]) => second.length - first.length);
}

/**
 * Private key blocks, each from its opening marker to the next closing one. With no closing marker left, no later
 * opening marker is looked at, so the text is read through once however many openings it holds.
 */
function withoutPrivateKeys(text: string): string {
  const begins = new RegExp(PRIVATE_KEY_BLOCK.begins, EVERY_MATCH);
  const ends = new RegExp(PRIVATE_KEY_BLOCK.ends, EVERY_MATCH);
  const kept: string[] = [];
  let from = 0;
  for (let begin = begins.exec(text); begin !== null; begin = begins.exec(text)) {
    ends.lastIndex = begins.lastIndex;
    if (ends.exec(text) === null) break;
    kept.push(text.slice(from, begin.index), PRIVATE_KEY_BLOCK.replacement);
    from = ends.lastIndex;
    begins.lastIndex = from;
  }
  kept.push(text.slice(from));
  return kept.join("");
}

/**
 * Mask secrets before text leaves the host: the container's own environment values (from the
 * `docker inspect` the runner already does), then well-known token and password shapes.
 */
export function redactSecrets(text: string, environment: readonly string[] = []): string {
  const withoutEnvironmentValues = secretEnvironmentValues(environment).reduce(
    (redacted, [name, value]) => redacted.replaceAll(value, redactedEnvironmentValue(name)),
    text,
  );
  return SECRET_PATTERNS.reduce(
    (redacted, { pattern, replacement }) => redacted.replace(pattern, replacement),
    withoutPrivateKeys(withoutEnvironmentValues),
  );
}

const indentationOf = (line: string) => line.length - line.trimStart().length;

/**
 * Mask secrets in YAML before it leaves the host. A key named like a secret keeps its name and loses its value, however
 * that is written: bare words, a block, a quote that wraps, or a mapping of secrets indented under it. Then as text.
 */
export function redactYamlSecrets(yaml: string): string {
  const kept: string[] = [];
  let secretKeyColumn: number | null = null;
  for (const line of yaml.split("\n")) {
    const partOfSecret = secretKeyColumn !== null && (line.trim() === "" || indentationOf(line) > secretKeyColumn);
    if (partOfSecret) continue;
    const secret = YAML_SECRET_KEY.exec(line);
    secretKeyColumn = secret === null ? null : secret[1]!.length;
    kept.push(secret === null ? line : `${secret[1]}${secret[2]} ${REDACTED}`);
  }
  return redactSecrets(kept.join("\n"));
}
