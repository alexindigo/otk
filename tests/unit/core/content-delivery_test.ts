// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  type AssistantMessage,
  type ContentHeadFrame,
  type ContentOp,
  type ContextMessage,
  type Part,
  PROTOCOL_VERSION,
  type RpcResult,
  type ServerFrame,
  type UserMessage,
} from "@otk/protocol";
import { OtkDb, Prefs, prefsMigrations, requestsMigrations } from "@otk/store";
import {
  ARMED_ORDERED_MIN_BYTES,
  ARMED_ORDERED_MIN_OPS,
  armedDeliveryLimits,
  BackgroundContentPolicy,
  canCompactUnclockedOrdered,
  classifyContentDelivery,
  classifyResumeDelivery,
  classifySettlementAgainstWindow,
  collapseBridgedContentEvents,
  CollapsedPartCache,
  collapseLiveContentEvent,
  Connections,
  contentEventMessageID,
  DEFAULT_SETTLED_WATERMARK_TTL_MS,
  formatContentDeliveryReason,
  IndexStore,
  invalidateStaleCollapsedParts,
  isFallbackTerminalAssistantOp,
  isHistoricalOrForeignAssistantOp,
  isPromptAdmissionMethod,
  isPromptContinuationMethod,
  isTurnSettlementContentOp,
  lastDeltaMessageID,
  MAX_SETTLED_TURN_IDS,
  prefsOptions,
  PromptResponseRegistry,
  registerSessions,
  resolveDeliveryTier,
  resolveOrderedLaneBytes,
  resolveOrderedLaneOps,
  RpcRegistry,
  selectGapBridgeEvents,
  SessionContentJournal,
  settlementEventTimestamp,
  shouldHoldArmedSubscription,
  shouldResumeSettledResponse,
  shouldRetireArmedWindowOnIdle,
} from "../../../core/mod.ts";
import {
  ConnectionOutbox,
  findCompactOrderedIndex,
} from "../../../core/ws/outbox.ts";
import { requestServices } from "../../support/core-request-services.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../support/message-pages.ts";
import { fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

function userMessage(id: string, sessionID = "tstv1-a"): UserMessage {
  return {
    id,
    sessionID,
    role: "user",
    time: { created: 10 },
    parts: [],
  };
}

function assistantMessage(
  id: string,
  options: {
    sessionID?: string;
    terminal?: boolean;
    created?: number;
    completed?: number;
    replyTo?: string;
    runStatus?: AssistantMessage["runStatus"];
    parts?: Part[];
  } = {},
): AssistantMessage {
  return {
    id,
    sessionID: options.sessionID ?? "tstv1-a",
    role: "assistant",
    ...(options.terminal ? { terminal: true } : {}),
    ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    ...(options.runStatus ? { runStatus: options.runStatus } : {}),
    time: {
      created: options.created ?? Date.now(),
      ...(options.completed !== undefined
        ? { completed: options.completed }
        : {}),
    },
    agent: "build",
    model: { provider: "test", model: "test" },
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    cost: 0,
    interrupted: false,
    parts: options.parts ?? [],
  };
}

function contextDoneMessage(
  id: string,
  turnID: string,
  state: "done" | "failed" = "done",
  sessionID = "tstv1-a",
  at = Date.now(),
): ContextMessage {
  return {
    id,
    sessionID,
    role: "context",
    replyTo: turnID,
    time: { created: at },
    parts: [],
    runStatus: state === "failed"
      ? { turnID, at, state: "failed", cause: "boom" }
      : { turnID, at, state: "done" },
  };
}

function bulkyBashToolPart(
  partID: string,
  output: string,
  status: "completed" | "running" = "completed",
): Extract<Part, { kind: "tool" }> {
  return {
    kind: "tool",
    id: partID,
    call: {
      tool: "bash",
      callID: `call-${partID}`,
      status,
      command: "deno test",
      description: "Run tests",
      output,
      time: { start: 1, ...(status === "completed" ? { end: 2 } : {}) },
    },
  };
}

function textPartUpsert(messageID: string, text = "hello"): ContentOp {
  return {
    op: "part.upsert",
    messageID,
    part: {
      kind: "text",
      id: `${messageID}-p1`,
      blocks: [{ b: "paragraph", inline: [{ i: "text", text }] }],
      synthetic: false,
    },
  };
}

function partBlocks(messageID: string, text = "delta"): ContentOp {
  return {
    op: "part.blocks",
    messageID,
    partID: `${messageID}-p1`,
    from: 0,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text }] }],
    stream: { epoch: "e1", generation: 1, version: 1, mode: "appendable" },
    baseVersion: 0,
  };
}

Deno.test("settlementEventTimestamp prefers valid run time and rejects invalid timestamps", () => {
  assertEquals(
    settlementEventTimestamp({ op: "session.error", error: "failed" }),
    undefined,
  );
  assertEquals(settlementEventTimestamp(textPartUpsert("a")), undefined);
  assertEquals(
    settlementEventTimestamp({
      op: "message.upsert",
      message: userMessage("u"),
    }),
    undefined,
  );
  for (const at of [0, -1, NaN, Infinity]) {
    const message = contextDoneMessage("ctx", "u", "done", "s", at);
    message.time.created = 42;
    assertEquals(
      settlementEventTimestamp({ op: "message.upsert", message }),
      42,
    );
    message.time.created = at;
    assertEquals(
      settlementEventTimestamp({ op: "message.upsert", message }),
      undefined,
    );
  }
  const message = contextDoneMessage("ctx", "u", "done", "s", 50);
  message.time.created = 40;
  assertEquals(settlementEventTimestamp({ op: "message.upsert", message }), 50);
});

Deno.test("classifySettlementAgainstWindow orders settled, matching, queued, historical and foreign turns", () => {
  const window = {
    turnArmedAt: 2000,
    knownPromptIDs: new Set(["u2"]),
    settledTurnIDs: new Set(["u1", "u2"]),
    queuedTurns: 1,
  };
  const done = (turn: string, at = 2100): ContentOp => ({
    op: "message.upsert",
    message: contextDoneMessage("ctx", turn, "done", "s", at),
  });
  assertEquals(
    classifySettlementAgainstWindow(window, {
      op: "session.error",
      error: "bad",
    }),
    "unattributed",
  );
  assertEquals(
    classifySettlementAgainstWindow(window, done("u2")),
    "ignore-historical",
  );
  window.settledTurnIDs.delete("u2");
  assertEquals(
    classifySettlementAgainstWindow(window, done("u2", 1990)),
    "match",
  );
  assertEquals(
    classifySettlementAgainstWindow(window, done("prior", 1990)),
    "prior-active-turn",
  );
  window.queuedTurns = 0;
  assertEquals(
    classifySettlementAgainstWindow(window, done("prior", 1990)),
    "ignore-historical",
  );
  assertEquals(
    classifySettlementAgainstWindow(window, done("prior")),
    "ignore-foreign",
  );
  assertEquals(
    classifySettlementAgainstWindow(window, done("u1")),
    "ignore-historical",
  );
  window.knownPromptIDs.clear();
  assertEquals(
    classifySettlementAgainstWindow(window, done("prior")),
    "unattributed",
  );
  assertEquals(
    classifySettlementAgainstWindow(window, textPartUpsert("a")),
    "unattributed",
  );
});

Deno.test("isHistoricalOrForeignAssistantOp preserves in-progress continuations and queued prior assistants", () => {
  const window = {
    turnArmedAt: 5000,
    knownPromptIDs: new Set(["u2"]),
    settledTurnIDs: new Set(["settled"]),
    queuedTurns: 0,
    continuationOnly: false,
  };
  const assistant = (replyTo?: string, completed?: number): ContentOp => ({
    op: "message.upsert",
    message: assistantMessage("a", { replyTo, created: 1010, completed }),
  });
  assertEquals(
    isHistoricalOrForeignAssistantOp(window, textPartUpsert("a")),
    false,
  );
  assertEquals(
    isHistoricalOrForeignAssistantOp(window, {
      op: "message.upsert",
      message: userMessage("u"),
    }),
    false,
  );
  assertEquals(
    isHistoricalOrForeignAssistantOp(window, assistant("settled")),
    true,
  );
  assertEquals(
    isHistoricalOrForeignAssistantOp(window, assistant("u2", 900)),
    false,
  );
  assertEquals(
    isHistoricalOrForeignAssistantOp(window, assistant(undefined, 900)),
    true,
  );
  for (const completed of [undefined, 0, NaN, Infinity, 5000, 5500]) {
    assertEquals(
      isHistoricalOrForeignAssistantOp(window, assistant(undefined, completed)),
      false,
    );
  }
  assertEquals(
    isHistoricalOrForeignAssistantOp(window, assistant("prior")),
    true,
  );
  window.queuedTurns = 1;
  assertEquals(
    isHistoricalOrForeignAssistantOp(window, assistant("prior")),
    false,
  );
  window.queuedTurns = 0;
  window.continuationOnly = true;
  assertEquals(
    isHistoricalOrForeignAssistantOp(window, assistant("prior")),
    false,
  );
  window.knownPromptIDs.clear();
  assertEquals(
    isHistoricalOrForeignAssistantOp(window, assistant("prior")),
    false,
  );
});

Deno.test("formatContentDeliveryReason explains every observation and deduplicates head causes", () => {
  const format = (
    observation: Parameters<
      typeof formatContentDeliveryReason
    >[0]["observation"],
  ) =>
    formatContentDeliveryReason({
      headRecipients: 0,
      headReasons: [],
      observation,
    });
  assertEquals(format({ action: "none" }), undefined);
  assertEquals(
    format({ action: "retired", reason: "turn-settlement" }),
    "window-retired:turn-settlement",
  );
  assertEquals(
    format({ action: "scheduled-retire", reason: "index-idle" }),
    "window-retire-scheduled:index-idle",
  );
  assertEquals(
    format({ action: "ignored-historical-settlement" }),
    "settlement-ignored:historical",
  );
  assertEquals(
    format({ action: "ignored-foreign-settlement" }),
    "settlement-ignored:foreign-turn",
  );
  assertEquals(
    format({ action: "ignored-historical-assistant" }),
    "assistant-ignored:historical",
  );
  assertEquals(
    format({ action: "consumed-prior-turn" }),
    "prior-turn-consumed",
  );
  for (
    const lastRetireReason of [
      undefined,
      "turn-settlement",
      "index-idle",
    ] as const
  ) {
    assertEquals(
      formatContentDeliveryReason({
        headRecipients: 1,
        headReasons: ["unarmed"],
        lastRetireReason,
        observation: { action: "none" },
      }),
      lastRetireReason ? `unarmed:retired(${lastRetireReason})` : "unarmed",
    );
  }
  assertEquals(
    formatContentDeliveryReason({
      headRecipients: 3,
      headReasons: ["gap-unbridgeable", "outbox-overflow", "gap-unbridgeable"],
      observation: { action: "none" },
    }),
    "armed:gap-unbridgeable,armed:outbox-overflow",
  );
});

Deno.test("delayed prior settlement cannot retire the new turn after both assistants start", () => {
  const registry = new PromptResponseRegistry({ now: () => 2000 });
  registry.arm("s", { promptMessageID: "u2", sessionBusy: true });
  for (const replyTo of ["u1", "u2"]) {
    registry.observeContent("s", {
      op: "message.upsert",
      message: assistantMessage(`a-${replyTo}`, { replyTo, created: 2010 }),
    }, "busy");
  }
  assertEquals(registry.window("s")?.pendingPromptIDs.size, 0);
  assertEquals(registry.window("s")?.queuedTurns, 0);
  assertEquals(
    registry.observeContent("s", {
      op: "message.upsert",
      message: contextDoneMessage("ctx-u1", "u1", "done", "s", 2100),
    }),
    { action: "ignored-foreign-settlement" },
  );
  assertEquals(registry.window("s")?.hasResponseActivity, true);
  assertEquals(registry.window("s")?.observedBusy, true);
  assertEquals(registry.isArmed("s"), true);
  assertEquals(
    registry.observeContent("s", {
      op: "message.upsert",
      message: contextDoneMessage("ctx-u2", "u2", "done", "s", 2200),
    }),
    { action: "retired", reason: "turn-settlement" },
  );
});

Deno.test("fallback terminal assistant without replyTo consumes a queued prior turn", () => {
  const registry = new PromptResponseRegistry({ now: () => 1000 });
  registry.arm("s", { promptMessageID: "u1" });
  registry.arm("s", { promptMessageID: "u2" });
  assertEquals(registry.window("s")?.queuedTurns, 1);
  assertEquals(
    registry.observeContent("s", {
      op: "message.upsert",
      message: assistantMessage("a1", { created: 1010, completed: 1020 }),
    }, "idle"),
    { action: "consumed-prior-turn" },
  );
  assertEquals(registry.window("s")?.queuedTurns, 0);
  assertEquals([...registry.window("s")!.pendingPromptIDs], ["u2"]);
  assertEquals(registry.isArmed("s"), true);
});

Deno.test("settled turn replay cannot double-consume or retire a later known turn", () => {
  const registry = new PromptResponseRegistry({ now: () => 1000 });
  registry.arm("s", { promptMessageID: "u1" });
  registry.arm("s", { promptMessageID: "u2" });
  const prior: ContentOp = {
    op: "message.upsert",
    message: contextDoneMessage("ctx-u1", "u1", "done", "s", 1100),
  };
  assertEquals(registry.observeContent("s", prior), {
    action: "consumed-prior-turn",
  });
  assertEquals(registry.window("s")?.queuedTurns, 0);
  assertEquals([...registry.window("s")!.settledTurnIDs], ["u1"]);
  registry.observeContent("s", {
    op: "message.upsert",
    message: assistantMessage("a2", { replyTo: "u2" }),
  });
  assertEquals(registry.observeContent("s", prior), {
    action: "ignored-historical-settlement",
  });
  assertEquals(registry.window("s")?.hasResponseActivity, true);
  assertEquals(registry.isArmed("s"), true);
  registry.observeContent("s", {
    op: "message.upsert",
    message: contextDoneMessage("ctx-u2", "u2", "done", "s", 1200),
  });
  assertEquals(registry.isArmed("s"), false);
});

