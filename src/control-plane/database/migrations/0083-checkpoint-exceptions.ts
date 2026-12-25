export const checkpointExceptionsMigration = {
  version: 83,
  name: "checkpoint_exceptions",
  sql: `
-- What a person looked at and said to leave out of the copy made before a change, one mount of one container at a
-- time: a directory that other apps keep their data in, whole, which a copy put back would overwrite; or the sockets
-- and named pipes among an app's own files, which it makes anew as it starts. By where the container mounts it and
-- from where on the host, so a mount moved elsewhere is not what was reviewed. None by default.
CREATE TABLE checkpoint_exceptions (
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  container_name TEXT NOT NULL,
  target TEXT NOT NULL,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  reviewed_by TEXT NOT NULL,
  reviewed_at INTEGER NOT NULL,
  PRIMARY KEY (host_id, container_name, target, kind)
);
`,
};
