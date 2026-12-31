export const replayAnsweredByMigration = {
  version: 86,
  name: "replay_answered_by",
  sql: `
-- Which model answered each replayed incident, and on which server (null there: the default): a host's own server can
-- fail and the default answer in its place. Null model on a result kept before this was: not known which answered.
ALTER TABLE replay_results ADD COLUMN answered_model TEXT;
ALTER TABLE replay_results ADD COLUMN answered_server_id TEXT;
`,
};