Deno.test("settled IDs persist across windows, stay bounded, and clear on explicit lifecycle boundaries", () => {
  const registry = new PromptResponseRegistry({
    now: () => 1000,
    maxEntries: 2,
  });
  for (let i = 0; i <= MAX_SETTLED_TURN_IDS; i++) {
    const turn = `u${i}`;
    registry.arm("s", { promptMessageID: turn });
    registry.observeContent("s", {
      op: "message.upsert",
      message: contextDoneMessage(`ctx-${i}`, turn, "done", "s", 1100),
    });
  }
  registry.arm("s", { continuation: true });
  assertEquals(registry.window("s")?.settledTurnIDs.size, MAX_SETTLED_TURN_IDS);
  assertEquals(registry.window("s")?.settledTurnIDs.has("u0"), false);
  assertEquals(registry.window("s")?.settledTurnIDs.has("u64"), true);
  registry.disarm("s");
  registry.arm("s", { continuation: true });
  assertEquals(registry.window("s")?.settledTurnIDs.size, 0);
  registry.clear();
  for (const s of ["a", "b", "c"]) {
    registry.arm(s, { promptMessageID: "u" });
    registry.observeContent(s, {
      op: "message.upsert",
      message: contextDoneMessage("ctx", "u", "done", s, 1100),
    });
  }
  registry.arm("a", { continuation: true });
  assertEquals(
    registry.window("a")?.settledTurnIDs.size,
    0,
    "oldest settled session is evicted",
  );
  registry.arm("c", { continuation: true });
  assertEquals(registry.window("c")?.settledTurnIDs.has("u"), true);
  registry.observeIndex({
    id: "c",
    deleted: { at: 1000, how: "otk" },
    status: "idle",
  });
  registry.arm("c", { continuation: true });
  assertEquals(registry.window("c")?.settledTurnIDs.size, 0);
  registry.clear();
  registry.arm("b", { continuation: true });
  assertEquals(registry.window("b")?.settledTurnIDs.size, 0);
});

Deno.test("turn fence survives heartbeat, continuation and dedup while new prompts advance it monotonically", () => {
  let now = 1000;
  const registry = new PromptResponseRegistry({ now: () => now });
  registry.arm("s", { promptMessageID: "u1", intentKey: "k1" });
  now = 5000;
  registry.arm("s", { continuation: true });
  registry.arm("s", { intentKey: "k1" });
  registry.observeContent("s", textPartUpsert("a"));
  registry.observeIndex({ id: "s", status: "busy" });
  assertEquals(registry.window("s")?.turnArmedAt, 1000);
  assertEquals(registry.window("s")?.armedAt, 5000);
  registry.arm("s", { promptMessageID: "u2" });
  assertEquals(registry.window("s")?.turnArmedAt, 5000);
  now = 4000;
  registry.arm("s", { promptMessageID: "u3" });
  assertEquals(registry.window("s")?.turnArmedAt, 5000);
});

Deno.test("fresh continuation accepts old-created in-progress assistant but ignores old completed assistant", () => {
  const registry = new PromptResponseRegistry({ now: () => 5000 });
  registry.arm("s", { continuation: true });
  assertEquals(
    registry.observeContent("s", {
      op: "message.upsert",
      message: assistantMessage("old", {
        replyTo: "old",
        created: 800,
        completed: 900,
      }),
    }),
    { action: "ignored-historical-assistant" },
  );
  assertEquals(registry.window("s")?.hasResponseActivity, false);
  assertEquals(
    registry.observeContent("s", {
      op: "message.upsert",
      message: assistantMessage("a1", { replyTo: "u1", created: 1010 }),
    }),
    { action: "none" },
  );
  assertEquals(registry.window("s")?.hasResponseActivity, true);
  registry.observeContent("s", {
    op: "message.upsert",
    message: contextDoneMessage("ctx", "u1", "done", "s", 5500),
  });
  assertEquals(registry.isArmed("s"), false);
});

Deno.test("unsettled pre-arm prior turn consumes queuedTurns once without popping the new prompt", () => {
  const registry = new PromptResponseRegistry({ now: () => 2000 });
  registry.arm("s", { promptMessageID: "u2", sessionBusy: true });
  const event: ContentOp = {
    op: "message.upsert",
    message: contextDoneMessage("ctx-u1", "u1", "done", "s", 1990),
  };
  assertEquals(registry.observeContent("s", event), {
    action: "consumed-prior-turn",
  });
  assertEquals(registry.window("s")?.queuedTurns, 0);
  assertEquals([...registry.window("s")!.pendingPromptIDs], ["u2"]);
  assertEquals(registry.window("s")?.settledTurnIDs.has("u1"), true);
  assertEquals(registry.observeContent("s", event), {
    action: "ignored-historical-settlement",
  });
  assertEquals(registry.isArmed("s"), true);
});

Deno.test("dedup arm registers late prompt identity, cancels retirement, and retains the turn fence", () => {
  let now = 1000;
  const pending: (() => void)[] = [];
  const registry = new PromptResponseRegistry({
    now: () => now,
    scheduleRetire: (run) => pending.push(run),
  });
  registry.arm("s", { intentKey: "k1" });
  registry.observeContent("s", {
    op: "message.upsert",
    message: assistantMessage("a", { created: now, completed: now }),
  }, "idle");
  assertEquals(registry.window("s")?.retiring, true);
  now = 2000;
  registry.arm("s", { intentKey: "k1", promptMessageID: "new" });
  assertEquals(registry.window("s")?.retiring, false);
  assertEquals([...registry.window("s")!.pendingPromptIDs], ["new"]);
  assertEquals(registry.window("s")?.turnArmedAt, 1000);
  pending.forEach((run) => run());
  assertEquals(registry.isArmed("s"), true);
});

Deno.test("retirement reasons are bounded, reset on arm/clear, and delivered to callbacks", () => {
  let now = 1000;
  const retired: string[] = [];
  const registry = new PromptResponseRegistry({
    now: () => now,
    ttlMs: 10,
    maxEntries: 1,
    onRetire: (_id, _settled, reason) => retired.push(reason),
  });
  registry.arm("a");
  registry.arm("b");
  assertEquals(registry.lastRetireReason("a"), "evicted");
  now += 11;
  assertEquals(registry.isArmed("b"), false);
  assertEquals(registry.lastRetireReason("b"), "ttl-expired");
  assertEquals(registry.lastRetireReason("a"), undefined);
  registry.arm("b");
  assertEquals(registry.lastRetireReason("b"), undefined);
  registry.disarm("b");
  assertEquals(registry.lastRetireReason("b"), "disarmed");
  registry.arm("b");
  registry.clear();
  assertEquals(registry.lastRetireReason("b"), undefined);
  assertEquals(retired, ["evicted", "ttl-expired", "disarmed", "cleared"]);
});

Deno.test("BackgroundContentPolicy: live vs metadata tiers and attention bypass", () => {
  const policy = new BackgroundContentPolicy();
  const msgOp: ContentOp = {
    op: "message.upsert",
    message: assistantMessage("m1", { sessionID: "s-bg" }),
  };
  const attentionOp: ContentOp = {
    op: "permission.upsert",
    request: {
      id: "perm-1",
      sessionID: "s-bg",
      kind: "bash",
      title: "Run command",
      patterns: [],
      alwaysPatterns: [],
      options: [],
      detail: { kind: "bash", command: "ls" },
      time: 1,
    },
  };

  // Selected session receives full content.
  assertEquals(policy.classify("s-live", "s-live", msgOp), "full");
  // Unselected background session without an armed prompt receives head only.
  assertEquals(policy.classify("s-bg", "s-live", msgOp), "head");
  // Attention ops are always delivered in full even when unselected.
  assertEquals(policy.classify("s-bg", "s-live", attentionOp), "full");
  assertEquals(
    policy.classify("s-bg", "s-live", {
      op: "question.upsert",
      request: { id: "q1", sessionID: "s-bg", questions: [] },
    }),
    "full",
  );
  assertEquals(
    policy.classify("s-bg", "s-live", {
      op: "form.remove",
      requestID: "f1",
    }),
    "full",
  );
});

Deno.test("BackgroundContentPolicy: multi-step tool-calls turn stays armed through final answer and disarms on canonical turn settlement", () => {
  const policy = new BackgroundContentPolicy();
  policy.noteSelection("s1");
  policy.notePromptSent("s1", "u1");
  // User switches away to s2 immediately after sending prompt on s1.
  policy.noteSelection("s2");
  assertEquals(policy.isArmed("s1"), true);

  // Prompt echo and its parts are delivered in full.
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: userMessage("u1", "s1"),
    }),
    "full",
  );
  assertEquals(policy.classify("s1", "s2", textPartUpsert("u1", "hi")), "full");

  // Step 1: assistant emits tool-calls step that has time.completed set (isAssistantTerminal === true)
  // while the turn is still running -> MUST stay armed!
  assertEquals(
    policy.classify(
      "s1",
      "s2",
      {
        op: "message.upsert",
        message: assistantMessage("a1", {
          sessionID: "s1",
          replyTo: "u1",
          runStatus: { turnID: "u1", at: 25, state: "running" },
        }),
      },
      undefined,
      "busy",
    ),
    "full",
  );
  assertEquals(
    policy.classify(
      "s1",
      "s2",
      {
        op: "message.upsert",
        message: assistantMessage("a1", {
          sessionID: "s1",
          replyTo: "u1",
          completed: 50,
          runStatus: { turnID: "u1", at: 50, state: "running" },
        }),
      },
      undefined,
      "busy",
    ),
    "full",
  );
  assertEquals(policy.isArmed("s1"), true);

  // Step 2: second assistant message (final answer) + trailing part -> ALL delivered full!
  assertEquals(
    policy.classify(
      "s1",
      "s2",
      {
        op: "message.upsert",
        message: assistantMessage("a2", {
          sessionID: "s1",
          replyTo: "u1",
          runStatus: { turnID: "u1", at: 60, state: "running" },
        }),
      },
      undefined,
      "busy",
    ),
    "full",
  );
  assertEquals(policy.classify("s1", "s2", partBlocks("a2", "final")), "full");
  assertEquals(
    policy.classify(
      "s1",
      "s2",
      {
        op: "message.upsert",
        message: assistantMessage("a2", {
          sessionID: "s1",
          replyTo: "u1",
          completed: 90,
          terminal: true,
          runStatus: { turnID: "u1", at: 90, state: "running" },
        }),
      },
      undefined,
      "busy",
    ),
    "full",
  );
  assertEquals(
    policy.classify("s1", "s2", textPartUpsert("a2", "final answer")),
    "full",
  );
  assertEquals(policy.isArmed("s1"), true);

  // Canonical turn settlement (context runStatus: done) delivers full and disarms.
  assertEquals(
    policy.classify(
      "s1",
      "s2",
      {
        op: "message.upsert",
        message: contextDoneMessage("ctx-done", "u1", "done", "s1"),
      },
      undefined,
      "busy",
    ),
    "full",
  );
  assertEquals(policy.isArmed("s1"), false);

  // Subsequent background activity after turn settlement downgrades to content.head.
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: assistantMessage("a3", { sessionID: "s1" }),
    }),
    "head",
  );
  assertEquals(policy.classify("s1", "s2", partBlocks("a3", "more")), "head");
});

Deno.test("BackgroundContentPolicy: strict clock contiguity across interleaved selection, remove, context, and recovery ops", () => {
  const policy = new BackgroundContentPolicy();
  policy.notePromptSent("s1", "u1");
  policy.noteSelection("s2");

  const interleaved: ContentOp[] = [
    { op: "message.upsert", message: userMessage("u1", "s1") },
    { op: "session.selection", selection: { agent: "build" } },
    {
      op: "message.upsert",
      message: {
        id: "ctx-mid",
        sessionID: "s1",
        role: "context",
        time: { created: 22 },
        parts: [],
      },
    },
    {
      op: "message.upsert",
      message: assistantMessage("a1", { sessionID: "s1", replyTo: "u1" }),
    },
    { op: "message.remove", messageID: "stale-temp" },
    { op: "part.remove", messageID: "a1", partID: "p-tmp" },
    { op: "message.clock", messageID: "a1", lastOutput: 40 },
    {
      op: "stream.recovery",
      messageID: "a1",
      partID: "a1-p1",
      generation: 1,
      state: "ready",
    },
    { op: "stream.reconcile" },
    {
      op: "part.upsert",
      messageID: "a1",
      part: { kind: "meta", id: "m-meta" },
    },
  ];

  for (const op of interleaved) {
    assertEquals(
      policy.classify("s1", "s2", op),
      "full",
      `armed session must never return head for ${op.op} (breaks clock contiguity)`,
    );
    assertEquals(policy.isArmed("s1"), true);
  }
});

Deno.test("BackgroundContentPolicy: glance-back selection switch does not disarm armed window", () => {
  const policy = new BackgroundContentPolicy();
  policy.noteSelection("s1");
  policy.notePromptSent("s1", "u1");
  policy.noteSelection("s2");
  assertEquals(policy.isArmed("s1"), true);

  // Assistant step 1 starts while unselected.
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: assistantMessage("a1", { sessionID: "s1", replyTo: "u1" }),
    }),
    "full",
  );

  // User glances back at s1 mid-turn, then switches away to s2 again.
  policy.noteSelection("s1");
  assertEquals(policy.isArmed("s1"), true);
  assertEquals(
    policy.classify("s1", "s1", partBlocks("a1", "glanced")),
    "full",
  );
  policy.noteSelection("s2");
  assertEquals(policy.isArmed("s1"), true);

  // Remaining response after switching back away is still delivered full.
  assertEquals(policy.classify("s1", "s2", partBlocks("a1", "rest")), "full");
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: contextDoneMessage("ctx-done", "u1", "done", "s1"),
    }),
    "full",
  );
  assertEquals(policy.isArmed("s1"), false);
});

