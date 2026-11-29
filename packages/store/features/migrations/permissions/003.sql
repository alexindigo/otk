-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE permission_ask (session TEXT PRIMARY KEY);
CREATE TABLE permission_project (
  project TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
);
-- NULL means no deciding rule was recorded. Leave existing activity untouched;
-- in particular, its legacy owner does not backfill the optional rule.
ALTER TABLE permission_activity ADD COLUMN rule TEXT;
