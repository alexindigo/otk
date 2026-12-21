CREATE TABLE signing_sources (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK(kind = 'agent-socket'),
  path TEXT NOT NULL,
  label TEXT NOT NULL
) STRICT;

CREATE TABLE signing_keys (
  fingerprint TEXT PRIMARY KEY NOT NULL,
  public_key BLOB NOT NULL,
  label TEXT NOT NULL,
  source_id TEXT NOT NULL REFERENCES signing_sources(id),
  volunteered INTEGER NOT NULL CHECK(volunteered IN (0, 1)),
  updated INTEGER NOT NULL
) STRICT;

CREATE TABLE signing_installation (
  id TEXT PRIMARY KEY NOT NULL
) STRICT;
CREATE UNIQUE INDEX signing_one_installation ON signing_installation((1));

CREATE TABLE signing_policy (
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('project', 'program', 'default')),
  scope_id TEXT NOT NULL,
  holder_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY(scope_kind, scope_id),
  CHECK((scope_kind = 'default') = (scope_id = ''))
) STRICT;