Deno.test("PromptResponseRegistry: queued prompt behind active turn survives prior turn settlement and idle", async () => {
  const registry = new PromptResponseRegistry();
  // Session s1 is already busy running turn u1; user queues u2.
  registry.arm("s1", { promptMessageID: "u2", sessionBusy: true });
  assertEquals(registry.isArmed("s1"), true);

  // Prior turn u1 emits assistant response and settles via both context done AND busy->idle.
  registry.observeContent("s1", {
    op: "message.upsert",
    message: assistantMessage("a1", { sessionID: "s1", replyTo: "u1" }),
  }, "busy");
  registry.observeContent("s1", {
    op: "message.upsert",
    message: contextDoneMessage("ctx-u1", "u1", "done", "s1"),
  }, "busy");
  assertEquals(
    registry.isArmed("s1"),
    true,
    "prior turn context done must not disarm queued prompt u2",
  );
  registry.observeIndex(
    { id: "s1", status: "idle" },
    { status: "busy" },
  );
  await Promise.resolve();
  assertEquals(
    registry.isArmed("s1"),
    true,
    "prior turn busy->idle must not disarm queued prompt u2",
  );

  // Queued turn u2 starts, emits response, and settles -> now disarms.
  registry.observeIndex({ id: "s1", status: "busy" }, { status: "idle" });
  registry.observeContent("s1", {
    op: "message.upsert",
    message: userMessage("u2", "s1"),
  }, "busy");
  registry.observeContent("s1", {
    op: "message.upsert",
    message: assistantMessage("a2", { sessionID: "s1", replyTo: "u2" }),
  }, "busy");
  assertEquals(registry.isArmed("s1"), true);

  registry.observeContent("s1", {
    op: "message.upsert",
    message: contextDoneMessage("ctx-u2", "u2", "done", "s1"),
  }, "busy");
  assertEquals(registry.isArmed("s1"), false);
});

Deno.test("BackgroundContentPolicy: session.error disarms after full delivery; pure helper predicates", () => {
  const policy = new BackgroundContentPolicy();
  policy.notePromptSent("s1");
  assertEquals(
    policy.classify("s1", "s2", {
      op: "session.error",
      error: "provider fail",
    }),
    "full",
  );
  assertEquals(policy.isArmed("s1"), false);

  // Method predicates.
  assertEquals(isPromptAdmissionMethod("session.prompt"), true);
  assertEquals(isPromptAdmissionMethod("session.outbox.enqueue"), true);
  assertEquals(isPromptAdmissionMethod("session.outbox.retry"), true);
  assertEquals(isPromptAdmissionMethod("permission.reply"), false);
  assertEquals(isPromptAdmissionMethod("session.messages"), false);

  assertEquals(isPromptContinuationMethod("session.prompt"), true);
  assertEquals(isPromptContinuationMethod("session.outbox.enqueue"), true);
  assertEquals(isPromptContinuationMethod("session.outbox.retry"), true);
  assertEquals(isPromptContinuationMethod("permission.reply"), true);
  assertEquals(isPromptContinuationMethod("question.reply"), true);
  assertEquals(isPromptContinuationMethod("form.reply"), true);
  assertEquals(isPromptContinuationMethod("session.messages"), false);

  // Turn settlement & idle helper predicates.
  assertEquals(
    isTurnSettlementContentOp({ op: "session.error", error: "fail" }),
    true,
  );
  assertEquals(
    isTurnSettlementContentOp({
      op: "message.upsert",
      message: contextDoneMessage("c1", "u1", "done"),
    }),
    true,
  );
  assertEquals(
    isTurnSettlementContentOp({
      op: "message.upsert",
      message: contextDoneMessage("c2", "u1", "failed"),
    }),
    true,
  );
  assertEquals(
    isTurnSettlementContentOp({
      op: "message.upsert",
      message: assistantMessage("a1", { completed: 50, terminal: true }),
    }),
    false,
  );

  assertEquals(
    shouldRetireArmedWindowOnIdle(
      {
        pendingPromptIDs: new Set(),
        queuedTurns: 0,
        hasResponseActivity: true,
        continuationOnly: false,
      },
      { status: "idle" },
    ),
    true,
  );
  assertEquals(
    shouldRetireArmedWindowOnIdle(
      {
        pendingPromptIDs: new Set(["u2"]),
        queuedTurns: 0,
        hasResponseActivity: true,
        continuationOnly: false,
      },
      { status: "idle" },
    ),
    false,
  );
  assertEquals(
    shouldRetireArmedWindowOnIdle(
      {
        pendingPromptIDs: new Set(),
        queuedTurns: 0,
        hasResponseActivity: false,
        continuationOnly: false,
      },
      { status: "idle" },
    ),
    false,
  );
  assertEquals(
    shouldRetireArmedWindowOnIdle(
      {
        pendingPromptIDs: new Set(["u2"]),
        queuedTurns: 1,
        hasResponseActivity: false,
        continuationOnly: false,
      },
      { status: "busy", deleted: { at: 1, how: "otk" } },
    ),
    true,
  );

  // Fallback terminal assistant predicate.
  assertEquals(
    isFallbackTerminalAssistantOp(
      {
        op: "message.upsert",
        message: assistantMessage("a1", { completed: 50 }),
      },
      "idle",
    ),
    true,
  );
  assertEquals(
    isFallbackTerminalAssistantOp(
      {
        op: "message.upsert",
        message: assistantMessage("a1", { completed: 50 }),
      },
      "busy",
    ),
    false,
  );
  assertEquals(
    isFallbackTerminalAssistantOp(
      {
        op: "message.upsert",
        message: assistantMessage("a1", {
          completed: 50,
          runStatus: { turnID: "u1", at: 50, state: "running" },
        }),
      },
      "idle",
    ),
    false,
  );
  assertEquals(
    isFallbackTerminalAssistantOp(
      {
        op: "message.upsert",
        message: assistantMessage("a1", {
          completed: 50,
          parts: [bulkyBashToolPart("p1", "ok")],
        }),
      },
      "idle",
    ),
    false,
  );

  // Pure classification helper.
  assertEquals(
    classifyContentDelivery({
      sessionID: "s-bg",
      selectedSessionID: "s-live",
      armed: true,
      event: { op: "session.selection", selection: { agent: "build" } },
    }),
    "full",
  );
  assertEquals(
    classifyContentDelivery({
      sessionID: "s-bg",
      selectedSessionID: "s-live",
      armed: false,
      event: { op: "session.selection", selection: { agent: "build" } },
    }),
    "head",
  );

  // Live tool collapse helper + CollapsedPartCache population.
  const cache = new CollapsedPartCache();
  const bigOutput = "line of bulky output\n".repeat(120);
  const fullPart = bulkyBashToolPart("p-big", bigOutput, "completed");
  const collapsedPartOp = collapseLiveContentEvent(
    "s1",
    { op: "part.upsert", messageID: "a1", part: fullPart },
    cache,
  );
  assert(
    collapsedPartOp.op === "part.upsert" &&
      collapsedPartOp.part.kind === "tool" &&
      collapsedPartOp.part.call.tool === "bash",
  );
  assertEquals(collapsedPartOp.part.call.collapsed, true);
  assertEquals(collapsedPartOp.part.call.output, "");
  assertEquals(cache.get("s1", "a1", "p-big"), fullPart);

  // Running tool is never collapsed.
  const runningPart = bulkyBashToolPart("p-run", bigOutput, "running");
  const runningOp: ContentOp = {
    op: "part.upsert",
    messageID: "a1",
    part: runningPart,
  };
  assertEquals(collapseLiveContentEvent("s1", runningOp, cache), runningOp);

  // Content event message ID helpers.
  assertEquals(
    contentEventMessageID({
      op: "message.upsert",
      message: userMessage("u9"),
    }),
    "u9",
  );
  assertEquals(contentEventMessageID(partBlocks("a9")), "a9");
  assertEquals(contentEventMessageID({ op: "stream.reconcile" }), undefined);
});

Deno.test("ConnectionOutbox ordered lane preserves FIFO order, promotes per session, and flushes ahead of coalesced", async () => {
  const sent: string[] = [];
  let buffered = 0;
  const deferred: (() => void)[] = [];
  const outbox = new ConnectionOutbox({
    open: () => true,
    bufferedAmount: () => buffered,
    bufferedBulkLimit: 1024,
    send: (packet) => sent.push(packet),
    nextBulk: () => undefined,
    defer: (run) => {
      deferred.push(run);
      return () => {};
    },
  });
  try {
    outbox.ordered("content:s1", "s1-seq1");
    outbox.ordered("content:s1", "s1-seq2");
    outbox.ordered("content:s2", "s2-seq1");
    outbox.coalesced("content.head:s3", "s3-head");
    assertEquals(sent, []);
    await Promise.resolve();
    assertEquals(sent, ["s1-seq1", "s1-seq2", "s2-seq1", "s3-head"]);

    // Under backpressure, promoteOrdered delivers s1 frames immediately in FIFO order
    // without touching s2 frames.
    sent.length = 0;
    buffered = 2048;
    outbox.ordered("content:s1", "s1-seq3");
    outbox.ordered("content:s2", "s2-seq2");
    outbox.ordered("content:s1", "s1-seq4");
    await Promise.resolve();
    assertEquals(sent, []);
    assertEquals(outbox.promoteOrdered("content:s1"), 2);
    assertEquals(sent, ["s1-seq3", "s1-seq4"]);
    outbox.cancelOrdered("content:s2");
    buffered = 0;
    while (deferred.length) deferred.shift()!();
    assertEquals(sent, ["s1-seq3", "s1-seq4"]);

    // Bounded background queue rejects overflow cleanly without partial batch writes.
    const bounded = new ConnectionOutbox({
      open: () => true,
      bufferedAmount: () => 2048,
      bufferedBulkLimit: 1024,
      maxOrderedOps: 2,
      maxOrderedBytes: 24,
      send: () => {},
      nextBulk: () => undefined,
      defer: () => () => {},
    });
    try {
      assertEquals(bounded.ordered("content:s1", "12345678"), true);
      assertEquals(bounded.ordered("content:s1", "12345678"), true);
      assertEquals(bounded.ordered("content:s1", "overflow"), false);
      assertEquals(bounded.orderedCount, 2);
      bounded.cancelOrdered("content:s1");
      assertEquals(
        bounded.orderedBatch("content:s1", [
          "1234567890",
          "1234567890",
          "1234567890",
        ]),
        false,
      );
      assertEquals(bounded.orderedCount, 0);
      assertEquals(bounded.orderedBytes, 0);
    } finally {
      bounded.close();
    }
  } finally {
    outbox.close();
  }
});

Deno.test("ConnectionOutbox coalesces repeated keyed packets to latest value per microtask flush", async () => {
  const sent: string[] = [];
  const outbox = new ConnectionOutbox({
    open: () => true,
    bufferedAmount: () => 0,
    bufferedBulkLimit: 1024,
    send: (packet) => sent.push(packet),
    nextBulk: () => undefined,
    defer: (run) => {
      const id = setTimeout(run, 0);
      return () => clearTimeout(id);
    },
  });
  try {
    outbox.coalesced("content.head:s1", "first");
    outbox.coalesced("content.head:s1", "second");
    outbox.coalesced("content.head:s1", "third");
    outbox.coalesced("content.head:s2", "other");
    assertEquals(sent, []);
    await Promise.resolve();
    assertEquals(sent, ["third", "other"]);

    // Cancellation drops pending coalesced frame before flush.
    outbox.coalesced("content.head:s1", "stale");
    outbox.cancelCoalesced("content.head:s1");
    await Promise.resolve();
    assertEquals(sent, ["third", "other"]);

    // Promotion delivers pending coalesced frame immediately and clears it.
    outbox.coalesced("content.head:s1", "promoted");
    assertEquals(outbox.promoteCoalesced("content.head:s1"), true);
    assertEquals(outbox.promoteCoalesced("content.head:s1"), false);
    assertEquals(sent, ["third", "other", "promoted"]);
    await Promise.resolve();
    assertEquals(sent, ["third", "other", "promoted"]);
  } finally {
    outbox.close();
  }
});

