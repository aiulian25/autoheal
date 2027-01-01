// A person's reboot of a host whose packages are half-installed, asked for once they were told so: its host then checks
// only that dpkg is not busy before it reboots. 0 for every other job.
export const rebootDespiteHalfInstalledMigration = {
  version: 92,
  name: "reboot_despite_half_installed",
  sql: "ALTER TABLE jobs ADD COLUMN despite_half_installed INTEGER NOT NULL DEFAULT 0;",
};
