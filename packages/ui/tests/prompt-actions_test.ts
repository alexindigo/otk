// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { promptView } from "@otk/client";
import { inlinePromptActions } from "../features/prompt-actions.ts";

Deno.test("a prompt's notice offers its enabled choices; Edit only when the draft is not recoverable", () => {
  const item = {
    messageID: "a",
    createdAt: 1,
    intent: "queue" as const,
    parts: [],
  };
  assertEquals(
    inlinePromptActions(promptView({
      text: "t",
      ledger: {
        ...item,
        state: { phase: "waiting", reason: "consent" },
        consentBoundary: "b",
        recallable: true,
      },
    })),
    ["sendAnyway", "recall"],
  );
  assertEquals(
    inlinePromptActions(promptView({
      text: "t",
      ledger: {
        ...item,
        state: { phase: "unknown", evidence: "not-in-history" },
        resendable: true,
        recallable: true,
      },
    })),
    ["sendAgain", "recoverDraft"],
  );
  assertEquals(
    inlinePromptActions(promptView({
      text: "t",
      ledger: {
        ...item,
        state: { phase: "unknown", evidence: "no-receipt" },
        checkable: true,
      },
    })),
    ["checkSend", "recoverDraft"],
  );
  assertEquals(
    inlinePromptActions(
      promptView({ text: "t", local: { phase: "not-sent" } }),
    ),
    ["sendAgain", "recall"],
  );
});
