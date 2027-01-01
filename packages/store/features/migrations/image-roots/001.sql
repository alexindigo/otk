-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE image_root_grants (
  scope_kind TEXT NOT NULL CHECK(scope_kind IN ('session', 'project', 'program', 'all')),
  scope_id TEXT NOT NULL,
  path TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY(scope_kind, scope_id, path)
) STRICT;

CREATE INDEX image_root_grants_scope
  ON image_root_grants(scope_kind, scope_id);
