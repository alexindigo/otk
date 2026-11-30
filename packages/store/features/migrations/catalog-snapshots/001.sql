-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE catalog_snapshots (
  instance_id TEXT NOT NULL,
  directory TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agents', 'models')),
  payload TEXT NOT NULL,
  PRIMARY KEY (instance_id, directory, kind)
) WITHOUT ROWID;
