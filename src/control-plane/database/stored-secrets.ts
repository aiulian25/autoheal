import type Database from "better-sqlite3";
import { STORED_SECRET_KIND, type StoredSecretKind, type UnreadableSecretsView } from "../../shared/api.js";
import { APPLICATION_BACKUP_ARTIFACT_STATUS } from "../../shared/application-backups.js";
import { SETTING_KEYS } from "../../shared/constants.js";
import { decryptBackup } from "../backups/backup-crypto.js";
import { isSealed, type SecretBox } from "./secret-box.js";

// `replace` only for what an older Autoheal kept in plain text: a value only ever written sealed is never rewritten.
interface StoredSecret {
  kind: StoredSecretKind;
  value: string;
  replace: ((sealed: string) => void) | null;
}

interface UserSecrets {
  id: string;
  active: string | null;
  pending: string | null;
}

// The settings that keep a secret, and where: each one's token, and a webhook's address, which holds Discord's and
// Slack's key.
const SETTING_SECRETS = [
  { key: SETTING_KEYS.gotify, fields: ["token"], kind: STORED_SECRET_KIND.integration, legacy: true },
  { key: SETTING_KEYS.ntfy, fields: ["token"], kind: STORED_SECRET_KIND.integration, legacy: true },
  { key: SETTING_KEYS.homeAssistant, fields: ["token"], kind: STORED_SECRET_KIND.integration, legacy: true },
  { key: SETTING_KEYS.webhook, fields: ["url", "token"], kind: STORED_SECRET_KIND.integration, legacy: true },
  { key: SETTING_KEYS.router, fields: ["password"], kind: STORED_SECRET_KIND.integration, legacy: true },
  { key: SETTING_KEYS.jarvis, fields: ["webhookId"], kind: STORED_SECRET_KIND.jarvisWebhook, legacy: false },
] as const;

const secretIn = (
  kind: StoredSecretKind,
  value: string | null,
  write: ((sealed: string) => unknown) | null,
): StoredSecret[] => {
  if (value === null) return [];
  return [{ kind, value, replace: write === null ? null : (sealed) => void write(sealed) }];
};