test("Connections negotiates contentHead, streams first response after prompt, and coalesces background content.head bursts", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  rpc.register("session.prompt", {
    params: (p) => p,
    handler: () => Promise.resolve(null),
  });
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server: { build: "test", instance: "test" } },
  );

  const openClient = async (contentHead: boolean) => {
    const frames: ServerFrame[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      close() {},
      send(data: string) {
        frames.push(JSON.parse(data));
      },
      onmessage: null,
    } as unknown as WebSocket;
    connections.accept(socket);
    const sendClient = async (frame: unknown) => {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    };
    await sendClient({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, selected: "tstv1-a", crumbs: [], rows: [] },
      ...(contentHead ? { contentHead: true } : {}),
    });
    await sendClient({ t: "subscribe", sessionID: "tstv1-a" });
    await sendClient({ t: "subscribe", sessionID: "tstv1-b" });
    return { frames, sendClient };
  };

  try {
    const modern = await openClient(true);
    const legacy = await openClient(false);

    const modernWelcome = modern.frames.find((f) => f.t === "welcome");
    assert(modernWelcome && modernWelcome.t === "welcome");
    assertEquals(modernWelcome.contentHead, true);

    const legacyWelcome = legacy.frames.find((f) => f.t === "welcome");
    assert(legacyWelcome && legacyWelcome.t === "welcome");
    assertEquals(legacyWelcome.contentHead, undefined);

    modern.frames.length = 0;
    legacy.frames.length = 0;

    // 1. Burst of 10 background events on unselected tstv1-b collapses into 1 content.head for modern,
    //    while legacy client still receives all 10 full content frames.
    for (let seq = 1; seq <= 10; seq++) {
      connections.content(
        "tstv1-b",
        partBlocks("bg-m1", `chunk-${seq}`),
        { epoch: "eb", seq },
      );
    }
    await Promise.resolve();
    const modernBgHeads = modern.frames.filter(
      (f): f is ContentHeadFrame => f.t === "content.head",
    );
    assertEquals(
      modern.frames.filter((f) => f.t === "content"),
      [],
      "unselected background session must not stream full bodies to contentHead clients",
    );
    assertEquals(modernBgHeads.length, 1);
    assertEquals(modernBgHeads[0].sessionID, "tstv1-b");
    assertEquals(modernBgHeads[0].clock, { epoch: "eb", seq: 10 });
    assertEquals(modernBgHeads[0].messageID, "bg-m1");
    assertEquals(
      legacy.frames.filter((f) => f.t === "content").length,
      10,
      "legacy client preserves full content delivery",
    );

    // 2. Attention op on unselected tstv1-b still delivers full content immediately.
    modern.frames.length = 0;
    connections.content("tstv1-b", {
      op: "question.upsert",
      request: { id: "q-bg", sessionID: "tstv1-b", questions: [] },
    });
    assertEquals(modern.frames.map((f) => f.t), ["content"]);

    // 3. Modern client sends prompt on tstv1-a, then switches view to tstv1-b.
    //    Multi-step tool-calls + interleaved selection/remove + final answer all
    //    stream in full with contiguous clocks until turn settlement, then downgrade to content.head.
    const windowId = requests.coordinator.window().id;
    await modern.sendClient({
      t: "request",
      ref: {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        window: windowId,
      },
      method: "session.prompt",
      params: {
        sessionID: "tstv1-a",
        messageID: "u1",
        parts: [],
        mode: "normal",
      },
    });
    await modern.sendClient({
      t: "view",
      epoch: 2,
      selected: "tstv1-b",
      crumbs: [],
      rows: [],
    });
    modern.frames.length = 0;

    connections.content(
      "tstv1-a",
      { op: "message.upsert", message: userMessage("u1", "tstv1-a") },
      { epoch: "ea", seq: 1 },
    );
    connections.content(
      "tstv1-a",
      { op: "session.selection", selection: { agent: "build" } },
      { epoch: "ea", seq: 2 },
    );
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: assistantMessage("a1", {
          sessionID: "tstv1-a",
          replyTo: "u1",
          completed: 50,
          runStatus: { turnID: "u1", at: 50, state: "running" },
        }),
      },
      { epoch: "ea", seq: 3 },
    );
    connections.content(
      "tstv1-a",
      { op: "message.remove", messageID: "temp-1" },
      { epoch: "ea", seq: 4 },
    );
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: assistantMessage("a2", {
          sessionID: "tstv1-a",
          replyTo: "u1",
          completed: 99,
          terminal: true,
        }),
      },
      { epoch: "ea", seq: 5 },
    );
    connections.content(
      "tstv1-a",
      partBlocks("a2", "final reply text"),
      { epoch: "ea", seq: 6 },
    );
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: contextDoneMessage("ctx-u1", "u1", "done", "tstv1-a"),
      },
      { epoch: "ea", seq: 7 },
    );
    // Activity after turn settlement downgrades to metadata head only!
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: assistantMessage("a3", { sessionID: "tstv1-a" }),
      },
      { epoch: "ea", seq: 8 },
    );
    connections.content(
      "tstv1-a",
      partBlocks("a3", "unrelated post-turn event"),
      { epoch: "ea", seq: 9 },
    );
    await Promise.resolve();

    const contentFrames = modern.frames.filter((f) => f.t === "content");
    const headFrames = modern.frames.filter(
      (f): f is ContentHeadFrame => f.t === "content.head",
    );
    assertEquals(contentFrames.length, 7);
    assertEquals(
      contentFrames.map((f) => f.t === "content" ? f.clock?.seq : -1),
      [1, 2, 3, 4, 5, 6, 7],
    );
    assertEquals(headFrames.length, 1);
    assertEquals(headFrames[0].sessionID, "tstv1-a");
    assertEquals(headFrames[0].clock, { epoch: "ea", seq: 9 });
    assertEquals(headFrames[0].messageID, "a3");
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});

test("Connections keeps pending content.head across attention ops and delivers it on selection under backpressure", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server: { build: "test", instance: "test" } },
  );

  try {
    const frames: ServerFrame[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      close() {},
      send(data: string) {
        frames.push(JSON.parse(data));
      },
      onmessage: null,
    } as unknown as WebSocket;
    connections.accept(socket);
    const sendClient = async (frame: unknown) => {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    };
    await sendClient({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, selected: "tstv1-a", crumbs: [], rows: [] },
      contentHead: true,
    });
    await sendClient({ t: "subscribe", sessionID: "tstv1-a" });
    await sendClient({ t: "subscribe", sessionID: "tstv1-b" });
    frames.length = 0;

    // 1. Omitted background body queues content.head; an attention op on the
    //    same background session must NOT cancel the pending content.head.
    connections.content(
      "tstv1-b",
      partBlocks("bg-m1", "omitted body"),
      { epoch: "eb", seq: 6 },
    );
    connections.content("tstv1-b", {
      op: "question.upsert",
      request: { id: "q-bg-1", sessionID: "tstv1-b", questions: [] },
    });
    await Promise.resolve();

    const headsAfterAttention = frames.filter(
      (f): f is ContentHeadFrame =>
        f.t === "content.head" && f.sessionID === "tstv1-b",
    );
    assertEquals(
      frames.filter((f) => f.t === "content").length,
      1,
      "attention frame should still deliver immediately",
    );
    assertEquals(
      headsAfterAttention.length,
      1,
      "attention op must not cancel pending content.head for omitted bodies",
    );
    assertEquals(headsAfterAttention[0].clock, { epoch: "eb", seq: 6 });

    // 2. Under socket backpressure, content.head stays queued in outbox.
    //    Selecting that session must NOT drop the pending content.head.
    frames.length = 0;
    (socket as unknown as { bufferedAmount: number }).bufferedAmount =
      10_000_000;
    connections.content(
      "tstv1-b",
      partBlocks("bg-m2", "omitted under backpressure"),
      { epoch: "eb", seq: 7 },
    );
    await Promise.resolve();
    assertEquals(
      frames.filter((f) => f.t === "content.head").length,
      0,
      "content.head should stay pending while socket is backed up",
    );

    await sendClient({
      t: "view",
      epoch: 2,
      selected: "tstv1-b",
      crumbs: [],
      rows: [],
    });
    (socket as unknown as { bufferedAmount: number }).bufferedAmount = 0;
    await new Promise((resolve) => setTimeout(resolve, 60));

    const headsAfterSelect = frames.filter(
      (f): f is ContentHeadFrame =>
        f.t === "content.head" && f.sessionID === "tstv1-b",
    );
    assertEquals(
      headsAfterSelect.length,
      1,
      "selecting a session must deliver its pending content.head instead of dropping it",
    );
    assertEquals(headsAfterSelect[0].clock, { epoch: "eb", seq: 7 });

    // 3. Unsubscribing still cancels a pending content.head.
    frames.length = 0;
    (socket as unknown as { bufferedAmount: number }).bufferedAmount =
      10_000_000;
    connections.content(
      "tstv1-a",
      partBlocks("bg-m3", "omitted before unsubscribe"),
      { epoch: "ea", seq: 1 },
    );
    await Promise.resolve();
    await sendClient({ t: "unsubscribe", sessionID: "tstv1-a" });
    (socket as unknown as { bufferedAmount: number }).bufferedAmount = 0;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assertEquals(
      frames.filter(
        (f) => f.t === "content.head" && f.sessionID === "tstv1-a",
      ).length,
      0,
      "unsubscribe must still cancel pending content.head",
    );
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});

Deno.test("classifyResumeDelivery and lastDeltaMessageID pure contracts", () => {
  const from = {
    clock: { epoch: "e1", seq: 5 },
    version: { generation: 0, revision: 0 },
  };
  const emptyDelta = { from, clock: { epoch: "e1", seq: 5 }, events: [] };
  const nonEmptyDelta = {
    from,
    clock: { epoch: "e1", seq: 8 },
    events: [
      {
        clock: { epoch: "e1", seq: 6 },
        event: {
          op: "message.upsert" as const,
          message: assistantMessage("a1", { sessionID: "s-bg" }),
        },
      },
      {
        clock: { epoch: "e1", seq: 7 },
        event: partBlocks("a1", "chunk-1"),
      },
      {
        clock: { epoch: "e1", seq: 8 },
        event: { op: "stream.reconcile" as const },
      },
    ],
  };

  assertEquals(lastDeltaMessageID([]), undefined);
  assertEquals(lastDeltaMessageID(nonEmptyDelta.events), "a1");

  // Selected session always gets immediate full delta.
  assertEquals(
    classifyResumeDelivery({
      sessionID: "s-sel",
      selectedSessionID: "s-sel",
      contentHead: true,
      armed: false,
      delta: nonEmptyDelta,
    }),
    { kind: "resume", delta: nonEmptyDelta, urgent: true },
  );

  // Legacy (!contentHead) client always gets immediate full delta.
  assertEquals(
    classifyResumeDelivery({
      sessionID: "s-bg",
      selectedSessionID: "s-sel",
      contentHead: false,
      armed: false,
      delta: nonEmptyDelta,
    }),
    { kind: "resume", delta: nonEmptyDelta, urgent: true },
  );

  // Armed first-response session gets immediate full delta.
  assertEquals(
    classifyResumeDelivery({
      sessionID: "s-bg",
      selectedSessionID: "s-sel",
      contentHead: true,
      armed: true,
      delta: nonEmptyDelta,
    }),
    { kind: "resume", delta: nonEmptyDelta, urgent: true },
  );

  // Unselected background session on contentHead client with non-empty delta
  // downgrades to head-miss (no body flood).
  assertEquals(
    classifyResumeDelivery({
      sessionID: "s-bg",
      selectedSessionID: "s-sel",
      contentHead: true,
      armed: false,
      delta: nonEmptyDelta,
    }),
    {
      kind: "head-miss",
      clock: { epoch: "e1", seq: 8 },
      messageID: "a1",
      urgent: false,
    },
  );

  // Unselected background session with empty delta stays zero-read via coalesced resume.
  assertEquals(
    classifyResumeDelivery({
      sessionID: "s-bg",
      selectedSessionID: "s-sel",
      contentHead: true,
      armed: false,
      delta: emptyDelta,
    }),
    { kind: "resume", delta: emptyDelta, urgent: false },
  );

  // Unselected background session replay miss sends coalesced miss.
  assertEquals(
    classifyResumeDelivery({
      sessionID: "s-bg",
      selectedSessionID: "s-sel",
      contentHead: true,
      armed: false,
      delta: undefined,
    }),
    { kind: "resume", delta: undefined, urgent: false },
  );
});

test("Connections reconnect sends immediate delta for selected session and coalesced head/miss for unselected warm sessions", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const from = (seq: number) => ({
    clock: { epoch: "e1", seq },
    version: { generation: 0, revision: 0 },
  });
  const deltas: Record<
    string,
    import("@otk/protocol").TranscriptDelta | undefined
  > = {
    "tstv1-a": {
      from: from(5),
      clock: { epoch: "e1", seq: 7 },
      events: [
        {
          clock: { epoch: "e1", seq: 6 },
          event: {
            op: "message.upsert",
            message: assistantMessage("sel-m6", { sessionID: "tstv1-a" }),
          },
        },
        {
          clock: { epoch: "e1", seq: 7 },
          event: partBlocks("sel-m6", "selected delta"),
        },
      ],
    },
    "tstv1-b": {
      from: from(5),
      clock: { epoch: "e1", seq: 25 },
      events: Array.from({ length: 20 }, (_, i) => ({
        clock: { epoch: "e1", seq: 6 + i },
        event: partBlocks("bg-m25", `huge background chunk ${i}`),
      })),
    },
    "tstv1-c": {
      from: from(5),
      clock: { epoch: "e1", seq: 5 },
      events: [],
    },
    "tstv1-d": undefined,
  };
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      resumeTranscript: (id) => deltas[id],
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server: { build: "test", instance: "test" } },
  );

  const openClient = async (contentHead: boolean) => {
    const frames: ServerFrame[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      close() {},
      send(data: string) {
        frames.push(JSON.parse(data));
      },
      onmessage: null,
    } as unknown as WebSocket;
    connections.accept(socket);
    const sendClient = async (frame: unknown) => {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    };
    await sendClient({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, selected: "tstv1-a", crumbs: [], rows: [] },
      transcriptResume: true,
      ...(contentHead ? { contentHead: true } : {}),
    });
    return { frames, socket, sendClient };
  };

  try {
    // Prime bound subscriptions so resumeTranscript is available on reconnect.
    const primer = await openClient(true);
    for (const id of ["tstv1-a", "tstv1-b", "tstv1-c", "tstv1-d"]) {
      await primer.sendClient({ t: "subscribe", sessionID: id });
    }

    // Modern (contentHead: true) client reconnects.
    const modern = await openClient(true);
    modern.frames.length = 0;

    // Even if unselected sessions arrive while socket is backed up, selected gets immediate delta
    // and unselected background sessions never flood outbox.immediate().
    (modern.socket as unknown as { bufferedAmount: number }).bufferedAmount =
      10_000_000;
    await modern.sendClient({
      t: "subscribe",
      sessionID: "tstv1-b",
      from: from(5),
    });
    await modern.sendClient({
      t: "subscribe",
      sessionID: "tstv1-c",
      from: from(5),
    });
    await modern.sendClient({
      t: "subscribe",
      sessionID: "tstv1-d",
      from: from(5),
    });
    await modern.sendClient({
      t: "subscribe",
      sessionID: "tstv1-a",
      from: from(5),
    });

    // Synchronously while backed up: ONLY selected tstv1-a's full delta went via immediate!
    assertEquals(
      modern.frames.map((f) =>
        f.t === "transcript.resume"
          ? `${f.sessionID}:${f.delta ? f.delta.events.length : "miss"}`
          : f.t
      ),
      ["tstv1-a:2"],
      "selected session must resume immediately ahead of backed-up background sessions",
    );

    // Switching view to tstv1-b while still backed up immediately promotes its resume miss + head.
    modern.frames.length = 0;
    await modern.sendClient({
      t: "view",
      epoch: 2,
      selected: "tstv1-b",
      crumbs: [],
      rows: [],
    });
    const promotedB = modern.frames.filter((f) =>
      (f.t === "transcript.resume" || f.t === "content.head") &&
      f.sessionID === "tstv1-b"
    );
    assertEquals(
      promotedB.map((f) => f.t),
      ["transcript.resume", "content.head"],
      "promoting a newly selected session must flush resume miss before content.head",
    );
    assert(promotedB[0].t === "transcript.resume");
    assertEquals(promotedB[0].delta, undefined);
    assert(promotedB[1].t === "content.head");
    assertEquals(promotedB[1].clock, { epoch: "e1", seq: 25 });
    assertEquals(promotedB[1].messageID, "bg-m25");

    // Drain socket -> remaining coalesced background resumes flush cleanly without body floods.
    modern.frames.length = 0;
    (modern.socket as unknown as { bufferedAmount: number }).bufferedAmount = 0;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const drainedResumes = modern.frames.filter(
      (f): f is Extract<ServerFrame, { t: "transcript.resume" }> =>
        f.t === "transcript.resume",
    );
    assertEquals(
      drainedResumes.map((f) =>
        `${f.sessionID}:${f.delta ? f.delta.events.length : "miss"}`
      ),
      ["tstv1-c:0", "tstv1-d:miss"],
      "unchanged background gets empty delta and evicted background gets miss",
    );

    // Legacy (contentHead: false) client preserves immediate full delta for unselected sessions.
    const legacy = await openClient(false);
    legacy.frames.length = 0;
    await legacy.sendClient({
      t: "subscribe",
      sessionID: "tstv1-b",
      from: from(5),
    });
    const legacyResume = legacy.frames.find((f) => f.t === "transcript.resume");
    assert(legacyResume && legacyResume.t === "transcript.resume");
    assertEquals(legacyResume.sessionID, "tstv1-b");
    assertEquals(legacyResume.delta?.events.length, 20);
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});

