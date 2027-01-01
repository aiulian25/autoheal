import { withoutOnePersonRule } from "../../../test/support/legacy-people.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { TEST_BACKUP_PASSPHRASE, startTestControlPlane } from "../../../test/support/control-plane.js";
import { API_ROUTES, STORED_SECRET_KIND } from "../../shared/api.js";
import { APPLICATION_BACKUP_ARTIFACT_STATUS } from "../../shared/application-backups.js";
import { IN_MEMORY_DATABASE, SETTING_KEYS } from "../../shared/constants.js";
import { fullySignedInAdmin } from "../../../test/support/second-factor.js";
import { encryptBackup } from "../backups/backup-crypto.js";
import { DatabaseHandle } from "./connection.js";
import { identityMigration } from "./migrations/0001-identity.js";
import { SecretBox, isSealed } from "./secret-box.js";
import { sealStoredSecrets, unreadableSecrets } from "./stored-secrets.js";

const box = SecretBox.fromPassphrase(TEST_BACKUP_PASSPHRASE);
const OTHER_PASSPHRASE = "another-backup-passphrase-0123456789abcdef";
const otherBox = SecretBox.fromPassphrase(OTHER_PASSPHRASE);
const SEED = "JBSWY3DPEHPK3PXP";
const PENDING_SEED = "KRSXG5CTMVRXEZLU";

function addUser(sqlite: Database.Database, active: string | null, pending: string | null = null) {
  const id = randomUUID();
  sqlite
    .prepare(
      "INSERT INTO users (id, username, password_hash, role, created_at, totp_secret, totp_pending_secret) VALUES (?, ?, ?, 'viewer', 0, ?, ?)",
    )
    .run(id, `user-${id}`, "hash", active, pending);
  return id;
}

const secretsOf = (sqlite: Database.Database, id: string) =>
  sqlite.prepare("SELECT totp_secret AS active, totp_pending_secret AS pending FROM users WHERE id = ?").get(id) as {
    active: string | null;
    pending: string | null;
  };

function setSetting(sqlite: Database.Database, key: string, json: string) {
  sqlite.prepare("INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, 0)").run(key, json);
}

const settingOf = (sqlite: Database.Database, key: string) =>
  (sqlite.prepare("SELECT value_json AS json FROM settings WHERE key = ?").get(key) as { json: string }).json;

