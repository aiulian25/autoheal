// The boot a reminder's reboot was asked on: set, the reboot is handed out only while that boot still needs it. Null
// for every other job, a person's own reboot among them.
export const rebootOnlyIfNeededMigration = {
  version: 89,
  name: "reboot_only_if_needed",
  sql: "ALTER TABLE jobs ADD COLUMN needed_on_boot TEXT;",
};
