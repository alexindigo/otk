CREATE TABLE plugin_policy (
  source TEXT NOT NULL CHECK (source IN ('builtin', 'user')),
  plugin_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  approved_digest TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source, plugin_id)
) WITHOUT ROWID;

CREATE TABLE plugin_control_state (
  source TEXT NOT NULL CHECK (source IN ('builtin', 'user')),
  plugin_id TEXT NOT NULL,
  control_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  baseline_terminal INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source, plugin_id, control_id, session_id)
) WITHOUT ROWID;
CREATE INDEX plugin_control_session ON plugin_control_state(session_id);

CREATE TABLE plugin_effects (
  source TEXT NOT NULL CHECK (source IN ('builtin', 'user')),
  plugin_id TEXT NOT NULL,
  plugin_id_control TEXT NOT NULL,
  session_id TEXT NOT NULL,
  occurrence_key TEXT NOT NULL,
  message_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('admitted', 'delivered', 'withdrawn', 'failed', 'unknown')),
  proposed_at INTEGER NOT NULL,
  settled_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source, plugin_id, session_id, occurrence_key)
) WITHOUT ROWID;
CREATE UNIQUE INDEX plugin_effect_message ON plugin_effects(message_id);
