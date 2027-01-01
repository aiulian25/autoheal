// The latest moment a job may still be handed to its host and started there: the close of the window it was asked in,
// for an upgrade Autoheal schedules by itself. Null for every job a person asked for, and for what has no window.
export const jobStartByMigration = {
  version: 91,
  name: "job_start_by",
  sql: "ALTER TABLE jobs ADD COLUMN start_by INTEGER;",
};
