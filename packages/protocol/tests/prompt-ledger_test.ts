// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  ledgerDelivered,
  type LedgerFact,
  ledgerFinal,
  ledgerLabel,
  ledgerLocal,
  ledgerRecoverable,
  ledgerRetainsPayload,
  type LedgerState,
  ledgerTransition,
  nativeAhead,
  type WaitReason,
} from "../prompt-ledger.ts";
import { ledgerSelection } from "../prompt-outbox.ts";
import { isPendingInboxMessage } from "../content.ts";

const reasons: WaitReason[] = [
  "disconnected",
  "session-unavailable",
  "activity-unknown",
  "waiting-for-user",
  "earlier-prompt",
  "current-reply",
  "selection-change",
  "branch-check",
  "consent",
];
const states: LedgerState[] = [
  { phase: "admitted" },
  ...reasons.map((reason) => ({ phase: "waiting" as const, reason })),
  { phase: "handed", evidence: "in-flight" },
  { phase: "handed", evidence: "acknowledged" },
  { phase: "accepted", evidence: "native-inbox" },
  { phase: "accepted", evidence: "native-inbox", ahead: ["notification"] },
  { phase: "accepted", evidence: "native-history" },
  { phase: "started", evidence: "native-promotion" },
  { phase: "started", evidence: "native-reply" },
  { phase: "settled", result: "failed", reason: "Refused" },
  { phase: "settled", result: "ok", reason: "Done" },
  { phase: "withdrawn", by: "recall" },
  { phase: "unknown", evidence: "handoff-interrupted" },
  { phase: "unknown", evidence: "no-receipt" },
  { phase: "unknown", evidence: "not-in-history" },
];
const facts: LedgerFact[] = [
  ...reasons.map((reason) => ({ type: "hold" as const, reason })),
  { type: "handoff" },
  { type: "deferred", reason: "selection-change" },
  { type: "ack" },
  { type: "admitted", evidence: "native-inbox" },
  { type: "admitted", evidence: "native-inbox", ahead: ["prompt"] },
  { type: "admitted", evidence: "native-history" },
  { type: "started", evidence: "native-promotion" },
  { type: "started", evidence: "native-reply" },
  { type: "lost", evidence: "no-receipt" },
  { type: "lost", evidence: "not-in-history" },
  { type: "refused", reason: "Invalid model" },
  { type: "absent", reason: "Not found in native." },
  { type: "withdrawn", by: "recall" },
  { type: "withdrawn", by: "native-cancel" },
  { type: "requeue" },
  { type: "stopped", reason: "Stopped before it started." },
];

/** How far delivery has provably progressed. Facts never move it back, except
 * an adapter proving an in-flight operation never reached native. */
function rank(state: LedgerState): number {
  switch (state.phase) {
    case "admitted":
    case "waiting":
      return 0;
    case "handed":
      return state.evidence === "in-flight" ? 1 : 2;
    case "unknown":
      return 2;
    case "accepted":
      return 3;
    default:
      return 4;
  }
}

Deno.test("every reachable non-final state names its reason or evidence", () => {
  for (const state of states) {
    for (const fact of facts) {
      const next = ledgerTransition(state, fact);
      if (next.phase === "withdrawn") continue;
      const label = ledgerLabel(next);
      if (next.phase === "settled" && next.result === "ok") continue;
      assert(label, `${JSON.stringify(next)} has no label`);
      assert(label !== "Queued", "a bare Queued is never a state");
    }
  }
});

Deno.test("final states absorb every fact; facts never regress delivery evidence", () => {
  for (const state of states) {
    for (const fact of facts) {
      const next = ledgerTransition(state, fact);
      if (ledgerFinal(state)) {
        assertEquals(next, state, `${state.phase} + ${fact.type}`);
        continue;
      }
      if (next.phase === "withdrawn" || next.phase === "settled") continue;
      if (fact.type === "deferred") continue;
      assert(
        rank(next) >= rank(state),
        `${JSON.stringify(state)} + ${JSON.stringify(fact)} regressed`,
      );
    }
  }
});

Deno.test("native start needs a handoff; native admission needs a handoff or unknown", () => {
  for (const state of states) {
    const started = ledgerTransition(state, {
      type: "started",
      evidence: "native-reply",
    });
    if (started.phase === "started" && state.phase !== "started") {
      assert(["handed", "accepted", "unknown"].includes(state.phase));
    }
    const admitted = ledgerTransition(state, {
      type: "admitted",
      evidence: "native-inbox",
    });
    if (admitted.phase === "accepted" && state.phase !== "accepted") {
      assert(["handed", "unknown"].includes(state.phase));
    }
  }
});

