-- SPDX-License-Identifier: LGPL-3.0-only
CREATE INDEX IF NOT EXISTS permission_activity_family_activity
  ON permission_activity_family(activity, session);
