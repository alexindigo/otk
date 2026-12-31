-- SPDX-License-Identifier: LGPL-3.0-only
CREATE INDEX IF NOT EXISTS request_receipts_active_session
  ON request_receipts(scope_session)
  WHERE state IN ('queued', 'running', 'waiting', 'reconciling');
CREATE INDEX IF NOT EXISTS request_receipts_window
  ON request_receipts(window_id);