test("Connections preserves armed state across WS reconnect, glance-back, index busy->idle drain, and continuations", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const from = (seq: number) => ({
    clock: { epoch: "ea", seq },
    version: { generation: 0, revision: 0 },
  });
  const reconnectDelta: import("@otk/protocol").TranscriptDelta = {
    from: from(1),
    clock: { epoch: "ea", seq: 3 },
    events: [
      {
        clock: { epoch: "ea", seq: 2 },
        event: {
          op: "message.upsert",
          message: assistantMessage("a1", {
            sessionID: "tstv1-a",
            replyTo: "u1",
          }),
        },
      },
      {
        clock: { epoch: "ea", seq: 3 },
        event: partBlocks("a1", "missed while disconnected"),
      },
    ],
  };
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      resumeTranscript: (id) => id === "tstv1-a" ? reconnectDelta : undefined,
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const index = new IndexStore();
  index.upsertMetadata({
    id: "tstv1-a",
    projectID: "p1",
    directory: "/work",
    title: "Session A",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const rpc = new RpcRegistry(backend, db);
  rpc.register("session.prompt", {
    params: (p) => p,
    handler: () => Promise.resolve(null),
  });
  rpc.register("question.reply", {
    params: (p) => p,
    handler: () => Promise.resolve(null),
  });
  rpc.bindResourceSessionResolver((resource) =>
    resource === "q-handle-1" ? "tstv1-q" : undefined
  );
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    index,
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server: { build: "test", instance: "test" } },
  );

  const openClient = async (selected: string) => {
    const frames: ServerFrame[] = [];
    let onclose: (() => void) | null = null;
    let readyState: number = WebSocket.OPEN;
    const socket = {
      get readyState() {
        return readyState;
      },
      bufferedAmount: 0,
      close() {
        readyState = WebSocket.CLOSED;
      },
      send(data: string) {
        frames.push(JSON.parse(data));
      },
      onmessage: null,
      get onclose() {
        return onclose;
      },
      set onclose(fn: (() => void) | null) {
        onclose = fn;
      },
    } as unknown as WebSocket;
    connections.accept(socket);
    const sendClient = async (frame: unknown) => {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    };
    await sendClient({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, selected, crumbs: [], rows: [] },
      transcriptResume: true,
      contentHead: true,
    });
    return {
      frames,
      sendClient,
      disconnect: () => {
        socket.close();
        onclose?.();
      },
    };
  };

  try {
    const tab1 = await openClient("tstv1-a");
    await tab1.sendClient({ t: "subscribe", sessionID: "tstv1-a" });
    await tab1.sendClient({ t: "subscribe", sessionID: "tstv1-b" });
    const windowId = requests.coordinator.window().id;

    // 1. Send prompt on tstv1-a, switch to tstv1-b, glance back to tstv1-a, switch back to tstv1-b.
    await tab1.sendClient({
      t: "request",
      ref: {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        window: windowId,
      },
      method: "session.prompt",
      params: {
        sessionID: "tstv1-a",
        messageID: "u1",
        parts: [],
        mode: "normal",
      },
    });
    index.upsertMetadata({ ...index.getMetadata("tstv1-a")!, status: "busy" });
    await tab1.sendClient({
      t: "view",
      epoch: 2,
      selected: "tstv1-b",
      crumbs: [],
      rows: [],
    });
    await tab1.sendClient({
      t: "view",
      epoch: 3,
      selected: "tstv1-a",
      crumbs: [],
      rows: [],
    });
    await tab1.sendClient({
      t: "view",
      epoch: 4,
      selected: "tstv1-b",
      crumbs: [],
      rows: [],
    });
    assertEquals(connections.promptResponses.isArmed("tstv1-a"), true);

    // 2. Disconnect tab1 and reconnect as tab2 (viewing tstv1-b): armed state survives!
    tab1.disconnect();
    assertEquals(connections.promptResponses.isArmed("tstv1-a"), true);

    const tab2 = await openClient("tstv1-b");
    tab2.frames.length = 0;
    await tab2.sendClient({
      t: "subscribe",
      sessionID: "tstv1-a",
      from: from(1),
    });
    const resume = tab2.frames.find((f) =>
      f.t === "transcript.resume" && f.sessionID === "tstv1-a"
    );
    assert(resume && resume.t === "transcript.resume");
    assertEquals(
      resume.delta?.events.length,
      2,
      "reconnecting while armed must deliver missed response delta instead of head-miss",
    );
    assertEquals(
      tab2.frames.filter((f) => f.t === "content.head"),
      [],
    );

    // 3. Index transitions busy -> idle: trailing synchronous turn-end event still delivers full,
    //    then window disarms after microtask drain.
    tab2.frames.length = 0;
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: assistantMessage("a1", {
          sessionID: "tstv1-a",
          replyTo: "u1",
          completed: 90,
        }),
      },
      { epoch: "ea", seq: 4 },
    );
    index.upsertMetadata({ ...index.getMetadata("tstv1-a")!, status: "idle" });
    // Trailing part emitted in the same tick as busy->idle still goes full!
    connections.content(
      "tstv1-a",
      textPartUpsert("a1", "trailing final text"),
      { epoch: "ea", seq: 5 },
    );
    await Promise.resolve();
    assertEquals(connections.promptResponses.isArmed("tstv1-a"), false);
    assertEquals(
      tab2.frames.filter((f) => f.t === "content").map((f) =>
        f.t === "content" ? f.clock?.seq : -1
      ),
      [4, 5],
    );

    // 4. question.reply (no sessionID in params; resolved via resource handle) arms tstv1-q.
    await tab2.sendClient({ t: "subscribe", sessionID: "tstv1-q" });
    await tab2.sendClient({
      t: "request",
      ref: {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        window: windowId,
      },
      method: "question.reply",
      params: { requestID: "q-handle-1", answers: [["yes"]] },
    });
    assertEquals(connections.promptResponses.isArmed("tstv1-q"), true);

    // 5. Ledger / RPC session activity notification arms server-scoped registry.
    rpc.notifySessionActivity(
      "session.outbox.enqueue",
      "tstv1-ledger",
      "u-led",
    );
    assertEquals(connections.promptResponses.isArmed("tstv1-ledger"), true);
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});

test("Connections collapses bulky completed tool calls on unselected armed pushes and session.part expands from shared cache", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  let snapshotCalls = 0;
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
      snapshotMessages: (id) => {
        snapshotCalls++;
        return Promise.resolve(fixturePage(id));
      },
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  const collapsedParts = new CollapsedPartCache();
  registerSessions(
    rpc,
    backend,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    collapsedParts,
  );
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server: { build: "test", instance: "test" } },
    [],
    undefined,
    undefined,
    undefined,
    collapsedParts,
  );

  try {
    const frames: ServerFrame[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      close() {},
      send(data: string) {
        frames.push(JSON.parse(data));
      },
      onmessage: null,
    } as unknown as WebSocket;
    connections.accept(socket);
    const sendClient = async (frame: unknown) => {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    };
    await sendClient({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, selected: "tstv1-b", crumbs: [], rows: [] },
      contentHead: true,
    });
    await sendClient({ t: "subscribe", sessionID: "tstv1-a" });
    await sendClient({ t: "subscribe", sessionID: "tstv1-b" });

    connections.notePromptActivity("session.prompt", "tstv1-a", {
      promptMessageID: "u1",
    });
    frames.length = 0;

    const bigOutput = "bulky tool output line\n".repeat(200);
    const fullTool = bulkyBashToolPart("p-tool-1", bigOutput, "completed");
    connections.content(
      "tstv1-a",
      { op: "part.upsert", messageID: "a1", part: fullTool },
      { epoch: "ea", seq: 1 },
    );
    await Promise.resolve();

    const pushed = frames.find((f) =>
      f.t === "content" && f.sessionID === "tstv1-a"
    );
    assert(
      pushed && pushed.t === "content" && pushed.event.op === "part.upsert",
    );
    assert(
      pushed.event.part.kind === "tool" &&
        pushed.event.part.call.tool === "bash",
    );
    assertEquals(pushed.event.part.call.collapsed, true);
    assertEquals(pushed.event.part.call.output, "");
    assert((pushed.event.part.call.detailBytes ?? 0) >= bigOutput.length);

    // Expanding via session.part hits the shared CollapsedPartCache with zero snapshot I/O!
    const expanded = await rpc.dispatch("session.part", {
      sessionID: "tstv1-a",
      messageID: "a1",
      partID: "p-tool-1",
    }) as RpcResult<"session.part">;
    assertEquals(snapshotCalls, 0);
    assert(
      expanded.part.kind === "tool" && expanded.part.call.tool === "bash",
    );
    assertEquals(expanded.part.call.collapsed, undefined);
    assertEquals(expanded.part.call.output, bigOutput);

    // Stale replacement / removal / revert evicts the cached part and falls back cleanly.
    connections.content(
      "tstv1-a",
      { op: "part.remove", messageID: "a1", partID: "p-tool-1" },
      { epoch: "ea", seq: 2 },
    );
    assertEquals(collapsedParts.get("tstv1-a", "a1", "p-tool-1"), undefined);
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});

Deno.test("Addendum 1 pure contracts: cleared session.error, busy TTL immunity, PromptLedger correlation, settled watermark, gap bridge, and cache invalidation", async () => {
  // 1. Cleared-diagnostic session.error must NOT settle/disarm.
  assertEquals(isTurnSettlementContentOp({ op: "session.error" }), false);
  assertEquals(
    isTurnSettlementContentOp({ op: "session.error", error: "" }),
    false,
  );
  assertEquals(
    isTurnSettlementContentOp({ op: "session.error", error: "provider down" }),
    true,
  );
  assertEquals(shouldHoldArmedSubscription(true), true);
  assertEquals(shouldHoldArmedSubscription(false), false);

  // 2. PromptLedger pending state prevents premature disarm, and busy session is immune to fixed TTL.
  let now = 1_000;
  let ledgerPending = true;
  let busy = true;
  const retired: [string, boolean][] = [];
  const registry = new PromptResponseRegistry({
    ttlMs: 5_000,
    settledWatermarkTtlMs: 10_000,
    now: () => now,
    hasPendingPrompt: (id) => id === "s1" && ledgerPending,
    isSessionBusy: (id) => id === "s1" && busy,
    onRetire: (id, settled) => retired.push([id, settled]),
  });
  registry.arm("s1", { promptMessageID: "u2" });

  // Advance well past TTL while busy -> MUST remain armed!
  now += 60_000;
  assertEquals(registry.isArmed("s1"), true);

  // Cleared-diagnostic session.error does not disarm.
  registry.observeContent("s1", { op: "session.error" }, "busy", {
    epoch: "e1",
    seq: 2,
  });
  assertEquals(registry.isArmed("s1"), true);

  // Preceding turn done (foreign turnID u1) + ledger pending -> MUST NOT disarm u2!
  registry.observeContent(
    "s1",
    {
      op: "message.upsert",
      message: assistantMessage("a1", {
        sessionID: "s1",
        replyTo: "u1",
        created: now,
      }),
    },
    "busy",
    { epoch: "e1", seq: 3 },
  );
  registry.observeContent(
    "s1",
    {
      op: "message.upsert",
      message: contextDoneMessage("ctx-u1", "u1", "done", "s1", now),
    },
    "busy",
    { epoch: "e1", seq: 4 },
  );
  assertEquals(registry.isArmed("s1"), true);
  registry.observeIndex({ id: "s1", status: "idle" }, { status: "busy" });
  await Promise.resolve();
  assertEquals(registry.isArmed("s1"), true);

  // Now u2 runs, ledger drains, and u2 settles at seq 7 -> disarms and records post-settlement watermark.
  ledgerPending = false;
  registry.observeContent(
    "s1",
    {
      op: "message.upsert",
      message: assistantMessage("a2", {
        sessionID: "s1",
        replyTo: "u2",
        created: now,
      }),
    },
    "busy",
    { epoch: "e1", seq: 6 },
  );
  registry.observeContent(
    "s1",
    {
      op: "message.upsert",
      message: contextDoneMessage("ctx-u2", "u2", "done", "s1", now),
    },
    "busy",
    { epoch: "e1", seq: 7 },
  );
  assertEquals(registry.isArmed("s1"), false);
  assertEquals(retired, [["s1", true]]);

  // Post-settlement reconnect watermark: client behind seq 7 resumes full delta; client at seq 7+ does not.
  assertEquals(
    registry.shouldResumeAfterSettlement("s1", { epoch: "e1", seq: 3 }),
    true,
  );
  assertEquals(
    registry.shouldResumeAfterSettlement("s1", { epoch: "e1", seq: 7 }),
    false,
  );
  assertEquals(
    shouldResumeSettledResponse(
      registry.settledWatermark("s1"),
      { epoch: "e1", seq: 5 },
      now + 5_000,
      10_000,
    ),
    true,
  );
  assertEquals(
    shouldResumeSettledResponse(
      registry.settledWatermark("s1"),
      { epoch: "e1", seq: 5 },
      now + 15_000,
      10_000,
    ),
    false,
  );

  // When idle past TTL, non-busy armed window DOES expire.
  busy = false;
  registry.arm("s2", { promptMessageID: "u3" });
  now += 10_000;
  assertEquals(registry.isArmed("s2"), false);

  // 3. SessionContentJournal & selectGapBridgeEvents exact contiguity.
  const journal = new SessionContentJournal({ maxOps: 3 });
  journal.record("s1", { epoch: "e1", seq: 2 }, partBlocks("a1", "s2"));
  journal.record("s1", { epoch: "e1", seq: 3 }, partBlocks("a1", "s3"));
  assertEquals(
    journal.sliceContiguous(
      "s1",
      { epoch: "e1", seq: 1 },
      { epoch: "e1", seq: 4 },
    )?.map((f) => f.clock.seq),
    [2, 3],
  );
  // Missing seq 2 -> cannot bridge.
  assertEquals(
    selectGapBridgeEvents({
      lastFullClock: { epoch: "e1", seq: 1 },
      currentClock: { epoch: "e1", seq: 4 },
      candidates: [{ clock: { epoch: "e1", seq: 3 }, event: partBlocks("a1") }],
    }),
    undefined,
  );

  // 4. CollapsedPartCache invalidation helper.
  const cache = new CollapsedPartCache();
  const full = bulkyBashToolPart("p1", "x".repeat(2000), "completed");
  cache.set("s1", "m1", full);
  invalidateStaleCollapsedParts("s1", {
    op: "part.upsert",
    messageID: "m1",
    part: bulkyBashToolPart("p1", "running", "running"),
  }, cache);
  assertEquals(cache.get("s1", "m1", "p1"), undefined);
  cache.set("s1", "m1", full);
  invalidateStaleCollapsedParts("s1", {
    op: "session.revert",
    messageIDs: ["m1"],
    files: [],
  }, cache);
  assertEquals(cache.get("s1", "m1", "p1"), undefined);
});

