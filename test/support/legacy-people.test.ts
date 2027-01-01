import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseHandle } from "../../src/control-plane/database/connection.js";
import { LATEST_SCHEMA_VERSION, migrate, schemaVersionOf } from "../../src/control-plane/database/migrations/index.js";
import { asBeforeOnePerson, BEFORE_ONE_PERSON } from "./legacy-people.js";

// Every table's columns, by name: what a schema is, for telling two files apart.
const columnsOf = (handle: DatabaseHandle) => {
  const tables = handle.sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      (handle.sqlite.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[])
        .map((column) => column.name)
        .toSorted(),
    ]),
  );
};

// The fixture undoes by hand what each migration since has added. One it has not been told of leaves a column in
// place, and the upgrade it stands for then fails on adding it again: said here, by the column's name, not as a
// failure of whatever test happens to open the fixture first.
describe("the file from before Autoheal was one person's, as tests make it", () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "autoheal-legacy-fixture-"));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("comes back up to today's schema, column for column, as a file that never went back", () => {
    const fresh = new DatabaseHandle(join(directory, "fresh.sqlite"));
    const legacy = new DatabaseHandle(join(directory, "legacy.sqlite"));
    try {
      asBeforeOnePerson(legacy);
      expect(schemaVersionOf(legacy.sqlite)).toBe(BEFORE_ONE_PERSON);

      expect(migrate(legacy.sqlite)).toBe(LATEST_SCHEMA_VERSION);

      expect(columnsOf(legacy)).toEqual(columnsOf(fresh));
      expect(legacy.sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally {
      fresh.close();
      legacy.close();
    }
  });
});
