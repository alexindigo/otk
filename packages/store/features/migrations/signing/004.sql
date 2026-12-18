CREATE TABLE signing_ssh_hosts (
  alias TEXT PRIMARY KEY,
  hostname TEXT NOT NULL,
  username TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 22,
  fingerprint TEXT NOT NULL,
  updated INTEGER NOT NULL
);