test("Connections bridges content.head gap on permission.reply with zero clock gaps, holds lease through settlement, and preserves order on overflow/select", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const subCounts: [string, number][] = [];
  let postSettleDelta: import("@otk/protocol").TranscriptDelta | undefined;
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions(id, count) {
        subCounts.push([id, count]);
      },
      resumeTranscript: (id) => id === "tstv1-a" ? postSettleDelta : undefined,
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  rpc.register("permission.reply", {
    params: (p) => p,
    handler: () => Promise.resolve(null),
  });
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    { ...fixtureMessagePolicy, replayops: 10, replaybytes: 64 * 1024 },
    { ...requests, server: { build: "test", instance: "test" } },
  );

  const openClient = async (selected: string) => {
    const frames: ServerFrame[] = [];
    let onclose: (() => void) | null = null;
    let readyState: number = WebSocket.OPEN;
    const socket = {
      get readyState() {
        return readyState;
      },
      bufferedAmount: 0,
      close() {
        readyState = WebSocket.CLOSED;
      },
      send(data: string) {
        frames.push(JSON.parse(data));
      },
      onmessage: null,
      get onclose() {
        return onclose;
      },
      set onclose(fn: (() => void) | null) {
        onclose = fn;
      },
    } as unknown as WebSocket;
    connections.accept(socket);
    const sendClient = async (frame: unknown) => {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    };
    await sendClient({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, selected, crumbs: [], rows: [] },
      transcriptResume: true,
      contentHead: true,
    });
    return {
      frames,
      socket,
      sendClient,
      disconnect: () => {
        socket.close();
        onclose?.();
      },
    };
  };

  try {
    const client = await openClient("tstv1-a");
    await client.sendClient({ t: "subscribe", sessionID: "tstv1-a" });
    await client.sendClient({ t: "subscribe", sessionID: "tstv1-b" });

    // Establish contiguous clock seq 1 while tstv1-a is selected.
    connections.content(
      "tstv1-a",
      { op: "message.upsert", message: userMessage("u1", "tstv1-a") },
      { epoch: "ea", seq: 1 },
    );

    // Switch away to tstv1-b while tstv1-a is NOT armed -> seq 2, 3 arrive as content.head only.
    await client.sendClient({
      t: "view",
      epoch: 2,
      selected: "tstv1-b",
      crumbs: [],
      rows: [],
    });
    client.frames.length = 0;
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: assistantMessage("a1", {
          sessionID: "tstv1-a",
          replyTo: "u1",
        }),
      },
      { epoch: "ea", seq: 2 },
    );
    connections.content(
      "tstv1-a",
      partBlocks("a1", "before permission"),
      { epoch: "ea", seq: 3 },
    );
    await Promise.resolve();
    assertEquals(client.frames.filter((f) => f.t === "content"), []);
    assertEquals(
      client.frames.filter((f) => f.t === "content.head").length,
      1,
    );

    // User answers permission.reply on tstv1-a from tstv1-b -> arms tstv1-a!
    client.frames.length = 0;
    const windowId = requests.coordinator.window().id;
    await client.sendClient({
      t: "request",
      ref: {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        window: windowId,
      },
      method: "permission.reply",
      params: {
        sessionID: "tstv1-a",
        requestID: "perm-1",
        optionId: "allow_once",
      },
    });

    // Next live event seq 4 MUST bridge missed seq 2 and 3 in exact contiguous order (2, 3, 4)!
    connections.content(
      "tstv1-a",
      partBlocks("a1", "after permission"),
      { epoch: "ea", seq: 4 },
    );
    await Promise.resolve();
    const bridged = client.frames.filter((f) => f.t === "content");
    assertEquals(
      bridged.map((f) => f.t === "content" ? f.clock?.seq : -1),
      [2, 3, 4],
      "arming an already-behind session must replay missed journal entries contiguously before live frame",
    );

    // Client disconnects mid-response: armed lease MUST keep native subscription > 0!
    subCounts.length = 0;
    client.disconnect();
    assertEquals(
      subCounts.some(([id, count]) => id === "tstv1-a" && count === 0),
      false,
      "armed lease must not drop native subscription while turn is active",
    );

    // Response settles at seq 5 while disconnected.
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: contextDoneMessage("ctx-u1", "u1", "done", "tstv1-a"),
      },
      { epoch: "ea", seq: 5 },
    );
    assertEquals(connections.promptResponses.isArmed("tstv1-a"), false);

    // Client reconnects AFTER settlement (still viewing tstv1-b) from seq 4 ->
    // post-settlement watermark delivers missed seq 5 delta instead of head-miss!
    postSettleDelta = {
      from: {
        clock: { epoch: "ea", seq: 4 },
        version: { generation: 0, revision: 0 },
      },
      clock: { epoch: "ea", seq: 5 },
      events: [{
        clock: { epoch: "ea", seq: 5 },
        event: {
          op: "message.upsert",
          message: contextDoneMessage("ctx-u1", "u1", "done", "tstv1-a"),
        },
      }],
    };
    const reconnected = await openClient("tstv1-b");
    reconnected.frames.length = 0;
    await reconnected.sendClient({
      t: "subscribe",
      sessionID: "tstv1-a",
      from: {
        clock: { epoch: "ea", seq: 4 },
        version: { generation: 0, revision: 0 },
      },
    });
    const resume = reconnected.frames.find((f) =>
      f.t === "transcript.resume" && f.sessionID === "tstv1-a"
    );
    assert(resume && resume.t === "transcript.resume");
    assertEquals(resume.delta?.events.length, 1);
    assertEquals(
      reconnected.frames.filter((f) => f.t === "content.head"),
      [],
    );

    // Unbridgeable gap (brand-new client with only content.head, no lastFullClock):
    // stays on content.head instead of sending non-contiguous content that would trigger invalidate().
    const cold = await openClient("tstv1-b");
    await cold.sendClient({ t: "subscribe", sessionID: "tstv1-c" });
    cold.frames.length = 0;
    connections.content(
      "tstv1-c",
      partBlocks("c1", "unarmed head"),
      { epoch: "ec", seq: 1 },
    );
    await Promise.resolve();
    cold.frames.length = 0;
    connections.notePromptActivity("permission.reply", "tstv1-c");
    connections.content(
      "tstv1-c",
      partBlocks("c1", "armed after unbridgeable gap"),
      { epoch: "ec", seq: 2 },
    );
    await Promise.resolve();
    assertEquals(
      cold.frames.filter((f) => f.t === "content"),
      [],
      "unbridgeable gap must stay on content.head rather than emitting a gap frame",
    );
    assertEquals(
      cold.frames.filter((f) => f.t === "content.head").length,
      1,
    );

    // Single per-session order across background -> selected transition under backpressure.
    const switcher = await openClient("tstv1-b");
    await switcher.sendClient({ t: "subscribe", sessionID: "tstv1-d" });
    connections.notePromptActivity("session.prompt", "tstv1-d", {
      promptMessageID: "ud1",
    });
    switcher.frames.length = 0;
    (switcher.socket as unknown as { bufferedAmount: number }).bufferedAmount =
      10_000_000;
    connections.content(
      "tstv1-d",
      partBlocks("d1", "bg-1"),
      { epoch: "ed", seq: 1 },
    );
    connections.content(
      "tstv1-d",
      partBlocks("d1", "bg-2"),
      { epoch: "ed", seq: 2 },
    );
    await Promise.resolve();
    assertEquals(switcher.frames.filter((f) => f.t === "content"), []);
    await switcher.sendClient({
      t: "view",
      epoch: 2,
      selected: "tstv1-d",
      crumbs: [],
      rows: [],
    });
    connections.content(
      "tstv1-d",
      partBlocks("d1", "sel-3"),
      { epoch: "ed", seq: 3 },
    );
    assertEquals(
      switcher.frames.filter((f) => f.t === "content").map((f) =>
        f.t === "content" ? f.clock?.seq : -1
      ),
      [1, 2, 3],
      "selecting a backed-up armed session must promote queued background seq 1..2 ahead of urgent seq 3",
    );
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});

Deno.test("CodeRabbit fixes: SessionContentJournal cross-session LRU/byte bounds and session.error before assistant output", () => {
  // 1. Cross-session cap evicts least-recently-used session and preserves unbridgeable fallback.
  const bySessions = new SessionContentJournal({
    maxOps: 8,
    maxBytes: 64 * 1024,
    maxSessions: 2,
    maxTotalBytes: 64 * 1024,
  });
  bySessions.record("s1", { epoch: "e1", seq: 2 }, partBlocks("a1", "one"));
  bySessions.record("s2", { epoch: "e2", seq: 2 }, partBlocks("a2", "two"));
  // Touch s1 via sliceContiguous so s2 becomes the LRU victim.
  assertEquals(
    bySessions.sliceContiguous(
      "s1",
      { epoch: "e1", seq: 1 },
      { epoch: "e1", seq: 3 },
    )?.length,
    1,
  );
  bySessions.record("s3", { epoch: "e3", seq: 2 }, partBlocks("a3", "three"));
  assertEquals(bySessions.sessionCount, 2);
  assertEquals(
    bySessions.sliceContiguous(
      "s2",
      { epoch: "e2", seq: 1 },
      { epoch: "e2", seq: 3 },
    ),
    undefined,
    "LRU evicted session s2 must fall back to unbridgeable undefined",
  );
  assertEquals(
    bySessions.sliceContiguous(
      "s1",
      { epoch: "e1", seq: 1 },
      { epoch: "e1", seq: 3 },
    )?.length,
    1,
  );
  assertEquals(
    bySessions.sliceContiguous(
      "s3",
      { epoch: "e3", seq: 1 },
      { epoch: "e3", seq: 3 },
    )?.length,
    1,
  );

  // 2. Global total-byte cap evicts older sessions even when sessionCount <= maxSessions.
  const sample = partBlocks("m1", "x".repeat(400));
  const sampleBytes = new TextEncoder().encode(
    JSON.stringify({ clock: { epoch: "e1", seq: 2 }, event: sample }),
  ).byteLength;
  const byBytes = new SessionContentJournal({
    maxOps: 16,
    maxBytes: sampleBytes * 4,
    maxSessions: 10,
    maxTotalBytes: sampleBytes * 2 + 32,
  });
  byBytes.record("s1", { epoch: "e1", seq: 2 }, sample);
  byBytes.record("s2", { epoch: "e2", seq: 2 }, sample);
  assertEquals(byBytes.sessionCount, 2);
  byBytes.record("s3", { epoch: "e3", seq: 2 }, sample);
  assert(byBytes.totalBytes <= sampleBytes * 2 + 32);
  assertEquals(
    byBytes.sliceContiguous(
      "s1",
      { epoch: "e1", seq: 1 },
      { epoch: "e1", seq: 3 },
    ),
    undefined,
    "oldest session s1 must be evicted to satisfy global total-byte cap",
  );
  assertEquals(byBytes.sessionCount, 2);
  byBytes.clear();
  assertEquals(byBytes.sessionCount, 0);
  assertEquals(byBytes.totalBytes, 0);

  // 3. Real session.error before any assistant output pops oldest pending prompt
  //    so a failed prompt retires instead of wedging armed until TTL, while
  //    preserving queued prompts behind it.
  const registry = new PromptResponseRegistry();
  registry.arm("s-fail", { promptMessageID: "u1" });
  registry.observeContent(
    "s-fail",
    { op: "session.error", error: "provider rate limit" },
    "busy",
    { epoch: "ef", seq: 1 },
  );
  assertEquals(
    registry.isArmed("s-fail"),
    false,
    "single prompt failing before assistant output must disarm immediately",
  );

  // Two prompts armed (u1 active, u2 queued behind u1): error before assistant
  // output pops u1 and keeps u2 armed until u2's turn completes.
  registry.arm("s-queued", { promptMessageID: "u1" });
  registry.arm("s-queued", { promptMessageID: "u2" });
  registry.observeContent(
    "s-queued",
    { op: "session.error", error: "u1 failed immediately" },
    "busy",
    { epoch: "eq", seq: 1 },
  );
  assertEquals(
    registry.isArmed("s-queued"),
    true,
    "queued prompt u2 behind failed u1 must stay armed",
  );
  assertEquals([...registry.window("s-queued")!.pendingPromptIDs], ["u2"]);
  registry.observeContent(
    "s-queued",
    {
      op: "message.upsert",
      message: assistantMessage("a2", { sessionID: "s-queued", replyTo: "u2" }),
    },
    "busy",
    { epoch: "eq", seq: 2 },
  );
  registry.observeContent(
    "s-queued",
    {
      op: "message.upsert",
      message: contextDoneMessage("ctx-u2", "u2", "done", "s-queued"),
    },
    "busy",
    { epoch: "eq", seq: 3 },
  );
  assertEquals(registry.isArmed("s-queued"), false);

  // Prompt u2 queued behind an already-busy session (u1 not armed by us):
  // error for u1 before any assistant event preserves u2.
  registry.arm("s-busy-q", { promptMessageID: "u2", sessionBusy: true });
  registry.observeContent(
    "s-busy-q",
    { op: "session.error", error: "prior turn failed" },
    "busy",
    { epoch: "eb", seq: 1 },
  );
  assertEquals(registry.isArmed("s-busy-q"), true);
  assertEquals([...registry.window("s-busy-q")!.pendingPromptIDs], ["u2"]);
});

