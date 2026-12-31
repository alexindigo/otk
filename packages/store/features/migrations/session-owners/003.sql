-- SPDX-License-Identifier: LGPL-3.0-only
CREATE INDEX IF NOT EXISTS session_owners_instance_seen
  ON session_owners(instance_id, first_seen, session_id);
