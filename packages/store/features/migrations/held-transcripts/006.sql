-- SPDX-License-Identifier: LGPL-3.0-only
-- Durable cursor for the one-time drain of pre-v5 message rows that have no
-- session row. Seeded only when messages exist (O(1) probe, no scan); fresh
-- databases never get the row. The drain deletes it when it finishes.
CREATE TABLE held_transcript_legacy_drain (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  instance_id TEXT,
  session_id TEXT
);

INSERT INTO held_transcript_legacy_drain (id, instance_id, session_id)
SELECT 1, NULL, NULL
WHERE EXISTS (SELECT 1 FROM held_transcript_messages);
