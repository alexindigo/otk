CREATE TABLE session_owners (
  session_id TEXT NOT NULL PRIMARY KEY,
  instance_id TEXT NOT NULL,
  first_seen INTEGER NOT NULL
) WITHOUT ROWID;
