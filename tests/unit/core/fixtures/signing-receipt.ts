// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestRecord } from "@otk/store";
import type { DurableRequestRepository } from "../../../../core/requests/durable-repository.ts";

export async function admitSigningChange(
  requests: DurableRequestRepository,
  method: string,
  intent = method,
): Promise<RequestRecord> {
  const record: RequestRecord = {
    principal: "user",
    client_id: "client",
    intent_key: intent,
    window_id: "window",
    method,
    fingerprint: "a".repeat(64),
    execution: "local",
    state: "queued",
    seq: 1,
    accepted_at: 1,
    updated_at: 1,
    retention_until: 2 ** 48,
    dispatched_at: null,
    owner_run: null,
    scope_session: null,
    scope_directory: null,
    scope_resource: "signing",
    progress_code: null,
    progress_completed: null,
    progress_total: null,
    receipt_kind: null,
    receipt_json: null,
    error_code: null,
    error_retry: null,
    error_field: null,
    diagnostic_id: null,
  };
  const { record: admitted } = await requests.admit(record, {
    id: record.window_id,
    expires_at: record.retention_until,
  });
  return await requests.transition(admitted, admitted.seq, {
    state: "running",
  });
}
