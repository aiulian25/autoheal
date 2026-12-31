export const hostTerminalUserMigration = {
  version: 87,
  name: "host_terminal_user",
  sql: `
-- Whom a shell on the host logs in as, as its runner last said: root, or its .env's HOST_TERMINAL_USER. Null where
-- its runner does not say, as one from before this does not: the login is then not known here.
ALTER TABLE hosts ADD COLUMN host_terminal_user TEXT;
`,
};
