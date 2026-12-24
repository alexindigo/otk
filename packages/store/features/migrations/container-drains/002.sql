-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE container_drain_sessions_v2 (
  drain_id TEXT NOT NULL REFERENCES container_drains(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'imported', 'transferred', 'blocked', 'failed')),
  witness_count INTEGER,
  witness_last_id TEXT,
  witness_updated INTEGER,
  witness_children TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  updated INTEGER NOT NULL,
  PRIMARY KEY (drain_id, session_id)
) STRICT;

INSERT INTO container_drain_sessions_v2 (
  drain_id, session_id, state, witness_count, witness_last_id,
  witness_updated, witness_children, attempts, reason, updated
)
SELECT drain_id, session_id, state, witness_count, witness_last_id,
       witness_updated, witness_children, attempts, reason, updated
FROM container_drain_sessions;

DROP TABLE container_drain_sessions;
ALTER TABLE container_drain_sessions_v2 RENAME TO container_drain_sessions;
