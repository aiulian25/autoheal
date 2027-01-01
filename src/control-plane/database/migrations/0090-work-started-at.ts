// When its host asked, just before acting, whether an approved action still stood, and was told yes. Set, the action
// is being carried out: it no longer expires, and its incident is not decided again until its result is in.
export const workStartedAtMigration = {
  version: 90,
  name: "work_started_at",
  sql: "ALTER TABLE work_items ADD COLUMN started_at INTEGER;",
};