function parsedObject(json: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(json);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function userSecrets(sqlite: Database.Database): StoredSecret[] {
  const rows = sqlite
    .prepare("SELECT id, totp_secret AS active, totp_pending_secret AS pending FROM users")
    .all() as UserSecrets[];
  const writer = (column: "totp_secret" | "totp_pending_secret", id: string) => (sealed: string) =>
    sqlite.prepare(`UPDATE users SET ${column} = ? WHERE id = ?`).run(sealed, id);
  return rows.flatMap((user) => [
    ...secretIn(STORED_SECRET_KIND.authenticator, user.active, writer("totp_secret", user.id)),
    ...secretIn(STORED_SECRET_KIND.authenticator, user.pending, writer("totp_pending_secret", user.id)),
  ]);
}

// A backup from before the settings table has none to read.
function settingSecrets(sqlite: Database.Database): StoredSecret[] {
  const hasSettings =
    sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get() !== undefined;
  if (!hasSettings) {
    return [];
  }
  return SETTING_SECRETS.flatMap(({ key, fields, kind, legacy }) => {
    const row = sqlite.prepare("SELECT value_json AS json FROM settings WHERE key = ?").get(key) as
      { json: string } | undefined;
    const setting = row === undefined ? null : parsedObject(row.json);
    if (setting === null) {
      return [];
    }
    return fields.flatMap((field) => {
      const value = setting[field];
      if (typeof value !== "string") {
        return [];
      }
      // Each sealed field goes into the same object, so sealing a webhook's token keeps its sealed address.
      const write = (sealed: string) => {
        setting[field] = sealed;
        sqlite.prepare("UPDATE settings SET value_json = ? WHERE key = ?").run(JSON.stringify(setting), key);
      };
      return secretIn(kind, value, legacy ? write : null);
    });
  });
}

// Secret columns kept row by row. Only the first four were ever kept in plain text, by an older Autoheal.
const COLUMN_SECRETS = [
  { table: "ssh_keys", column: "private_key", kind: STORED_SECRET_KIND.sshKey, legacy: true },
  { table: "ssh_keys", column: "passphrase", kind: STORED_SECRET_KIND.sshKey, legacy: true },
  { table: "hosts", column: "ssh_runner_token", kind: STORED_SECRET_KIND.sshHost, legacy: true },
  { table: "hosts", column: "ssh_root_password", kind: STORED_SECRET_KIND.sshHost, legacy: true },
  { table: "registry_credentials", column: "sealed_password", kind: STORED_SECRET_KIND.registry, legacy: false },
  { table: "jarvis_items", column: "code_sealed", kind: STORED_SECRET_KIND.jarvisQuestion, legacy: false },
  { table: "jobs", column: "install_payload", kind: STORED_SECRET_KIND.jobPayload, legacy: false },
  { table: "jobs", column: "install_retry", kind: STORED_SECRET_KIND.jobPayload, legacy: false },
  { table: "jobs", column: "edit_settings", kind: STORED_SECRET_KIND.jobPayload, legacy: false },
] as const;

// Only where the table has the column: a backup from before them has none.
function columnSecrets(sqlite: Database.Database): StoredSecret[] {
  return COLUMN_SECRETS.flatMap(({ table, column, kind, legacy }) => {
    const columns = sqlite.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[];
    if (!columns.some(({ name }) => name === column)) {
      return [];
    }
    const rows = sqlite
      .prepare(`SELECT rowid AS rowId, ${column} AS value FROM ${table} WHERE ${column} IS NOT NULL`)
      .all() as { rowId: number; value: string }[];
    return rows.flatMap(({ rowId, value }) => {
      const write = (sealed: string) =>
        sqlite.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(sealed, rowId);
      return secretIn(kind, value, legacy ? write : null);
    });
  });
}

/**
 * Every value the database keeps sealed under the backup passphrase's secret box: authenticator seeds, integration
 * tokens and a webhook's address, SSH keys and hosts' secrets, registry passwords, Jarvis's webhook id and its
 * questions' codes, and what a queued install or settings change carries.
 */
function storedSecrets(sqlite: Database.Database): StoredSecret[] {
  return [...userSecrets(sqlite), ...settingSecrets(sqlite), ...columnSecrets(sqlite)];
}

function byKind(kinds: readonly StoredSecretKind[]): UnreadableSecretsView {
  const counts = new Map<StoredSecretKind, number>();
  for (const kind of kinds) counts.set(kind, (counts.get(kind) ?? 0) + 1);
  return [...counts].map(([kind, count]) => ({ kind, count }));
}

const unreadableKinds = (secrets: readonly StoredSecret[], secretBox: SecretBox) =>
  secrets
    .filter((secret) => isSealed(secret.value) && secretBox.open(secret.value) === null)
    .map((secret) => secret.kind);

/** Seals what an older Autoheal left in plain text, and counts, by kind, the sealed values this key cannot open. */
export function sealStoredSecrets(sqlite: Database.Database, secretBox: SecretBox) {
  return sqlite.transaction(() => {
    const secrets = storedSecrets(sqlite);
    const plain = secrets.filter((secret) => !isSealed(secret.value) && secret.replace !== null);
    plain.forEach((secret) => secret.replace?.(secretBox.seal(secret.value)));
    return { sealed: plain.length, unreadable: byKind(unreadableKinds(secrets, secretBox)) };
  })();
}

const hasTable = (sqlite: Database.Database, table: string) =>
  sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;

/**
 * How many kept application backups' keys this passphrase cannot open: each is sealed on its own by age, so each costs
 * a scrypt. `opened` remembers what was found per artifact, which never changes once written.
 */
async function unreadableBackupKeys(
  sqlite: Database.Database,
  passphrase: string,
  opened: Map<string, boolean>,
): Promise<number> {
  if (!hasTable(sqlite, "application_backup_artifacts")) return 0;
  const artifacts = sqlite
    .prepare("SELECT id, key_ciphertext AS key FROM application_backup_artifacts WHERE status = ?")
    .all(APPLICATION_BACKUP_ARTIFACT_STATUS.ready) as { id: string; key: string }[];
  let unreadable = 0;
  for (const { id, key } of artifacts) {
    if (!opened.has(id)) {
      const readable = await decryptBackup(Buffer.from(key, "base64"), passphrase).then(
        () => true,
        () => false,
      );
      opened.set(id, readable);
    }
    if (opened.get(id) === false) unreadable += 1;
  }
  return unreadable;
}

/** Every sealed value in a database, a backup's included, that this passphrase cannot open, by kind. */
export async function unreadableSecrets(
  sqlite: Database.Database,
  secretBox: SecretBox,
  passphrase: string,
  opened = new Map<string, boolean>(),
): Promise<UnreadableSecretsView> {
  const keys = await unreadableBackupKeys(sqlite, passphrase, opened);
  const sealed = unreadableKinds(storedSecrets(sqlite), secretBox);
  return byKind([...sealed, ...Array<StoredSecretKind>(keys).fill(STORED_SECRET_KIND.applicationBackupKey)]);
}

/** What this install keeps that its passphrase no longer opens, as it is now: a value put in again is counted no more. */
export class SealedValues {
  private readonly opened = new Map<string, boolean>();

  constructor(
    private readonly sqlite: () => Database.Database,
    private readonly secretBox: SecretBox,
    private readonly passphrase: string,
  ) {}

  unreadable(): Promise<UnreadableSecretsView> {
    return unreadableSecrets(this.sqlite(), this.secretBox, this.passphrase, this.opened);
  }
}
