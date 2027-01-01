// What a host's package notices compare with: its last confirmed packages, kept apart from the evidence, which moves
// on with every check; null until a confirmed check gives the first. And the notice queued last, with what the
// comparison moves on to once it has gone out: until then, news since is told in its place.
export const packageNoticesMigration = {
  version: 95,
  name: "package_notices",
  sql: `
ALTER TABLE host_package_checks ADD COLUMN notice_baseline_json TEXT;
ALTER TABLE host_package_checks ADD COLUMN notice_pending_json TEXT;
`,
};
