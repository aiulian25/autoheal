// A host's package checks numbered as they are asked for, so an answer older than the evidence kept never replaces it;
// and beside that evidence, its last attempt, whether its lists were complete, a revision, and what a change awaits a
// check of. Evidence kept from before this is of unknown completeness (null) until checked again.
export const packageObservationsMigration = {
  version: 93,
  name: "package_observations",
  sql: `
ALTER TABLE hosts ADD COLUMN package_sequence INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN package_sequence INTEGER;
CREATE INDEX jobs_package_sequence ON jobs(host_id, package_sequence);
ALTER TABLE host_package_checks ADD COLUMN sequence INTEGER;
ALTER TABLE host_package_checks ADD COLUMN attempted_at INTEGER;
ALTER TABLE host_package_checks ADD COLUMN attempt_job_id TEXT;
ALTER TABLE host_package_checks ADD COLUMN attempt_problem TEXT;
ALTER TABLE host_package_checks ADD COLUMN coverage TEXT;
ALTER TABLE host_package_checks ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE host_package_checks ADD COLUMN verifying_json TEXT;
`,
};
