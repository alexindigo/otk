// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { OperationFailure } from "@otk/protocol";
import { retainedOutboxRejection } from "../../../../core/features/prompt-ledger/ledger.ts";
import { hostedFailure } from "../../../../core/reports/contract-failure.ts";

Deno.test("a hosted prompt refusal links the outbox entry to the retained transcript record", () => {
  const reason = "The chosen model is unavailable.";
  const record = {
    messageID: "request:failure:fixture",
    label: "Not sent - see the error above",
  };
  const failure = hostedFailure({
    outcome: "rejected",
    code: "native.rejected",
    text: reason,
    diagnosticID: "fixture",
    facts: { record },
  });
  assert(failure instanceof OperationFailure);
  assertEquals(retainedOutboxRejection(failure), {
    code: "native.rejected",
    diagnosticID: "fixture",
    retry: "none",
    facts: { action: "session.prompt", reason, record, outcome: "rejected" },
  });
});
