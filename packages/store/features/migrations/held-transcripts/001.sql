-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE held_transcript_messages (
  instance_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (instance_id, session_id, message_id)
) WITHOUT ROWID;

CREATE TABLE held_transcript_tombstones (
  instance_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  PRIMARY KEY (instance_id, session_id)
) WITHOUT ROWID;