describe("the secrets the database keeps", () => {
  it("seals plain authenticator seeds and integration tokens once, and leaves everything else as it was", () => {
    const handle = new DatabaseHandle(IN_MEMORY_DATABASE);
    // As an older build left it: several people, from before Autoheal was one person's.
    withoutOnePersonRule(handle);
    const sqlite = handle.sqlite;
    const plain = addUser(sqlite, SEED, PENDING_SEED);
    const withoutCode = addUser(sqlite, null);
    const alreadySealed = box.seal(SEED);
    const sealedBefore = addUser(sqlite, alreadySealed);
    setSetting(
      sqlite,
      SETTING_KEYS.gotify,
      JSON.stringify({ url: "https://gotify.lan", topic: null, token: "app-token" }),
    );
    const openTopic = JSON.stringify({ url: "https://ntfy.sh", topic: "home", token: null });
    setSetting(sqlite, SETTING_KEYS.ntfy, openTopic);
    setSetting(sqlite, SETTING_KEYS.homeAssistant, "{ not json");
    const notASecret = JSON.stringify({ token: "kept-as-it-is" });
    setSetting(sqlite, SETTING_KEYS.hostUpdates, notASecret);
    // A webhook's address is a secret too, beside its token.
    const hook = "https://discord.com/api/webhooks/1/key";
    setSetting(
      sqlite,
      SETTING_KEYS.webhook,
      JSON.stringify({ url: hook, topic: null, token: "bearer", format: "json" }),
    );

    // An SSH key and its passphrase, and an SSH host's runner token, as an older build might have left them.
    sqlite
      .prepare(
        "INSERT INTO ssh_keys (id, name, public_line, fingerprint, private_key, passphrase, created_at) VALUES ('k1', 'own', 'ssh-ed25519 AAAA', 'SHA256:x', 'PRIVATE KEY', 'its passphrase', 0)",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO hosts (id, label, token_hash, token_hint, enrolled_at, kind, ssh_runner_token) VALUES ('h1', 'cedar2', 'hash', 'abcd', 0, 'ssh', 'ahk_token')",
      )
      .run();

    expect(sealStoredSecrets(sqlite, box)).toEqual({ sealed: 8, unreadable: [] });
    const sshKey = sqlite.prepare("SELECT private_key AS key, passphrase FROM ssh_keys").get() as Record<
      string,
      string
    >;
    const runnerToken = sqlite.prepare("SELECT ssh_runner_token AS token FROM hosts").get() as { token: string };
    expect([box.open(sshKey.key!), box.open(sshKey.passphrase!), box.open(runnerToken.token)]).toEqual([
      "PRIVATE KEY",
      "its passphrase",
      "ahk_token",
    ]);
    const { active, pending } = secretsOf(sqlite, plain);
    expect([box.open(active!), box.open(pending!)]).toEqual([SEED, PENDING_SEED]);
    expect(secretsOf(sqlite, withoutCode)).toEqual({ active: null, pending: null });
    expect(secretsOf(sqlite, sealedBefore).active).toBe(alreadySealed);
    const gotify = JSON.parse(settingOf(sqlite, SETTING_KEYS.gotify));
    expect(gotify).toMatchObject({ url: "https://gotify.lan", topic: null });
    expect(isSealed(gotify.token)).toBe(true);
    expect(box.open(gotify.token)).toBe("app-token");
    expect(settingOf(sqlite, SETTING_KEYS.ntfy)).toBe(openTopic);
    expect(settingOf(sqlite, SETTING_KEYS.homeAssistant)).toBe("{ not json");
    expect(settingOf(sqlite, SETTING_KEYS.hostUpdates)).toBe(notASecret);
    const webhook = JSON.parse(settingOf(sqlite, SETTING_KEYS.webhook));
    expect([box.open(webhook.url), box.open(webhook.token), webhook.format]).toEqual([hook, "bearer", "json"]);

    expect(sealStoredSecrets(sqlite, box)).toEqual({ sealed: 0, unreadable: [] });
    expect(secretsOf(sqlite, plain).active).toBe(active);
    handle.close();
  });

  it("counts what another passphrase sealed, and leaves it for a person to replace", async () => {
    const handle = new DatabaseHandle(IN_MEMORY_DATABASE);
    const sqlite = handle.sqlite;
    const foreign = otherBox.seal(SEED);
    const user = addUser(sqlite, foreign);
    setSetting(
      sqlite,
      SETTING_KEYS.gotify,
      JSON.stringify({ url: "https://gotify.lan", topic: null, token: otherBox.seal("app-token") }),
    );
    const webhook = { url: otherBox.seal("https://hooks.slack.com/services/T/B/key"), topic: null, token: null };
    setSetting(sqlite, SETTING_KEYS.webhook, JSON.stringify({ ...webhook, format: "slack" }));

    sqlite
      .prepare(
        "INSERT INTO ssh_keys (id, name, public_line, fingerprint, private_key, created_at) VALUES ('k1', 'own', 'ssh-ed25519 AAAA', 'SHA256:x', ?, 0)",
      )
      .run(otherBox.seal("PRIVATE KEY"));

    const four = [
      { kind: STORED_SECRET_KIND.authenticator, count: 1 },
      { kind: STORED_SECRET_KIND.integration, count: 2 },
      { kind: STORED_SECRET_KIND.sshKey, count: 1 },
    ];
    expect(sealStoredSecrets(sqlite, box)).toEqual({ sealed: 0, unreadable: four });
    expect(secretsOf(sqlite, user).active).toBe(foreign);
    expect(await unreadableSecrets(sqlite, box, TEST_BACKUP_PASSPHRASE)).toEqual(four);
    expect(await unreadableSecrets(sqlite, otherBox, OTHER_PASSPHRASE)).toEqual([]);
    handle.close();
  });

  it("reads a backup from before the settings table, where plain secrets are not unreadable", async () => {
    const sqlite = new Database(IN_MEMORY_DATABASE);
    sqlite.exec(identityMigration.sql);
    addUser(sqlite, SEED);
    expect(await unreadableSecrets(sqlite, box, TEST_BACKUP_PASSPHRASE)).toEqual([]);
    addUser(sqlite, otherBox.seal(SEED));
    expect(await unreadableSecrets(sqlite, box, TEST_BACKUP_PASSPHRASE)).toEqual([
      { kind: STORED_SECRET_KIND.authenticator, count: 1 },
    ]);
    sqlite.close();
  });

  it("is sealed before the control plane's services read any of it", async () => {
    const databasePath = join(mkdtempSync(join(tmpdir(), "autoheal-secrets-")), "autoheal.sqlite");
    const older = new DatabaseHandle(databasePath);
    const user = addUser(older.sqlite, SEED);
    setSetting(
      older.sqlite,
      SETTING_KEYS.gotify,
      JSON.stringify({ url: "https://gotify.lan", topic: null, token: "app-token" }),
    );
    older.close();

    const controlPlane = await startTestControlPlane({ databasePath });
    expect(controlPlane.services.integrationsService.gotify()).toEqual({
      url: "https://gotify.lan",
      token: "app-token",
    });
    const sqlite = controlPlane.services.databaseHandle.sqlite;
    expect(box.open(secretsOf(sqlite, user).active!)).toBe(SEED);
    expect(settingOf(sqlite, SETTING_KEYS.gotify)).not.toContain("app-token");
    await controlPlane.app.close();
    await controlPlane.runnerApp.close();
  });
});