Deno.test("Recall takes back OTK's own copy and a native pending item, never an in-flight handoff", () => {
  const recall: LedgerFact = { type: "withdrawn", by: "recall" };
  const cancel: LedgerFact = { type: "withdrawn", by: "native-cancel" };
  assertEquals(
    ledgerTransition({ phase: "admitted" }, recall).phase,
    "withdrawn",
  );
  assertEquals(
    ledgerTransition({ phase: "waiting", reason: "current-reply" }, recall)
      .phase,
    "withdrawn",
  );
  const handing: LedgerState = { phase: "handed", evidence: "in-flight" };
  assertEquals(ledgerTransition(handing, recall), handing);
  assertEquals(ledgerTransition(handing, cancel), handing);
  const pending: LedgerState = { phase: "accepted", evidence: "native-inbox" };
  assertEquals(ledgerTransition(pending, recall), pending);
  assertEquals(ledgerTransition(pending, cancel).phase, "withdrawn");
  const started: LedgerState = {
    phase: "started",
    evidence: "native-promotion",
  };
  assertEquals(ledgerTransition(started, cancel), started);
});

Deno.test("a random walk of facts keeps the record honest", () => {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31);
  for (let walk = 0; walk < 500; walk++) {
    let state: LedgerState = { phase: "admitted" };
    for (let step = 0; step < 12; step++) {
      const fact = facts[next() % facts.length];
      const after = ledgerTransition(state, fact);
      if (ledgerFinal(state)) assertEquals(after, state);
      assertEquals(ledgerRetainsPayload(after), !ledgerFinal(after));
      if (ledgerRecoverable(after)) assert(!ledgerLocal(after));
      state = after;
    }
  }
});

Deno.test("delivered means native owns the prompt; withdrawal is the user's", () => {
  const delivered = states.filter(ledgerDelivered).map((state) => state.phase);
  assertEquals(delivered, ["started", "started", "settled"]);
  assertEquals(ledgerDelivered({ phase: "withdrawn", by: "recall" }), false);
  assertEquals(
    ledgerDelivered({ phase: "accepted", evidence: "native-inbox" }),
    false,
  );
});

Deno.test("Stop keeps an unstarted prompt's input, never a started one", () => {
  const stop: LedgerFact = { type: "stopped", reason: "Stopped." };
  const stopped: LedgerState = {
    phase: "settled",
    result: "failed",
    reason: "Stopped.",
  };
  assertEquals(ledgerTransition({ phase: "admitted" }, stop), stopped);
  assertEquals(
    ledgerTransition({ phase: "unknown", evidence: "no-receipt" }, stop),
    stopped,
  );
  assertEquals(
    ledgerTransition({ phase: "accepted", evidence: "native-inbox" }, stop),
    stopped,
  );
  const handing: LedgerState = { phase: "handed", evidence: "in-flight" };
  assertEquals(ledgerTransition(handing, stop), handing);
  const started: LedgerState = { phase: "started", evidence: "native-reply" };
  assertEquals(ledgerTransition(started, stop), started);
});

Deno.test("only an explicit consent releases a consent hold", () => {
  const held: LedgerState = { phase: "waiting", reason: "consent" };
  assertEquals(ledgerTransition(held, { type: "requeue" }), {
    phase: "admitted",
  });
  const other: LedgerState = { phase: "waiting", reason: "current-reply" };
  assertEquals(ledgerTransition(other, { type: "requeue" }), other);
});

Deno.test("the bubble names the native queue position and the V1 limit", () => {
  assertEquals(
    ledgerLabel({
      phase: "accepted",
      evidence: "native-inbox",
      ahead: ["notification", "prompt"],
    }),
    "Waiting in opencode's queue behind notifications and earlier prompts",
  );
  assertEquals(
    ledgerLabel({ phase: "accepted", evidence: "native-inbox" }),
    "Waiting in opencode's queue",
  );
  assertEquals(
    ledgerLabel({ phase: "waiting", reason: "current-reply" }),
    "Sends when the current reply finishes (opencode 1.x can't queue). Recall works until then.",
  );
  assertEquals(
    ledgerLabel(
      { phase: "accepted", evidence: "native-inbox", ahead: ["control"] },
      "steer",
    ),
    "Steering at the next step behind other opencode work",
  );
  assertEquals(
    ledgerLabel(
      { phase: "accepted", evidence: "native-inbox" },
      "steer",
      { idle: true },
    ),
    "Queued while session is idle",
  );
  assertEquals(
    ledgerLabel(
      { phase: "accepted", evidence: "native-inbox", ahead: ["prompt"] },
      "queue",
      { idle: true },
    ),
    "Queued while session is idle behind earlier prompts",
  );
  assertEquals(
    ledgerLabel(
      { phase: "accepted", evidence: "native-history" },
      "steer",
      { idle: true },
    ),
    ledgerLabel({ phase: "accepted", evidence: "native-history" }, "steer"),
  );
  assertEquals(
    isPendingInboxMessage({
      id: "m1",
      sessionID: "s1",
      role: "user",
      inbox: { delivery: "steer" },
      time: { created: 1 },
      parts: [],
    }),
    true,
  );
  assertEquals(
    isPendingInboxMessage({
      id: "m2",
      sessionID: "s1",
      role: "context",
      inbox: { delivery: "queue" },
      time: { created: 1 },
      parts: [],
    }),
    true,
  );
  assertEquals(
    isPendingInboxMessage({
      id: "m3",
      sessionID: "s1",
      role: "context",
      time: { created: 1 },
      parts: [],
    }),
    false,
  );
  assertEquals(
    ledgerLabel({ phase: "started", evidence: "native-reply" }),
    "Started",
  );
});

