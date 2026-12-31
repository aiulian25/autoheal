export const probeAskedAtMigration = {
  version: 85,
  name: "probe_asked_at",
  sql: `
-- When the check behind a probe's latest answer was asked for: the earliest that answer can have been looked at, as
-- it arrives later than it was sampled. Null for an answer from before this was kept, which is then not known to be
-- from after any given moment.
ALTER TABLE service_probes ADD COLUMN last_asked_at INTEGER;
`,
};
