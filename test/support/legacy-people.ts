import { randomUUID } from "node:crypto";
import { hashPassword } from "../../src/control-plane/auth/password-hashing.js";
import type { DatabaseHandle } from "../../src/control-plane/database/connection.js";
import { resourcePermissionsMigration } from "../../src/control-plane/database/migrations/0024-resource-permissions.js";
import { onePersonMigration } from "../../src/control-plane/database/migrations/0079-one-person.js";

// What every legacy person signs in with, in tests.
export const LEGACY_PASSWORD = "legacy-quietly-orbiting-42";

export interface LegacyPerson {
  username: string;
  role?: "admin" | "viewer";
  status?: "active" | "deactivated";
}

const ONE_PERSON_TRIGGERS = "DROP TRIGGER IF EXISTS users_one_person; DROP TRIGGER IF EXISTS users_one_active;";
const ADD = `INSERT INTO users (id, username, password_hash, role, status, must_change_password, created_at)
VALUES (?, ?, ?, ?, ?, 0, ?)`;

/** The database's rule against a second person lifted, as on a file from before it: for making one in tests. */
export const withoutOnePersonRule = (handle: DatabaseHandle) => handle.sqlite.exec(ONE_PERSON_TRIGGERS);

// The last schema from before Autoheal was one person's.
export const BEFORE_ONE_PERSON = onePersonMigration.version - 1;

// What schemas since then added to tables that file already had: bringing it up to date adds each again.
const ADDED_SINCE =
  "ALTER TABLE login_attempts DROP COLUMN step; DROP INDEX network_flows_by_pair; DROP TABLE checkpoint_exceptions; " +
  "ALTER TABLE jobs DROP COLUMN tag_ending; ALTER TABLE service_probes DROP COLUMN last_asked_at; " +
  "ALTER TABLE replay_results DROP COLUMN answered_model; ALTER TABLE replay_results DROP COLUMN answered_server_id; " +
  "ALTER TABLE hosts DROP COLUMN host_terminal_user;";

/** A file made now, put back as that schema left it: no rule against a second person, grants and delegated jobs kept. */
export function asBeforeOnePerson(handle: DatabaseHandle) {
  withoutOnePersonRule(handle);
  handle.sqlite.exec(resourcePermissionsMigration.sql);
  handle.sqlite.exec(ADDED_SINCE);
  handle.sqlite.pragma(`user_version = ${BEFORE_ONE_PERSON}`);
}

/**
 * People the Users page could add before Autoheal was one person's, each signing in with LEGACY_PASSWORD. The
 * database's rule against them is lifted while they go in, then put back. Their ids, by username.
 */
export async function addLegacyPeople(
  handle: DatabaseHandle,
  people: readonly LegacyPerson[],
): Promise<Map<string, string>> {
  const passwordHash = await hashPassword(LEGACY_PASSWORD);
  const ids = new Map<string, string>();
  withoutOnePersonRule(handle);
  try {
    const add = handle.sqlite.prepare(ADD);
    for (const { username, role = "viewer", status = "active" } of people) {
      const id = randomUUID();
      add.run(id, username, passwordHash, role, status, Date.now());
      ids.set(username, id);
    }
  } finally {
    handle.sqlite.exec(onePersonMigration.sql);
  }
  return ids;
}