Deno.test("native position lists what promotes first, with steers ahead of Queue", () => {
  const inbox = [
    { id: "n1", kind: "notification" as const, delivery: "steer" as const },
    { id: "a", kind: "prompt" as const, delivery: "queue" as const },
    { id: "b", kind: "prompt" as const, delivery: "queue" as const },
    { id: "n2", kind: "notification" as const, delivery: "steer" as const },
  ];
  assertEquals(nativeAhead(inbox, "a"), ["notification", "notification"]);
  assertEquals(nativeAhead(inbox, "b"), [
    "notification",
    "prompt",
    "notification",
  ]);
  assertEquals(nativeAhead(inbox, "n1"), []);
  assertEquals(nativeAhead(inbox, "missing"), undefined);
});

Deno.test("a prompt behind an earlier one names that wait, whatever holds the earlier one", () => {
  assertEquals(
    ledgerLabel({ phase: "waiting", reason: "earlier-prompt" }),
    "Waiting for an earlier prompt",
  );
});

Deno.test("absent reconciles only unknown and accepted rows while refused never overwrites accepted", () => {
  const absent: LedgerFact = {
    type: "absent",
    reason: "Not found in native.",
  };
  const failed: LedgerState = {
    phase: "settled",
    result: "failed",
    reason: "Not found in native.",
  };
  for (
    const state of [
      { phase: "unknown", evidence: "no-receipt" },
      { phase: "unknown", evidence: "handoff-interrupted" },
      { phase: "unknown", evidence: "not-in-history" },
      { phase: "accepted", evidence: "native-inbox" },
      { phase: "accepted", evidence: "native-inbox", ahead: ["prompt"] },
      { phase: "accepted", evidence: "native-history" },
    ] as const
  ) {
    assertEquals(ledgerTransition(state, absent), failed);
  }
  for (
    const state of [
      { phase: "admitted" },
      { phase: "waiting", reason: "current-reply" },
      { phase: "handed", evidence: "in-flight" },
      { phase: "handed", evidence: "acknowledged" },
      { phase: "started", evidence: "native-promotion" },
      { phase: "started", evidence: "native-reply" },
      { phase: "withdrawn", by: "recall" },
      { phase: "withdrawn", by: "native-cancel" },
      { phase: "settled", result: "ok", reason: "Done" },
    ] as const
  ) {
    assertEquals(ledgerTransition(state, absent), state);
  }
  const refused: LedgerFact = { type: "refused", reason: "Invalid model" };
  for (
    const accepted of [
      { phase: "accepted", evidence: "native-inbox" },
      { phase: "accepted", evidence: "native-history" },
    ] as const
  ) {
    assertEquals(ledgerTransition(accepted, refused), accepted);
  }
});

Deno.test("2.345: a ledger record projects only a Send's edited selection", () => {
  const model = { provider: "live-provider", model: "live" };
  const prompt = {
    sessionID: "s",
    messageID: "m",
    mode: "normal" as const,
    parts: [],
    agent: "build",
    model,
    variant: "high",
  };
  assertEquals(ledgerSelection(prompt), undefined);
  assertEquals(ledgerSelection({ ...prompt, selectionEdits: [] }), undefined);
  assertEquals(
    ledgerSelection({ ...prompt, selectionEdits: ["model", "variant"] }),
    { model, variant: "high", selectionEdits: ["model", "variant"] },
  );
  // An explicit Default carries no value, only its edit.
  assertEquals(
    ledgerSelection({
      ...prompt,
      variant: undefined,
      selectionEdits: ["variant"],
    }),
    { selectionEdits: ["variant"] },
  );
  assertEquals(
    ledgerSelection(
      {
        kind: "shell",
        sessionID: "s",
        messageID: "m",
        command: "ls",
      } as Parameters<typeof ledgerSelection>[0],
    ),
    undefined,
  );
  assertEquals(ledgerSelection(undefined), undefined);
});