// FIX-247: a row with the given values, every other required column given a stand-in; references are not checked.
function insertRow(sqlite: Database.Database, table: string, values: Record<string, string | number>) {
  const columns = sqlite
    .prepare('SELECT name, type, "notnull" AS required, dflt_value AS fallback FROM pragma_table_info(?)')
    .all(table) as { name: string; type: string; required: number; fallback: string | null }[];
  const row: Record<string, string | number> = { ...values };
  for (const { name, type, required, fallback } of columns) {
    if (required === 1 && fallback === null && !(name in row)) row[name] = type === "INTEGER" ? 0 : `${name}-1`;
  }
  const names = Object.keys(row);
  sqlite.pragma("foreign_keys = OFF");
  sqlite
    .prepare(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`)
    .run(...names.map((name) => row[name]));
}

// One of each kind that is only ever written sealed, sealed with `sealed`; and an application backup's key.
async function everySealedKind(sqlite: Database.Database, sealed: SecretBox, passphrase: string) {
  insertRow(sqlite, "registry_credentials", { id: "r1", sealed_password: sealed.seal("registry-password") });
  setSetting(sqlite, SETTING_KEYS.jarvis, JSON.stringify({ webhookId: sealed.seal("autoheal-hook") }));
  insertRow(sqlite, "jarvis_items", { id: "q1", code_sealed: sealed.seal("question-code") });
  insertRow(sqlite, "jobs", {
    id: "j1",
    install_payload: sealed.seal("{}"),
    install_retry: sealed.seal("{}"),
    edit_settings: sealed.seal("{}"),
  });
  const key = Buffer.from(await encryptBackup(Buffer.from("AGE-SECRET-KEY-1"), passphrase)).toString("base64");
  insertRow(sqlite, "application_backup_artifacts", {
    id: "a1",
    key_ciphertext: key,
    status: APPLICATION_BACKUP_ARTIFACT_STATUS.ready,
  });
}

const EVERY_KIND = [
  { kind: STORED_SECRET_KIND.registry, count: 1 },
  { kind: STORED_SECRET_KIND.jarvisWebhook, count: 1 },
  { kind: STORED_SECRET_KIND.jarvisQuestion, count: 1 },
  { kind: STORED_SECRET_KIND.jobPayload, count: 3 },
  { kind: STORED_SECRET_KIND.applicationBackupKey, count: 1 },
];
const byKindName = (list: readonly { kind: string }[]) => [...list].sort((a, b) => a.kind.localeCompare(b.kind));
const dump = (sqlite: Database.Database) =>
  ["registry_credentials", "jarvis_items", "jobs", "application_backup_artifacts", "settings"].map((table) =>
    sqlite.prepare(`SELECT * FROM ${table}`).all(),
  );

describe("values sealed only ever, under another passphrase", () => {
  it("are each counted by kind, at start and in a backup's check, and none is changed", async () => {
    const handle = new DatabaseHandle(IN_MEMORY_DATABASE);
    const sqlite = handle.sqlite;
    await everySealedKind(sqlite, otherBox, OTHER_PASSPHRASE);
    const before = dump(sqlite);

    const atStart = sealStoredSecrets(sqlite, box);
    const counted = await unreadableSecrets(sqlite, box, TEST_BACKUP_PASSPHRASE);

    expect(atStart.sealed).toBe(0);
    expect(byKindName(atStart.unreadable)).toEqual(
      byKindName(EVERY_KIND.filter(({ kind }) => kind !== STORED_SECRET_KIND.applicationBackupKey)),
    );
    expect(byKindName(counted)).toEqual(byKindName(EVERY_KIND));
    expect(await unreadableSecrets(sqlite, otherBox, OTHER_PASSPHRASE)).toEqual([]);
    expect(dump(sqlite)).toEqual(before);
    handle.close();
  });

  it("are left as they are when plain, never sealed by the conversion meant for an older Autoheal's", () => {
    const handle = new DatabaseHandle(IN_MEMORY_DATABASE);
    const sqlite = handle.sqlite;
    insertRow(sqlite, "registry_credentials", { id: "r1", sealed_password: "plain" });
    insertRow(sqlite, "jobs", { id: "j1", install_payload: "{}" });

    expect(sealStoredSecrets(sqlite, box)).toEqual({ sealed: 0, unreadable: [] });
    expect(sqlite.prepare("SELECT sealed_password AS value FROM registry_credentials").get()).toEqual({
      value: "plain",
    });
    expect(sqlite.prepare("SELECT install_payload AS value FROM jobs").get()).toEqual({ value: "{}" });
    handle.close();
  });

  it("are shown in Settings while they are there, and not once one is put in again", async () => {
    const controlPlane = await startTestControlPlane();
    try {
      const admin = (await fullySignedInAdmin(controlPlane)).client;
      const sqlite = controlPlane.services.databaseHandle.sqlite;
      expect((await admin.get(API_ROUTES.unreadableSecrets)).json()).toEqual([]);

      await everySealedKind(sqlite, otherBox, OTHER_PASSPHRASE);
      expect(byKindName((await admin.get(API_ROUTES.unreadableSecrets)).json())).toEqual(byKindName(EVERY_KIND));

      sqlite.prepare("UPDATE registry_credentials SET sealed_password = ?").run(box.seal("registry-password"));
      const after = (await admin.get(API_ROUTES.unreadableSecrets)).json<{ kind: string }[]>();
      expect(after.map(({ kind }) => kind)).not.toContain(STORED_SECRET_KIND.registry);
    } finally {
      await controlPlane.app.close();
      await controlPlane.runnerApp.close();
    }
  });
});
