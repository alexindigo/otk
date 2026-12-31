-- SPDX-License-Identifier: LGPL-3.0-only
CREATE INDEX IF NOT EXISTS request_receipts_active_principal
  ON request_receipts(principal, execution)
  WHERE state IN ('queued', 'running', 'waiting', 'reconciling');
CREATE INDEX IF NOT EXISTS request_receipts_scope_conflict
  ON request_receipts(principal, scope_session, scope_resource);
