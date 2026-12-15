-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE container_drains (
  id TEXT PRIMARY KEY,
  source_instance TEXT NOT NULL,
  target_instance TEXT,
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('program', 'project', 'other')),
  scope_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'active', 'completed', 'cancelled', 'failed')),
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  error TEXT
) STRICT;

CREATE UNIQUE INDEX container_drains_live_source
  ON container_drains(source_instance)
  WHERE state IN ('starting', 'active');

CREATE UNIQUE INDEX container_drains_live_target
  ON container_drains(target_instance)
  WHERE target_instance IS NOT NULL AND state IN ('starting', 'active');

CREATE TABLE container_drain_sessions (
  drain_id TEXT NOT NULL REFERENCES container_drains(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('imported', 'transferred', 'blocked', 'failed')),
  witness_count INTEGER,
  witness_last_id TEXT,
  witness_updated INTEGER,
  witness_children TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  updated INTEGER NOT NULL,
  PRIMARY KEY (drain_id, session_id)
) STRICT;
