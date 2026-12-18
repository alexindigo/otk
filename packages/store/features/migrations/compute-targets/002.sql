ALTER TABLE compute_targets
  ADD COLUMN mode TEXT NOT NULL DEFAULT 'static' CHECK(mode IN ('static', 'pool'));

UPDATE compute_targets
SET mode = 'pool'
WHERE json_extract(config_json, '$.__otkMode') = 'pool';

CREATE TABLE compute_targets_installation (
  id TEXT PRIMARY KEY NOT NULL
) STRICT;
CREATE UNIQUE INDEX compute_targets_one_installation
  ON compute_targets_installation((1));

CREATE TABLE compute_target_instances (
  id TEXT PRIMARY KEY NOT NULL,
  pool_id TEXT NOT NULL REFERENCES compute_targets(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL,
  external_ref TEXT,
  state TEXT NOT NULL CHECK(state IN ('creating', 'ready', 'destroying', 'failed')),
  owner_scope_kind TEXT NOT NULL CHECK(owner_scope_kind IN ('program', 'project', 'other')),
  owner_scope_id TEXT NOT NULL,
  label TEXT NOT NULL,
  config_json TEXT NOT NULL,
  destroy_meta_json TEXT NOT NULL,
  ttl_expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(provider, external_ref)
) STRICT;

CREATE INDEX compute_target_instances_pool
  ON compute_target_instances(pool_id);

CREATE INDEX compute_target_instances_owner
  ON compute_target_instances(owner_scope_kind, owner_scope_id);

CREATE INDEX compute_target_instances_ttl
  ON compute_target_instances(state, ttl_expires_at);
