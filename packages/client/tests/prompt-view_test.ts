// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  isAnimatingPromptView,
  isUncommittedPromptView,
  promptView,
} from "@otk/client";
import type { LedgerState, WaitReason } from "@otk/protocol";
import { recallLimit } from "../prompt-view.ts";

Deno.test("Recall remains available during browser-held send and recallable ledger handoff", () => {
  assertEquals(
    promptView({ text: "held", local: { phase: "sending" } }).actions.recall
      .enabled,
    true,
  );
  assertEquals(
    promptView({ text: "held", local: { phase: "sending" }, acting: true })
      .actions.recall.enabled,
    false,
  );
  assertEquals(
    recallLimit({ phase: "handed", evidence: "in-flight" }, true),
    undefined,
  );
  const view = promptView({
    text: "held",
    local: { phase: "sending" },
    ledger: {
      messageID: "held",
      state: { phase: "handed", evidence: "in-flight" },
      createdAt: 1,
      intent: "queue",
      parts: [],
      recallable: true,
    },
  });
  assertEquals(view.actions.recall.enabled, true);
  assertEquals(view.label === "Sending to OTK", false);
});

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

Deno.test("prompt animation follows delivery work, not retained custody", () => {
  const history = promptView({ text: "Saved prompt" });
  assertEquals(isAnimatingPromptView(undefined), false);
  assertEquals(isAnimatingPromptView(history), false);
  assertEquals(isAnimatingPromptView({ ...history, unsettled: true }), true);
  assertEquals(isAnimatingPromptView({ ...history, waiting: true }), true);
  assertEquals(
    isAnimatingPromptView({ ...history, waiting: true, paused: true }),
    false,
  );
  assertEquals(
    isAnimatingPromptView({ ...history, sendState: "failed" }),
    false,
  );
  assertEquals(
    isAnimatingPromptView({ ...history, sendState: "pending" }),
    false,
  );
});

Deno.test("local unsent, sending and recalling prompts remain uncommitted", () => {
  for (const phase of ["not-sent", "sending", "recalling"] as const) {
    const view = promptView({ text: "Prompt", local: { phase } });
    assertEquals(
      isUncommittedPromptView(view),
      true,
      phase,
    );
    assert(view.label || view.notice, phase);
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
    assert(view.label || view.notice, JSON.stringify(state));
    assertEquals(
      view.sendState,
      state.phase === "unknown" || state.phase === "settled"
        ? "failed"
        : "pending",
      JSON.stringify(state),
    );
  }
});

Deno.test("started, finished and withdrawn ledger prompts clear uncommitted paint and label", () => {
  const states: LedgerState[] = [
    { phase: "started", evidence: "native-promotion" },
    { phase: "started", evidence: "native-reply" },
    { phase: "started", evidence: "adapter-completed" },
    { phase: "started", evidence: "before-upgrade" },
    { phase: "settled", result: "ok", reason: "Done" },
    { phase: "withdrawn", by: "recall" },
    { phase: "withdrawn", by: "discard" },
    { phase: "withdrawn", by: "native-cancel" },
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
    assertEquals(view.sendState, undefined, JSON.stringify(state));
    assertEquals(view.label, undefined, JSON.stringify(state));
    assertEquals(isUncommittedPromptView(view), false, JSON.stringify(state));
  }
});

Deno.test("native inbox paint clears once the prompt becomes committed history", () => {
  const pending = promptView({ text: "Prompt", nativePending: true });
  assert(pending.label);
  assertEquals(
    isUncommittedPromptView(pending),
    true,
  );
  assertEquals(isUncommittedPromptView(promptView({ text: "Prompt" })), false);
});

Deno.test("idle ledger and non-OTK nativePending prompts show paused idle wording, never steering", () => {
  for (const intent of ["queue", "steer"] as const) {
    const idleLedger = promptView({
      text: "Follow up",
      sessionIdle: true,
      nativeInbox: { delivery: intent },
      ledger: {
        messageID: "m_idle",
        state: { phase: "accepted", evidence: "native-inbox" },
        createdAt: 1,
        intent,
        sessionIdle: true,
        parts: [{ kind: "text", text: "Follow up" }],
      },
    });
    assertEquals(idleLedger.label, "Queued while session is idle");
    assertEquals(idleLedger.paused, true);
    assertEquals(idleLedger.waiting, true);
    assertEquals(idleLedger.unsettled, false);
    assert(!idleLedger.label?.includes("Steering"));
  }

  const idleExternal = promptView({
    text: "External steer",
    nativePending: true,
    sessionIdle: true,
    nativeInbox: { delivery: "steer" },
  });
  assertEquals(idleExternal.label, "Queued while session is idle");
  assertEquals(idleExternal.paused, true);
  assertEquals(idleExternal.waiting, true);
  assertEquals(idleExternal.unsettled, false);

  const busyExternal = promptView({
    text: "External steer busy",
    nativePending: true,
    sessionIdle: false,
    nativeInbox: { delivery: "steer" },
  });
  assertEquals(busyExternal.label, "Steering at the next step");
  assertEquals(busyExternal.paused, undefined);
});
