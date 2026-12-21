CREATE TABLE saved_branches (
  principal TEXT NOT NULL,
  profile TEXT NOT NULL,
  id TEXT NOT NULL,
  session TEXT NOT NULL,
  boundary TEXT NOT NULL,
  created INTEGER NOT NULL,
  kind INTEGER NOT NULL CHECK(kind IN (0, 1, 2)), -- staging, published, retired
  legacy_key TEXT,
  legacy_digest TEXT,
  witness TEXT NOT NULL,
  records INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL CHECK(pending IN (0, 1)),
  committed_at INTEGER,
  PRIMARY KEY(principal, profile, id),
  UNIQUE(principal, profile, legacy_key, legacy_digest)
) WITHOUT ROWID, STRICT;
CREATE INDEX saved_branch_list ON saved_branches(principal, profile, session, kind, created DESC, id);
CREATE INDEX saved_branch_unpublished ON saved_branches(kind, principal, profile, id);

CREATE TABLE saved_branch_records (
  principal TEXT NOT NULL,
  profile TEXT NOT NULL,
  id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  complete INTEGER NOT NULL CHECK(complete IN (0, 1)),
  edit TEXT,
  PRIMARY KEY (principal, profile, id, ordinal),
  FOREIGN KEY (principal, profile, id) REFERENCES saved_branches(principal, profile, id)
) WITHOUT ROWID, STRICT;

CREATE TABLE saved_branch_chunks (
  principal TEXT NOT NULL,
  profile TEXT NOT NULL,
  id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  offset INTEGER NOT NULL,
  payload BLOB NOT NULL CHECK(length(payload) > 0 AND length(payload) <= 65536),
  PRIMARY KEY (principal, profile, id, ordinal, offset),
  FOREIGN KEY (principal, profile, id, ordinal) REFERENCES saved_branch_records(principal, profile, id, ordinal)
) WITHOUT ROWID, STRICT;
