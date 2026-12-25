// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { canonicalRequest, type ReceiptData } from "@otk/protocol";
import { parseReplyCustody } from "../../../core/features/reply-custody.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";
import { claimPendingReply } from "../../../core/requests/pending-reply-fence.ts";

function encodeReceiptFields(receipt: ReceiptData) {
  const encoded: { kind: string; value: unknown } = receipt;
  return {
    receipt_kind: encoded.kind,
    receipt_json: canonicalRequest(encoded.value),
  };
}

const identity = {
  requestID: "que_1",
  sessionID: "opcv1-ses_test",
  directory: "/native/ask",
  workspaceID: "workspace",
  tool: { messageID: "msg_exact", callID: "call_exact" },
};

Deno.test("reply custody allowlists only the native route, exact source, and submitted input", () => {
  const witness = {
    method: "question.reply",
    instance: "secondary",
    identity: {
      ...identity,
      tool: { ...identity.tool, time: 5 },
      staleBrowserHandle: "not an identity",
    },
    answers: [["exact answer"], ["one", "two"]],
    arbitraryRPCParams: { prompt: "not custody" },
  };
  assertEquals(parseReplyCustody(witness), {
    method: "question.reply",
    instance: "secondary",
    identity,
    answers: witness.answers,
  });
  assertEquals(
    parseReplyCustody({ ...witness, method: "question.reject", resend: true }),
    {
      method: "question.reject",
      instance: "secondary",
      identity,
      resend: true,
    },
  );
  assertEquals(
    parseReplyCustody({
      ...witness,
      method: "permission.reply",
      optionId: "reject",
      message: "exact reason",
    }),
    {
      method: "permission.reply",
      instance: "secondary",
      identity,
      optionId: "reject",
      message: "exact reason",
    },
  );
  assertEquals(
    parseReplyCustody({
      ...witness,
      method: "form.reply",
      answer: { choice: "A", tags: ["x"] },
    }),
    {
      method: "form.reply",
      instance: "secondary",
      identity,
      answer: { choice: "A", tags: ["x"] },
    },
  );
  assertEquals(
    parseReplyCustody({
      ...witness,
      method: "form.cancel",
      message: "not now",
      resend: true,
    }),
    {
      method: "form.cancel",
      instance: "secondary",
      identity,
      message: "not now",
      resend: true,
    },
  );
  assertThrows(() =>
    parseReplyCustody({ ...witness, method: "form.reply", answer: "bad" })
  );
  assertThrows(() => parseReplyCustody({ ...witness, answers: [[null]] }));
  assertThrows(() => parseReplyCustody({ ...witness, resend: false }));
  assertThrows(() =>
    parseReplyCustody({ ...witness, method: "shell.terminate" })
  );
});

Deno.test("restart claims only an exact unclaimed custody receipt and stamps first dispatch", function exactReplyFence() {
  const witness = {
    method: "question.reply" as const,
    instance: "secondary",
    identity,
    answers: [["exact answer"]],
  };
  const record = {
    ...encodeReceiptFields({ kind: "pending-reply-custody", value: witness }),
    execution: "native" as const,
    method: witness.method,
    scope_session: identity.sessionID,
    scope_instance: witness.instance,
    dispatched_at: null,
  };
  const claimed = claimPendingReply(record, witness, "next-run", 123);
  assertEquals(claimed, {
    ...encodeReceiptFields({
      kind: "pending-reply-custody",
      value: { ...witness, resend: true },
    }),
    owner_run: "next-run",
    dispatched_at: 123,
  });
  assertEquals(
    claimPendingReply(
      { ...record, dispatched_at: 12 },
      witness,
      "next-run",
      123,
    ),
    {
      ...claimed,
      dispatched_at: 12,
    },
  );
  assertThrows(
    () =>
      claimPendingReply({ ...record, ...claimed }, witness, "next-run", 123),
    ExecutionFailure,
  );
  assertThrows(
    () =>
      claimPendingReply(
        record,
        { ...witness, answers: [["different answer"]] },
        "next-run",
        123,
      ),
    ExecutionFailure,
  );
  assertThrows(
    () =>
      claimPendingReply(
        { ...record, scope_instance: "other" },
        witness,
        "next-run",
        123,
      ),
    ExecutionFailure,
  );
});
