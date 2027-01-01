// Why Autoheal asked each package check, so an old or missing result can be explained from the dashboard: null for a
// person's, for every other job, and for those asked before it.
export const packageCheckCausesMigration = {
  version: 96,
  name: "package_check_causes",
  sql: `
ALTER TABLE jobs ADD COLUMN package_check_cause TEXT;
`,
};
