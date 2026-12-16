CREATE TABLE compute_targets (
  id TEXT PRIMARY KEY NOT NULL,
  label TEXT NOT NULL,
  provider TEXT NOT NULL,
  config_json TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE target_scope_grants (
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('program', 'project', 'other')),
  scope_id TEXT NOT NULL,
  target_id TEXT NOT NULL REFERENCES compute_targets(id) ON DELETE CASCADE,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY(scope_kind, scope_id, target_id)
) STRICT;