test("Connections CodeRabbit fixes: disconnect->handover->arm->settle retires lease, maintenance prunes expired leases, and replay never resurrects removed CollapsedPartCache entries", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const subCalls: [string, number][] = [];
  let resumeDeltaForA: import("@otk/protocol").TranscriptDelta | undefined;
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions(id, count) {
        subCalls.push([id, count]);
      },
      resumeTranscript: (id) => id === "tstv1-a" ? resumeDeltaForA : undefined,
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  const collapsedParts = new CollapsedPartCache();
  const requests = await requestServices(rpc, db);
  const shortSilence = {
    ...requests,
    policy: { ...requests.policy, silencems: 30 },
    server: { build: "test", instance: "test" },
  };
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    shortSilence,
    [],
    undefined,
    undefined,
    undefined,
    collapsedParts,
  );

  const openClient = async (selected: string) => {
    const frames: ServerFrame[] = [];
    let onclose: (() => void) | null = null;
    let readyState: number = WebSocket.OPEN;
    const socket = {
      get readyState() {
        return readyState;
      },
      bufferedAmount: 0,
      close() {
        readyState = WebSocket.CLOSED;
      },
      send(data: string) {
        frames.push(JSON.parse(data));
      },
      onmessage: null,
      get onclose() {
        return onclose;
      },
      set onclose(fn: (() => void) | null) {
        onclose = fn;
      },
    } as unknown as WebSocket;
    connections.accept(socket);
    const sendClient = async (frame: unknown) => {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    };
    await sendClient({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, selected, crumbs: [], rows: [] },
      transcriptResume: true,
      contentHead: true,
    });
    return {
      frames,
      sendClient,
      disconnect: () => {
        socket.close();
        onclose?.();
      },
    };
  };

  try {
    // 1. Disconnect -> detached handover -> arm during handover -> settle ->
    //    settlement handover expires -> native subscription retires to 0 (no leak!).
    const c1 = await openClient("tstv1-a");
    await c1.sendClient({ t: "subscribe", sessionID: "tstv1-a" });
    subCalls.length = 0;

    c1.disconnect();
    // Still inside detached handover (silencems=30ms), subscription not yet dropped.
    assertEquals(subCalls, []);

    // Arm during active handover (e.g. ledger handoff or HTTP prompt).
    connections.notePromptActivity("session.prompt", "tstv1-a", {
      promptMessageID: "u-handover",
    });
    // Wait past original handover window -> armed lease keeps subscription alive.
    await new Promise((r) => setTimeout(r, 50));
    assertEquals(
      subCalls.some(([id, count]) => id === "tstv1-a" && count === 0),
      false,
    );

    // Settle the armed turn while 0 clients are connected.
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: contextDoneMessage("ctx-ho", "u-handover", "done", "tstv1-a"),
      },
      { epoch: "eh", seq: 1 },
    );
    // Wait past settlement handover window -> native subscription MUST retire to 0!
    await new Promise((r) => setTimeout(r, 60));
    assertEquals(
      subCalls.some(([id, count]) => id === "tstv1-a" && count === 0),
      true,
      "clearing departed client count when arming during handover must allow post-settlement retirement to 0",
    );

    // 2. Connections.maintenance() prunes expired idle armed windows and releases their leases.
    subCalls.length = 0;
    connections.notePromptActivity("session.prompt", "tstv1-stale", {
      promptMessageID: "u-stale",
    });
    assertEquals(connections.promptResponses.isArmed("tstv1-stale"), true);
    assertEquals(
      subCalls.some(([id, count]) => id === "tstv1-stale" && count === 1),
      true,
    );
    // Age the window past TTL and run Connections.maintenance().
    const win = connections.promptResponses.window("tstv1-stale") as {
      armedAt: number;
    };
    win.armedAt = Date.now() - 60 * 60 * 1000;
    subCalls.length = 0;
    connections.maintenance();
    assertEquals(connections.promptResponses.isArmed("tstv1-stale"), false);
    assertEquals(
      subCalls.some(([id, count]) => id === "tstv1-stale" && count === 0),
      true,
      "Connections.maintenance() must prune expired armed leases and retire native subscriptions",
    );

    // 3. Historical gap-bridge replay and reconnect resume replay must NOT resurrect
    //    a removed part in CollapsedPartCache!
    const c2 = await openClient("tstv1-a");
    await c2.sendClient({ t: "subscribe", sessionID: "tstv1-a" });
    await c2.sendClient({ t: "subscribe", sessionID: "tstv1-b" });
    // Establish contiguous clock seq 1 on tstv1-a while selected.
    connections.content(
      "tstv1-a",
      { op: "message.upsert", message: userMessage("u1", "tstv1-a") },
      { epoch: "er", seq: 1 },
    );
    // Switch away to tstv1-b while unarmed.
    await c2.sendClient({
      t: "view",
      epoch: 2,
      selected: "tstv1-b",
      crumbs: [],
      rows: [],
    });
    const bigOutput = "removed tool output\n".repeat(200);
    const bulkyTool = bulkyBashToolPart("p-removed", bigOutput, "completed");
    // Unarmed seq 2 emits bulky tool (recorded in journal, head sent), seq 3 removes it!
    connections.content(
      "tstv1-a",
      { op: "part.upsert", messageID: "a1", part: bulkyTool },
      { epoch: "er", seq: 2 },
    );
    connections.content(
      "tstv1-a",
      { op: "part.remove", messageID: "a1", partID: "p-removed" },
      { epoch: "er", seq: 3 },
    );
    await Promise.resolve();
    assertEquals(collapsedParts.get("tstv1-a", "a1", "p-removed"), undefined);

    // Now arm tstv1-a and emit seq 4 -> gap bridge replays seq 2 (collapsed) + seq 3 + seq 4,
    // WITHOUT resurrecting p-removed in CollapsedPartCache!
    connections.notePromptActivity("permission.reply", "tstv1-a");
    connections.content(
      "tstv1-a",
      partBlocks("a1", "after remove"),
      { epoch: "er", seq: 4 },
    );
    await Promise.resolve();
    assertEquals(
      collapsedParts.get("tstv1-a", "a1", "p-removed"),
      undefined,
      "gap-bridge replay must not resurrect a removed part in CollapsedPartCache",
    );

    // Same for reconnect resume replay of historical bulky tool part:
    resumeDeltaForA = {
      from: {
        clock: { epoch: "er", seq: 1 },
        version: { generation: 0, revision: 0 },
      },
      clock: { epoch: "er", seq: 2 },
      events: [{
        clock: { epoch: "er", seq: 2 },
        event: { op: "part.upsert", messageID: "a1", part: bulkyTool },
      }],
    };
    const c3 = await openClient("tstv1-b");
    await c3.sendClient({
      t: "subscribe",
      sessionID: "tstv1-a",
      from: {
        clock: { epoch: "er", seq: 1 },
        version: { generation: 0, revision: 0 },
      },
    });
    assertEquals(
      collapsedParts.get("tstv1-a", "a1", "p-removed"),
      undefined,
      "reconnect resume replay must not resurrect a removed part in CollapsedPartCache",
    );
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});

Deno.test("2.453a pure helpers: armedDeliveryLimits, resolveOrderedLaneOps/Bytes, unclocked compaction, tier receipt, and 30m watermark TTL", async () => {
  // Production replayops=128 scales up to >= 2048; small test policies stay exact.
  assertEquals(
    resolveOrderedLaneOps(128),
    Math.max(128 * 16, ARMED_ORDERED_MIN_OPS),
  );
  assertEquals(resolveOrderedLaneOps(256), 4096);
  assertEquals(resolveOrderedLaneOps(10), 10);
  assertEquals(resolveOrderedLaneOps(64), 64);
  assertEquals(resolveOrderedLaneOps(128, 42), 42);

  // Production replaybytes >= 4 MiB scales up to >= 8 MiB; small test policies stay exact.
  assertEquals(
    resolveOrderedLaneBytes(4 * 1024 * 1024),
    ARMED_ORDERED_MIN_BYTES,
  );
  assertEquals(resolveOrderedLaneBytes(6 * 1024 * 1024), 12 * 1024 * 1024);
  assertEquals(resolveOrderedLaneBytes(64 * 1024), 64 * 1024);
  assertEquals(resolveOrderedLaneBytes(4 * 1024 * 1024, 1024), 1024);

  assertEquals(
    armedDeliveryLimits({ replayops: 128, replaybytes: 4 * 1024 * 1024 }),
    {
      maxOrderedOps: 2048,
      maxOrderedBytes: 8 * 1024 * 1024,
      journalMaxOps: 2048,
      journalMaxBytes: 8 * 1024 * 1024,
    },
  );
  assertEquals(
    armedDeliveryLimits({ replayops: 10, replaybytes: 64 * 1024 }),
    {
      maxOrderedOps: 10,
      maxOrderedBytes: 64 * 1024,
      journalMaxOps: 10,
      journalMaxBytes: 64 * 1024,
    },
  );

  // Honest delivery tier helper.
  assertEquals(resolveDeliveryTier(0, 0), undefined);
  assertEquals(resolveDeliveryTier(1, 0), "full");
  assertEquals(resolveDeliveryTier(1, 2), "full");
  assertEquals(resolveDeliveryTier(0, 2), "head");

  // 30-minute default settled watermark TTL.
  assertEquals(DEFAULT_SETTLED_WATERMARK_TTL_MS, 30 * 60 * 1000);
  const watermark = {
    sessionID: "s1",
    settledAt: 1_000,
    clock: { epoch: "e1", seq: 10 },
  };
  assertEquals(
    shouldResumeSettledResponse(
      watermark,
      { epoch: "e1", seq: 9 },
      1_000 + 25 * 60 * 1000,
    ),
    true,
  );
  assertEquals(
    shouldResumeSettledResponse(
      watermark,
      { epoch: "e1", seq: 9 },
      1_000 + 31 * 60 * 1000,
    ),
    false,
  );

  // Unclocked compaction keys and ConnectionOutbox in-place replacement.
  assertEquals(
    canCompactUnclockedOrdered({
      op: "part.upsert",
      messageID: "m1",
      part: { kind: "text", id: "p1", blocks: [], synthetic: false },
    }),
    "part.upsert:m1:p1",
  );
  assertEquals(
    canCompactUnclockedOrdered({
      op: "message.upsert",
      message: assistantMessage("a1"),
    }),
    "message.upsert:a1",
  );
  assertEquals(
    canCompactUnclockedOrdered({
      op: "message.upsert",
      message: assistantMessage("a1"),
      restart: true,
    }),
    undefined,
  );
  assertEquals(
    canCompactUnclockedOrdered(partBlocks("a1", "chunk")),
    undefined,
  );

  assertEquals(
    findCompactOrderedIndex(
      [
        { key: "k1", compactKey: "part.upsert:m1:p1" },
        { key: "k1" },
        { key: "k2", compactKey: "part.upsert:m1:p1" },
      ],
      "k1",
      "part.upsert:m1:p1",
    ),
    0,
  );
  assertEquals(
    findCompactOrderedIndex([{ key: "k1" }], "k1", "part.upsert:m1:p1"),
    -1,
  );

  const sent: string[] = [];
  let buffered = 10_000;
  const deferred: (() => void)[] = [];
  const outbox = new ConnectionOutbox({
    open: () => true,
    bufferedAmount: () => buffered,
    bufferedBulkLimit: 1024,
    maxOrderedOps: 3,
    maxOrderedBytes: 1024,
    send: (p) => sent.push(p),
    nextBulk: () => undefined,
    defer: (run) => {
      deferred.push(run);
      return () => {};
    },
  });
  // Clocked frames (no compactKey) stay distinct; unclocked frames compact in place.
  assertEquals(outbox.ordered("content:s1", "clock-1"), true);
  assertEquals(
    outbox.ordered("content:s1", "unclocked-v1", "part.upsert:m1:p1"),
    true,
  );
  assertEquals(outbox.ordered("content:s1", "clock-2"), true);
  assertEquals(outbox.orderedCount, 3);
  // Queue is at maxOrderedOps=3, yet compacting the existing unclocked key succeeds in place!
  assertEquals(
    outbox.ordered("content:s1", "unclocked-v2", "part.upsert:m1:p1"),
    true,
  );
  assertEquals(outbox.orderedCount, 3);
  await Promise.resolve();
  buffered = 0;
  deferred.shift()?.();
  assertEquals(sent, ["clock-1", "unclocked-v2", "clock-2"]);
  outbox.close();
});

