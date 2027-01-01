// A package check of the lists the host already has, told from one that refreshes them; and when a host's sources were
// last refreshed, which such a check never moves. Null where kept before: taken then as the evidence's own time.
export const packageCheckModesMigration = {
  version: 94,
  name: "package_check_modes",
  sql: `
ALTER TABLE jobs ADD COLUMN package_check_mode TEXT;
ALTER TABLE host_package_checks ADD COLUMN sources_refreshed_at INTEGER;
`,
};
