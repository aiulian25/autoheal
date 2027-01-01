export const rebootServicesMigration = {
  version: 88,
  name: "reboot_services",
  sql: "ALTER TABLE jobs ADD COLUMN reboot_services TEXT;",
};