test("Connections delivers 750-op armed background turn contiguously as tier:full and logs honest tier:head on unarmed/overflow", async () => {
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  const collapsedParts = new CollapsedPartCache();
  const requests = await requestServices(rpc, db);
  const prodConnections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    { ...fixtureMessagePolicy, replayops: 128, replaybytes: 4 * 1024 * 1024 },
    { ...requests, server: { build: "test", instance: "test" } },
    [],
    undefined,
    undefined,
    undefined,
    collapsedParts,
  );
  const smallConnections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    { ...fixtureMessagePolicy, replayops: 4, replaybytes: 64 * 1024 },
    { ...requests, server: { build: "test", instance: "test" } },
  );

  const openClient = async (conn: Connections, selected: string) => {
    const frames: ServerFrame[] = [];
    let readyState: number = WebSocket.OPEN;
    const socket = {
      get readyState() {
        return readyState;
      },
      bufferedAmount: 0,
      close() {
        readyState = WebSocket.CLOSED;
      },
      send(data: string) {
        frames.push(JSON.parse(data));
      },
      onmessage: null,
      onclose: null,
    } as unknown as WebSocket;
    conn.accept(socket);
    const sendClient = async (frame: unknown) => {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    };
    await sendClient({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, selected, crumbs: [], rows: [] },
      transcriptResume: true,
      contentHead: true,
    });
    return { frames, socket, sendClient };
  };

  try {
    // 1. 750-op armed background turn (including bulky completed tool outputs) under
    //    production policy (replayops=128) queues and delivers contiguously without
    //    overflowing to content.head, logging honest tier: "full".
    const bgClient = await openClient(prodConnections, "tstv1-b");
    await bgClient.sendClient({ t: "subscribe", sessionID: "tstv1-a" });
    await bgClient.sendClient({ t: "subscribe", sessionID: "tstv1-b" });
    prodConnections.notePromptActivity("session.prompt", "tstv1-a", {
      promptMessageID: "u-750",
    });
    bgClient.frames.length = 0;

    // Hold backpressure during the entire 750-op burst so all 750 frames sit in the ordered lane!
    (bgClient.socket as unknown as { bufferedAmount: number }).bufferedAmount =
      10_000_000;
    const bulkyOutput = "tool line payload\n".repeat(400);
    for (let seq = 1; seq <= 749; seq++) {
      const event: ContentOp = seq % 50 === 0
        ? {
          op: "part.upsert",
          messageID: `a-${seq}`,
          part: bulkyBashToolPart(`tool-${seq}`, bulkyOutput, "completed"),
        }
        : partBlocks("a-1", `chunk-${seq}`);
      prodConnections.content("tstv1-a", event, { epoch: "e750", seq });
    }
    prodConnections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: contextDoneMessage("ctx-750", "u-750", "done", "tstv1-a"),
      },
      { epoch: "e750", seq: 750 },
    );

    const lastReceipt = prodConnections.contentDelivery.get("tstv1-a").last;
    assertEquals(lastReceipt?.tier, "full");
    assertEquals(lastReceipt?.recipients, 1);
    assertEquals(lastReceipt?.fullRecipients, 1);
    assertEquals(lastReceipt?.headRecipients, 0);
    assertEquals(lastReceipt?.reason, "window-retired:turn-settlement");

    // Release backpressure and wait for deferred outbox drain.
    (bgClient.socket as unknown as { bufferedAmount: number }).bufferedAmount =
      0;
    await new Promise((r) => setTimeout(r, 30));

    const contentFrames = bgClient.frames.filter((f) =>
      f.t === "content" && f.sessionID === "tstv1-a"
    );
    const headFrames = bgClient.frames.filter((f) =>
      f.t === "content.head" && f.sessionID === "tstv1-a"
    );
    assertEquals(
      headFrames.length,
      0,
      "750-op armed turn must never downgrade to content.head",
    );
    assertEquals(contentFrames.length, 750);
    assertEquals(
      contentFrames.map((f) => f.t === "content" ? f.clock?.seq : -1),
      Array.from({ length: 750 }, (_, i) => i + 1),
      "all 750 clocked frames must arrive strictly contiguous",
    );
    // Bulky tool outputs were collapsed and cached in shared CollapsedPartCache.
    assert(collapsedParts.get("tstv1-a", "a-50", "tool-50"));

    // 2. Unarmed background session logs honest tier: "head".
    const unarmedClient = await openClient(prodConnections, "tstv1-b");
    await unarmedClient.sendClient({ t: "subscribe", sessionID: "tstv1-c" });
    prodConnections.content(
      "tstv1-c",
      {
        op: "message.upsert",
        message: assistantMessage("a-unarmed", { sessionID: "tstv1-c" }),
      },
      { epoch: "ec", seq: 1 },
    );
    const headReceipt = prodConnections.contentDelivery.get("tstv1-c").last;
    assertEquals(headReceipt?.tier, "head");
    assertEquals(headReceipt?.recipients, 1);
    assertEquals(headReceipt?.fullRecipients, 0);
    assertEquals(headReceipt?.headRecipients, 1);
    assertEquals(headReceipt?.reason, "unarmed");

    // 3. Mixed recipients (1 selected + 1 unarmed background) logs full=1, head=1, tier="full".
    const selectedClient = await openClient(prodConnections, "tstv1-c");
    await selectedClient.sendClient({ t: "subscribe", sessionID: "tstv1-c" });
    prodConnections.content(
      "tstv1-c",
      {
        op: "message.upsert",
        message: assistantMessage("a-mixed", { sessionID: "tstv1-c" }),
      },
      { epoch: "ec", seq: 2 },
    );
    const mixedReceipt = prodConnections.contentDelivery.get("tstv1-c").last;
    assertEquals(mixedReceipt?.tier, "full");
    assertEquals(mixedReceipt?.recipients, 2);
    assertEquals(mixedReceipt?.fullRecipients, 1);
    assertEquals(mixedReceipt?.headRecipients, 1);

    // 4. Genuine small-policy outbox overflow logs honest tier: "head" (never "full").
    const overflowClient = await openClient(smallConnections, "tstv1-b");
    await overflowClient.sendClient({ t: "subscribe", sessionID: "tstv1-a" });
    smallConnections.notePromptActivity("session.prompt", "tstv1-a", {
      promptMessageID: "u-ov",
    });
    (overflowClient.socket as unknown as { bufferedAmount: number })
      .bufferedAmount = 10_000_000;
    for (let seq = 1; seq <= 5; seq++) {
      smallConnections.content(
        "tstv1-a",
        partBlocks("a-ov", `ov-${seq}`),
        { epoch: "eov", seq },
      );
    }
    const overflowReceipt =
      smallConnections.contentDelivery.get("tstv1-a").last;
    assertEquals(overflowReceipt?.tier, "head");
    assertEquals(overflowReceipt?.recipients, 1);
    assertEquals(overflowReceipt?.fullRecipients, 0);
    assertEquals(overflowReceipt?.headRecipients, 1);
    assertEquals(overflowReceipt?.reason, "armed:outbox-overflow");

    // A historical idle replay must not change delivery for any arm source.
    for (const mode of ["prompt-id", "prompt", "continuation"]) {
      const at = Date.now();
      const turn = `msg_new_${mode}`;
      prodConnections.promptResponses.arm("tstv1-a", {
        ...(mode === "prompt-id" ? { promptMessageID: turn } : {}),
        continuation: mode === "continuation",
      });
      prodConnections.content("tstv1-a", {
        op: "message.upsert",
        message: userMessage(turn),
      });
      const before = prodConnections.promptResponses.window("tstv1-a")!;
      const pending = [...before.pendingPromptIDs];
      const queued = before.queuedTurns;
      prodConnections.content("tstv1-a", {
        op: "message.upsert",
        message: contextDoneMessage(
          "msg_old_idle",
          "msg_old",
          "done",
          "tstv1-a",
          at - 180_000,
        ),
      });
      assertEquals(
        prodConnections.contentDelivery.get("tstv1-a").last?.reason,
        "settlement-ignored:historical",
      );
      assertEquals([...before.pendingPromptIDs], pending);
      assertEquals(before.queuedTurns, queued);
      assertEquals(prodConnections.promptResponses.isArmed("tstv1-a"), true);
      prodConnections.content("tstv1-a", {
        op: "message.upsert",
        message: assistantMessage("a_new", { replyTo: turn }),
      });
      const receipt = prodConnections.contentDelivery.get("tstv1-a").last;
      assertEquals(receipt?.tier, "full");
      assertEquals(receipt?.fullRecipients, 1);
      assertEquals(receipt?.headRecipients, 0);
      prodConnections.content("tstv1-a", {
        op: "message.upsert",
        message: contextDoneMessage("ctx_new", turn),
      });
      assertEquals(prodConnections.promptResponses.isArmed("tstv1-a"), false);
      prodConnections.content("tstv1-a", textPartUpsert("a_new"));
      assertEquals(
        prodConnections.contentDelivery.get("tstv1-a").last?.reason,
        "unarmed:retired(turn-settlement)",
      );
    }
    prodConnections.promptResponses.arm("tstv1-a", { continuation: true });
    prodConnections.promptResponses.observeIndex({
      id: "tstv1-a",
      status: "idle",
    }, { status: "busy" });
    await Promise.resolve();
    prodConnections.content("tstv1-a", textPartUpsert("a_new"));
    assertEquals(
      prodConnections.contentDelivery.get("tstv1-a").last?.reason,
      "unarmed:retired(index-idle)",
    );
  } finally {
    prodConnections.close();
    smallConnections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});

test("Addendum 1: collapseBridgedContentEvents and #bridgeConnectionGap never resurrect parts removed or replaced by the live event", async () => {
  // 1. Pure unit test for collapseBridgedContentEvents.
  const cache = new CollapsedPartCache();
  const bigV1 = "bridged bulky output v1\n".repeat(200);
  const bigV2 = "live bulky output v2\n".repeat(200);
  const toolV1 = bulkyBashToolPart("p-bridge", bigV1, "completed");
  const toolV2 = bulkyBashToolPart("p-bridge", bigV2, "completed");

  // Bridged uncollapsed upsert followed by live part.remove -> cache must remain empty!
  const bridgedRemove = collapseBridgedContentEvents(
    "s1",
    [{
      clock: { epoch: "e1", seq: 2 },
      event: { op: "part.upsert", messageID: "m1", part: toolV1 },
    }],
    { op: "part.remove", messageID: "m1", partID: "p-bridge" },
    cache,
  );
  assertEquals(bridgedRemove.length, 1);
  assert(
    bridgedRemove[0].event.op === "part.upsert" &&
      bridgedRemove[0].event.part.kind === "tool" &&
      bridgedRemove[0].event.part.call.collapsed === true,
  );
  assertEquals(
    cache.get("s1", "m1", "p-bridge"),
    undefined,
    "bridged upsert must never resurrect a part removed by the triggering live event",
  );

  // Bridged upsert + bridged remove followed by unrelated live event -> cache stays empty!
  collapseBridgedContentEvents(
    "s1",
    [
      {
        clock: { epoch: "e1", seq: 2 },
        event: { op: "part.upsert", messageID: "m1", part: toolV1 },
      },
      {
        clock: { epoch: "e1", seq: 3 },
        event: { op: "part.remove", messageID: "m1", partID: "p-bridge" },
      },
    ],
    partBlocks("m1", "unrelated text"),
    cache,
  );
  assertEquals(cache.get("s1", "m1", "p-bridge"), undefined);

  // Bridged upsert v1 followed by newer live bulky upsert v2 -> cache retains v2 (not stale v1)!
  collapseBridgedContentEvents(
    "s1",
    [{
      clock: { epoch: "e1", seq: 2 },
      event: { op: "part.upsert", messageID: "m1", part: toolV1 },
    }],
    { op: "part.upsert", messageID: "m1", part: toolV2 },
    cache,
  );
  const cachedV2 = cache.get("s1", "m1", "p-bridge");
  assert(cachedV2 && cachedV2.kind === "tool" && cachedV2.call.tool === "bash");
  assertEquals(cachedV2.call.output, bigV2);

  // 2. End-to-end Connections #bridgeConnectionGap (resumeTranscript fallback) when
  //    live event removes a part whose uncollapsed bulky upsert was in the missed gap.
  const db = new OtkDb(await fixture(), [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  let resumeDelta: import("@otk/protocol").TranscriptDelta | undefined;
  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      resumeTranscript: (id) => id === "tstv1-a" ? resumeDelta : undefined,
      identities: () => Promise.resolve([]),
      getSession: () => Promise.reject(new Error("not requested")),
      createSession: () => Promise.reject(new Error("not requested")),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
    },
    capabilities: {},
  };
  const rpc = new RpcRegistry(backend, db);
  const collapsedParts = new CollapsedPartCache();
  const requests = await requestServices(rpc, db);
  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    { ...fixtureMessagePolicy, replayops: 1, replaybytes: 4096 },
    { ...requests, server: { build: "test", instance: "test" } },
    [],
    undefined,
    undefined,
    undefined,
    collapsedParts,
  );
  try {
    const frames: ServerFrame[] = [];
    const socket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      close() {},
      send(data: string) {
        frames.push(JSON.parse(data));
      },
      onmessage: null,
      onclose: null,
    } as unknown as WebSocket;
    connections.accept(socket);
    const sendClient = async (frame: unknown) => {
      await socket.onmessage!.call(
        socket,
        new MessageEvent("message", { data: JSON.stringify(frame) }),
      );
    };
    await sendClient({
      t: "hello",
      protocol: PROTOCOL_VERSION,
      view: { epoch: 1, selected: "tstv1-b", crumbs: [], rows: [] },
      transcriptResume: true,
      contentHead: true,
    });
    // Establish cursor with version + omitted=true at seq 1 via subscribe with from -> head-miss.
    resumeDelta = {
      from: {
        clock: { epoch: "eg", seq: 1 },
        version: { generation: 1, revision: 0 },
      },
      clock: { epoch: "eg", seq: 2 },
      events: [{
        clock: { epoch: "eg", seq: 2 },
        event: { op: "part.upsert", messageID: "a1", part: toolV1 },
      }],
    };
    await sendClient({
      t: "subscribe",
      sessionID: "tstv1-a",
      from: {
        clock: { epoch: "eg", seq: 1 },
        version: { generation: 1, revision: 0 },
      },
    });
    // Switch to tstv1-a (selected) and receive live seq 3 part.remove for p-bridge.
    await sendClient({
      t: "view",
      epoch: 2,
      selected: "tstv1-a",
      crumbs: [],
      rows: [],
    });
    connections.content(
      "tstv1-a",
      { op: "part.remove", messageID: "a1", partID: "p-bridge" },
      { epoch: "eg", seq: 3 },
    );
    assertEquals(
      collapsedParts.get("tstv1-a", "a1", "p-bridge"),
      undefined,
      "#bridgeConnectionGap via resumeTranscript must not resurrect part removed by live seq 3",
    );
  } finally {
    connections.close();
    await requests.coordinator.stop();
    await db.close();
  }
});
