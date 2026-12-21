ALTER TABLE signing_installation ADD COLUMN accept_peers INTEGER NOT NULL DEFAULT 0 CHECK(accept_peers IN (0, 1));

CREATE TABLE signing_peers (
  id TEXT PRIMARY KEY NOT NULL,
  address TEXT UNIQUE,
  label TEXT NOT NULL,
  last_seen INTEGER
) STRICT;
