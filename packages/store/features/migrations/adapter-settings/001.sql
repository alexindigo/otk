-- SPDX-License-Identifier: LGPL-3.0-only
CREATE TABLE adapter_settings (
  kind TEXT PRIMARY KEY NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  changed INTEGER NOT NULL
) WITHOUT ROWID;
