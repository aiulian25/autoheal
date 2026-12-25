export const tagChangeEndingMigration = {
  version: 84,
  name: "tag_change_ending",
  sql: `
-- How a change of tag ended, as its runner said: moved, blocked with nothing changed, recovered with everything put
-- back, or left needing a person. Null for every other job, and for one whose runner is older than this.
ALTER TABLE jobs ADD COLUMN tag_ending TEXT;
`,
};
