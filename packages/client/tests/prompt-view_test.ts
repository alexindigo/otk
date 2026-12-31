// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { isUncommittedPromptView, promptView } from "@otk/client";
import type { LedgerState, WaitReason } from "@otk/protocol";

Deno.test("uncommitted prompt paint follows each independent delivery signal", () => {
  const history = promptView({ text: "Saved prompt" });
  assertEquals(isUncommittedPromptView(undefined), false);
  assertEquals(isUncommittedPromptView(history), false);
  assertEquals(isUncommittedPromptView({ ...history, unsettled: true }), true);
  assertEquals(isUncommittedPromptView({ ...history, waiting: true }), true);
  for (const sendState of ["pending", "failed"] as const) {
    assertEquals(isUncommittedPromptView({ ...history, sendState }), true);
  }
});

Deno.test("local unsent, sending and recalling prompts remain uncommitted", () => {
  for (const phase of ["not-sent", "sending", "recalling"] as const) {
    assertEquals(
      isUncommittedPromptView(promptView({ text: "Prompt", local: { phase } })),
      true,
      phase,
    );
  }
});

Deno.test("ledger-held, handed, queued, unknown and refused prompts remain uncommitted", () => {
  const reasons: WaitReason[] = [
    "disconnected",
    "session-unavailable",
    "activity-unknown",
    "waiting-for-user",
    "earlier-prompt",
    "shell-running",
    "current-reply",
    "selection-change",
    "branch-check",
    "session-operation",
    "consent",
  ];
  const states: LedgerState[] = [
    { phase: "admitted" },
    ...reasons.map((reason) => ({ phase: "waiting" as const, reason })),
    { phase: "handed", evidence: "in-flight" },
    { phase: "handed", evidence: "acknowledged" },
    { phase: "accepted", evidence: "native-inbox" },
    { phase: "accepted", evidence: "native-history" },
    { phase: "unknown", evidence: "handoff-interrupted" },
    { phase: "unknown", evidence: "no-receipt" },
    { phase: "unknown", evidence: "not-in-history" },
    { phase: "settled", result: "failed", reason: "Delivery refused" },
  ];
  for (const state of states) {
    const view = promptView({
      text: "Prompt",
      ledger: {
        messageID: "prompt",
        state,
        createdAt: 1,
        intent: "queue",
        parts: [{ kind: "text", text: "Prompt" }],
      },
    });
    assertEquals(isUncommittedPromptView(view), true, JSON.stringify(state));
  }
});

Deno.test("native inbox paint clears once the prompt becomes committed history", () => {
  assertEquals(
    isUncommittedPromptView(
      promptView({ text: "Prompt", nativePending: true }),
    ),
    true,
  );
  assertEquals(isUncommittedPromptView(promptView({ text: "Prompt" })), false);
});
