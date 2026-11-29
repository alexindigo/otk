-- SPDX-License-Identifier: LGPL-3.0-only
ALTER TABLE permission_project RENAME TO permission_project_v3;
CREATE TABLE permission_project (
  instance TEXT NOT NULL,
  project TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  PRIMARY KEY(instance,project)
);
INSERT INTO permission_project (instance,project,enabled)
SELECT 'host',project,enabled FROM permission_project_v3;
DROP TABLE permission_project_v3;
