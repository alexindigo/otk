-- SPDX-License-Identifier: LGPL-3.0-only
-- Cross-session LRU index for bounded held transcript retention (O(1) migration).
CREATE TABLE IF NOT EXISTS held_transcript_sessions (
  instance_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  touched_at INTEGER NOT NULL,
  PRIMARY KEY (instance_id, session_id)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS held_transcript_sessions_lru
  ON held_transcript_sessions(touched_at, instance_id, session_id);
