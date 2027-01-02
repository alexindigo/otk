// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { markdown } from "@otk/content";
import type {
  MessageFact,
  SessionFact,
  SessionID,
  StreamID,
} from "@otk/contract";
import type { HarnessSink, TranscriptIngress } from "@otk/harness";
import {
  type ContentOp,
  type HelperSummary,
  knownDerived,
  type Message,
  reduceMessage,
  type SessionMetadata,
} from "@otk/protocol";
import {
  createReportBridge,
  harnessStatusFor,
  mergeSessionMetadata,
  messageFactToMessage,
  pageHelperSummary,
  partFactToPart,
  requestFactToOp,
  retireDetachedRequests,
  sessionFactToMetadata,
  settledReplyFact,
  shouldRecordUnsubscribedReceipt,
  shouldRepairMissingMessage,
  shouldShowToolFileUri,
  snapshotRange,
  snapshotRemovals,
  staleCheckpointParts,
  toolImageInlineSrc,
} from "../../../../core/reports/bridge.ts";
import { ManualClock } from "../../../support/manual-clock.ts";
import { IndexStore } from "../../../../core/index/store.ts";
import { buildMessagePage } from "../../../../core/reports/message-page.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";
import { heldOperation } from "../../../../core/held-transcript-input.ts";
import {
  usageReadFacts,
  usageSnapshot,
} from "../../../../core/reports/hosted-reads.ts";
import { UsageLedger } from "@otk/protocol";

const session = "tstv1-a" as SessionID;
const other = "tstv1-b" as SessionID;

Deno.test("hosted usage preserves totals while normalizing missing and legacy empty models", () => {
  const call = {
    id: "reply",
    turnID: "prompt",
    tokens: { input: 2, output: 3, reasoning: 1, cache: { read: 4, write: 5 } },
    cost: 0.5,
    completed: true,
  };
  const model = { provider: "provider", model: "reported" };
  const detail = new UsageLedger(session, [
    call,
    { ...call, id: "empty", model: { provider: "backend", model: " " } },
    { ...call, id: "known", model },
  ]).detail("prompt");
  const facts = usageReadFacts(detail);
  assertEquals(facts.calls.map(({ id }) => id), ["empty", "known", "reply"]);
  assertEquals(facts.calls[0].model, { model: "" });
  assertEquals(facts.calls[1].model, model);
  assertEquals(facts.calls[2].model, { model: "" });
  const restored = usageSnapshot(session, "prompt", facts, 1);
  assertEquals(restored.calls.map(({ model }) => model), [
    undefined,
    model,
    undefined,
  ]);
  assertEquals(restored.summary.calls, 3);
  assertEquals(restored.summary.tokens, {
    input: 6,
    output: 9,
    reasoning: 3,
    cache: { read: 12, write: 15 },
  });
  assertEquals(restored.summary.cost, 1.5);
  assertEquals(restored.summary, detail.summary);
  const legacy = usageSnapshot(session, "prompt", {
    calls: [{ ...facts.calls[0], model: { provider: "backend", model: "" } }],
  }, 2);
  assertEquals(legacy.calls[0].model, undefined);
  assertEquals(legacy.summary.tokens, call.tokens);
  assertEquals(legacy.summary.cost, 0.5);
});

Deno.test("assistant projection omits missing and legacy empty models", () => {
  for (
    const model of [undefined, { provider: "provider", model: "" }, {
      provider: "provider",
      model: " ",
    }]
  ) {
    const message = messageFactToMessage(session, {
      id: "reply",
      role: "assistant",
      model,
      time: { created: 1 },
      parts: [],
    });
    assertEquals("model" in message, false);
  }
  const model = { provider: "provider", model: "reported" };
  const message = messageFactToMessage(session, {
    id: "reported",
    role: "assistant",
    model,
    time: { created: 1 },
    parts: [],
  });
  assert(message.role === "assistant");
  assertEquals(message.model, model);
});

Deno.test("message facts preserve native inbox delivery mode but not unknown modes", function () {
  const fact: MessageFact = {
    id: "msg_reserved",
    role: "user",
    correlation: "msg_reserved",
    time: { created: 1 },
    parts: [],
  };
  for (const deliveryMode of ["queue", "steer", "future", undefined]) {
    const message = messageFactToMessage(session, { ...fact, deliveryMode });
    assert(message.role === "user");
    assertEquals(message.id, fact.id);
    assertEquals(
      message.inbox,
      deliveryMode === "queue" || deliveryMode === "steer"
        ? { delivery: deliveryMode }
        : undefined,
    );
  }
});

Deno.test("correlated inbox promotion stays under one message identity", function () {
  const { bridge } = fixture();
  const { stream } = bridge.open({});
  const id = "msg_reserved";
  const fact: MessageFact = {
    id,
    role: "user",
    correlation: id,
    time: { created: 1 },
    parts: [],
  };
  bridge.transcript({
    stream,
    session,
    upsert: { messages: [{ ...fact, deliveryMode: "steer" }] },
  });
  assertEquals(bridge.deliveryFor({ session, correlation: id }), {
    message: id,
    state: "queued",
  });
  bridge.transcript({ stream, session, upsert: { messages: [fact] } });
  assertEquals(bridge.deliveryFor({ session, correlation: id }), {
    message: id,
    state: "started",
  });
  bridge.transcript({ stream, session, remove: { messages: ["unknown"] } });
  assertEquals(
    bridge.deliveryFor({ session, correlation: "unknown" }),
    undefined,
  );
});

Deno.test("report projection preserves structured execution and record failures", function () {
  const failure = {
    code: "provider.auth",
    retry: "none" as const,
    diagnosticID: "diagnostic",
    facts: { runVerdict: true as const, reason: "Usage limit reached" },
  };
  const message = messageFactToMessage(session, {
    id: "failure",
    role: "context",
    time: { created: 10 },
    runStatus: {
      turnID: "prompt",
      at: 10,
      state: "failed",
      cause: "Usage limit reached",
    },
    runFailure: failure,
    parts: [{ kind: "external", id: "failure:record", publicFailure: failure }],
  });
  assert(message.role === "context" && message.runStatus?.state === "failed");
  assertEquals(message.runStatus.failure, failure);
  const part = message.parts[0];
  assert(part.kind === "external");
  assertEquals(part.failure, failure);
});

Deno.test("reported prompt text stays literal and unstamped across snapshots", function () {
  const { publication, ops, bridge, stream } = liveFixture();
  publication.subscriptions(session, 1);
  bridge.transcript({
    stream,
    session,
    snapshot: {
      messages: [{
        id: "prompt",
        role: "user",
        time: { created: 1 },
        parts: [{ kind: "text", id: "prompt:text", text: "*literal*" }],
      }],
    },
  });
  const row = ops.find((op) => op.op === "message.upsert");
  assert(row?.op === "message.upsert");
  const part = row.message.parts[0];
  assert(part.kind === "text");
  assertEquals(part.blocks, [{
    b: "paragraph",
    inline: [{ i: "text", text: "*literal*" }],
  }]);
  assertEquals(part.stream, undefined);
});

Deno.test("reported external shell activity retains literal output", function () {
  const part = partFactToPart({
    id: "shell",
    kind: "external",
    name: "test/shell",
    activity: {
      kindLabel: "Shell result",
      title: "Shell",
      layout: "row",
      category: "record",
      tone: "normal",
      work: { kind: "shell" },
      body: "# literal\n",
    },
  });
  assert(part.kind === "external");
  assertEquals(part.activity?.body, [{ b: "code", text: "# literal\n" }]);
  assertEquals(part.activity?.work, { kind: "shell" });
});

function fixture(members: string[] = []) {
  const calls: unknown[][] = [];
  const retirements: unknown[][] = [];
  const deleting = new Set<string>();
  const sink = {
    connection: function connection(state, problem) {
      calls.push(
        problem ? ["connection", state, problem] : ["connection", state],
      );
    },
    error: function error(value) {
      calls.push(["error", value]);
    },
    capabilitiesChanged: function capabilitiesChanged() {
      calls.push(["capabilities"]);
    },
    indexUpsert: function indexUpsert(entry) {
      calls.push(["upsert", entry.id, entry.activityAuthority]);
    },
    indexRemove: function indexRemove(id) {
      calls.push(["remove", id]);
    },
    indexReset: function indexReset(entries) {
      calls.push([
        "reset",
        entries.map(function id(entry) {
          return entry.id;
        }),
      ]);
    },
    bootstrapComplete: function bootstrapComplete() {
      calls.push(["bootstrap"]);
    },
    projectAuthority: function projectAuthority(authority) {
      calls.push(["authority", authority]);
    },
    projectSeeds: function projectSeeds(seeds) {
      calls.push(["seeds", seeds]);
    },
    projectMetadata: function projectMetadata(data, origin) {
      calls.push(["project", data, origin]);
      return true;
    },
    invalidate: function invalidate(value) {
      calls.push(["notify", value.sessionID]);
    },
    heldRepair: function heldRepair(id, target) {
      calls.push(["repair", id, target]);
    },
  } satisfies Partial<HarnessSink>;
  const publication = {
    replay:
      new TranscriptPublication({ replayops: 8, replaybytes: 4096 }).replay,
    retain: function retain(id, op) {
      calls.push(["retain", id, op]);
    },
    checkpoint: function checkpoint(id) {
      calls.push(["checkpoint", id]);
    },
    publish: function publish(id, op) {
      calls.push(["publish", id, op]);
    },
    subscribed: function subscribed() {
      return true;
    },
    observePart: function observePart(_id, _message, part, checkpoint) {
      const { text, source } = checkpoint();
      const projected = partFactToPart({ ...part, text }, undefined, 10);
      if (projected.kind !== "text" && projected.kind !== "reasoning") {
        throw new Error("expected text checkpoint");
      }
      return { ...projected, ...(source ? { source } : {}) };
    },
    replaceFullPoint: function replaceFullPoint() {
      throw new Error("expected live reports only");
    },
    open: function open(id, message, part, text) {
      calls.push(["open", id, message, part, text]);
      return { ...part, blocks: [] };
    },
    append: function append(id, message, part, text) {
      calls.push(["append", id, message, part, text]);
      return true;
    },
    partEnded: function partEnded(id, message, part, text) {
      calls.push(["ended", id, message, part, text]);
      return { ...part, blocks: [] };
    },
    replyOpened: function replyOpened(id, reply) {
      calls.push(["reply-opened", id, reply]);
    },
    replyEnded: function replyEnded(id, reply) {
      calls.push(["reply-ended", id, reply]);
    },
    sessionEnded: function sessionEnded(id, state) {
      if (state === "deleted") {
        deleting.add(id);
        retirements.push(["session-ended", id, state]);
      } else calls.push(["session-ended", id, state]);
    },
    invalidate: function invalidate(id) {
      calls.push(["invalid", id]);
      return { sessionID: id, version: { generation: 0, revision: 1 } };
    },
    release: function release(id) {
      (deleting.has(id!) ? retirements : calls).push(["release", id]);
    },
    resetClock: function resetClock(id) {
      retirements.push(["reset-clock", id]);
    },
    disconnect: function disconnect() {
      calls.push(["disconnect"]);
    },
    discardText: function discardText() {},
    observeOutput: function observeOutput(id, message, first, last) {
      calls.push(["output", id, message, first, last]);
    },
  } satisfies Partial<TranscriptIngress>;
  let generation = 1;
  function advance() {
    generation++;
  }
  const bridge = createReportBridge({
    sink: sink as HarnessSink,
    publication,
    declaredMembers: () => members,
    now: function now() {
      return 10;
    },
    startGeneration: function startGeneration() {
      return generation;
    },
    diagnostic: function diagnostic(details) {
      calls.push(["diagnostic", details]);
    },
  });
  const { stream } = bridge.open({});
  return { bridge, stream, calls, advance, retirements };
}

Deno.test("reported session deletion settles, releases and resets before fencing late reports", function testSessionDeletion() {
  const { bridge, stream, calls, advance, retirements } = fixture([
    "questions.list",
  ]);
  bridge.sessions({ stream, upsert: [{ id: session }] });
  const { token } = bridge.markRequests({ session });
  bridge.sessions({ stream, remove: [session] });
  assertEquals(retirements, [
    ["session-ended", session, "deleted"],
    ["release", session],
    ["reset-clock", session],
  ]);
  const count = calls.length;
  bridge.sessions({
    stream,
    activity: [{ session, state: "busy", reply: "r" }],
  });
  bridge.transcript({ stream, session, snapshot: { messages: [] } });
  const items = [{ id: "stale", kind: "question" }];
  bridge.requests({ stream, session, upsert: items });
  assertEquals(calls.length, count);

  bridge.sessions({ stream, upsert: [{ id: session }] });
  assertEquals(calls.slice(count), [["upsert", session, "unknown"]]);
  bridge.applyPulledRequests({ session, token, items });
  assertEquals(bridge.requestViews(session), []);

  bridge.sessions({ stream, remove: [session] });
  advance();
  const next = bridge.open({}).stream;
  const restarted = calls.length;
  bridge.sessions({ stream, upsert: [{ id: session }] });
  assertEquals(calls.slice(restarted), [["diagnostic", {
    report: "sessions",
    stream,
    dropped: 1,
  }]]);
  bridge.sessions({ stream: next, upsert: [{ id: session }] });
  assertEquals(calls.at(-1), ["upsert", session, "unknown"]);
});

Deno.test("unavailable reports publish problems without raising errors", function testStatus() {
  const { bridge, calls } = fixture();
  bridge.status({ state: "unavailable", capabilities: ["prompt.send"] });
  bridge.status({
    state: "vendor.future",
    problem: { outcome: "unknown", code: "stale", text: "Retrying" },
  });
  bridge.status({ state: "connected", problem: null });
  assertEquals(calls, [
    ["connection", "unavailable", {
      code: "unavailable",
      text: "Not available here",
    }],
    ["capabilities"],
    ["connection", "unavailable", { code: "stale", text: "Retrying" }],
    ["connection", "connected"],
  ]);
});

function liveFixture(
  readRepair?: Parameters<typeof createReportBridge>[0]["readRepair"],
) {
  const publication = new TranscriptPublication({
    replayops: 32,
    replaybytes: 16384,
  });
  const ops: Parameters<TranscriptIngress["publish"]>[1][] = [];
  const frames: { op: ContentOp; epoch?: string }[] = [];
  publication.bind(function emit(_id, op, clock) {
    frames.push({ op, epoch: clock?.epoch });
    if (op.op !== "part.blocks") ops.push(op);
  });
  const bridge = createReportBridge({
    sink: {
      invalidate: function invalidate() {},
      connection: function connection() {},
      indexReset: function indexReset() {},
      indexUpsert: function indexUpsert() {},
      indexRemove: function indexRemove() {},
      content: function content() {},
      bootstrapComplete: function bootstrapComplete() {},
    },
    readRepair,
    recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
    publication,
    now: function now() {
      return 10;
    },
    startGeneration: function startGeneration() {
      return 1;
    },
    diagnostic: function diagnostic() {},
  });
  return { bridge, publication, ops, frames, stream: bridge.open({}).stream };
}

for (const kind of ["text", "reasoning"] as const) {
  Deno.test(`V2 acquired ${kind} checkpoint cannot consume the live start that owns append source`, function testCheckpointStart() {
    const { bridge, publication, ops, stream } = liveFixture();
    const scope = { session, stream };
    const message = "msg_checkpoint", part = `${message}:${kind}:0`;
    const fact = { kind, id: part, text: "", time: { start: 3 } };
    publication.subscriptions(session, 1);
    try {
      bridge.transcript({
        ...scope,
        upsert: { parts: [{ message, part: fact }] },
      });
      bridge.transcript({
        ...scope,
        append: [{
          message,
          part,
          offset: 0,
          text: "Visible before terminal\n",
        }],
      });
      bridge.transcript({
        ...scope,
        upsert: { parts: [{ message, part: fact }] },
      });
      publication.checkpoint(session);
      assert(JSON.stringify(ops.at(-1)).includes("Visible before terminal"));
      const stamp = publication.part(session, message, part)?.stream;
      assertEquals(stamp?.mode, "appendable");
      assertEquals(stamp?.recovering ?? false, false);
    } finally {
      publication.stop();
    }
  });
}

Deno.test("a reconnect snapshot publishes the full body of a terminal reply", function testTerminalSnapshotBody() {
  const { bridge, publication, ops, stream } = liveFixture();
  publication.subscriptions(session, 1);
  try {
    bridge.status({ state: "reconnecting" });
    bridge.close({ stream });
    const { stream: next } = bridge.open({});
    bridge.transcript({
      session,
      stream: next,
      snapshot: {
        messages: [{
          id: "settled",
          role: "assistant",
          terminal: true,
          time: { created: 1, completed: 2 },
          parts: [{ id: "text", kind: "text", text: "No trailing newline" }],
        }],
      },
    });
    const op = ops.findLast(function terminal(event) {
      return event.op === "message.upsert" && event.message.id === "settled";
    });
    assert(op?.op === "message.upsert");
    const [part] = op.message.parts;
    assert(part.kind === "text");
    assertEquals(part.blocks, markdown("No trailing newline"));
  } finally {
    publication.stop();
  }
});

Deno.test("V2 live terminal text replaces deltas, preserving stable part identity", function testCanonicalEnd() {
  const { bridge, publication, ops, stream } = liveFixture();
  const scope = { session, stream };
  const key = { message: "msg_live", part: "msg_live:text:0" };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      ...scope,
      upsert: {
        parts: [{ message: key.message, part: { kind: "text", id: key.part } }],
      },
    });
    bridge.transcript({
      ...scope,
      append: [{ ...key, offset: 0, text: "hello" }],
    });
    bridge.transcript({
      ...scope,
      ended: [key],
      final: [{ key, text: "hello world", kind: "text" }],
    });
    const last = ops.at(-1);
    assert(last?.op === "part.upsert" && last.part.kind === "text");
    assertEquals(
      JSON.stringify(last.part.blocks).includes("hello world"),
      true,
    );
    assertEquals(
      JSON.stringify(last.part.blocks).includes("hellohello"),
      false,
    );
    assertEquals(last.part.id, key.part);
    bridge.transcript({
      ...scope,
      append: [{ ...key, offset: 0, text: "not a restart" }],
    });
    assertEquals(ops.at(-1), last);
  } finally {
    publication.stop();
  }
});

Deno.test("keyed repair Retry publishes a line-batched replacement before ready", async function testRepairRetry() {
  const prefix: MessageFact = {
    id: "reply",
    role: "assistant",
    time: { created: 1 },
    parts: [{ id: "prefix", kind: "text", text: "trusted prefix" }],
  };
  const repaired: MessageFact = {
    ...prefix,
    parts: [...prefix.parts, {
      id: "missing",
      kind: "text",
      text: "repaired line\nunfinished tail",
    }],
  };
  const first = Promise.withResolvers<MessageFact>();
  const retry = Promise.withResolvers<MessageFact>();
  const settle = Promise.withResolvers<MessageFact>();
  const reads: [SessionID, string][] = [];
  const { bridge, publication, ops, stream } = liveFixture(
    function read(id, messageID) {
      reads.push([id, messageID]);
      return [first, retry, settle][Math.min(reads.length, 3) - 1].promise;
    },
  );
  const scope = { session, stream };
  const recovery = { messageID: prefix.id, partID: "missing" };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({ ...scope, snapshot: { messages: [prefix] } });
    const live = ops.at(-1);
    assert(
      live?.op === "message.upsert" && live.message.parts[0]?.kind === "text",
    );
    assertEquals(live.message.parts[0].blocks, []);

    bridge.transcript({
      ...scope,
      append: [{
        message: prefix.id,
        part: "missing",
        offset: 4,
        text: "tail",
      }],
    });
    assertEquals(bridge.recovery(session), [
      { ...recovery, generation: 1, state: "recovering" },
    ]);
    first.reject(new Error("keyed repair failed"));
    await first.promise.catch(function ignoreFailure() {});
    for (let read = 0; read < 2; read++) {
      assertEquals(bridge.recovery(session), [
        { ...recovery, generation: 1, state: "unavailable" },
      ]);
    }
    assertEquals(reads, [[session, prefix.id]]);

    assertEquals(bridge.recovery(session, true), [
      { ...recovery, generation: 2, state: "recovering" },
    ]);
    assertEquals(reads, [[session, prefix.id], [session, prefix.id]]);
    const cut = ops.length;
    retry.resolve(repaired);
    await retry.promise;

    const [body, ...afterBody] = ops.slice(cut);
    assert(body?.op === "message.upsert" && body.message.role === "assistant");
    assertEquals(body.message.id, prefix.id);
    assertEquals(body.message.time.completed, undefined);
    assert(!body.message.terminal);
    assertEquals(
      body.message.parts.map(function id(part) {
        return part.id;
      }),
      ["prefix", "missing"],
    );
    // A non-terminal point stays recovering until the terminal re-read.
    assertEquals(afterBody, []);
    for (const [index, part] of body.message.parts.entries()) {
      assert(part.kind === "text");
      const text = repaired.parts[index].text!;
      const visible = text.slice(0, text.lastIndexOf("\n") + 1);
      assertEquals(part.blocks, markdown(visible));
      assertEquals(part.stream?.sourceLength, visible.length);
      assertEquals(part.stream?.mode, "replace");
      assertEquals(publication.source(part.id, session, prefix.id), text);
    }
    assertEquals(bridge.recovery(session), [
      { ...recovery, generation: 2, state: "recovering" },
    ]);

    const checkpoint = ops.length;
    publication.checkpoint(session);
    assertEquals(
      ops.slice(checkpoint),
      body.message.parts.map(function event(part): typeof ops[number] {
        return {
          op: "part.upsert",
          messageID: prefix.id,
          part,
          lastOutput: undefined,
        };
      }),
    );
    bridge.transcript({
      ...scope,
      ended: [{ message: prefix.id, part: "missing" }],
    });
    const ended = ops.at(-1);
    assert(ended?.op === "part.upsert" && ended.part.kind === "text");
    assertEquals(ended.part.blocks, markdown(repaired.parts[1].text!));

    // The previous read releases the slot in its finally continuation.
    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
    bridge.sessions({
      stream,
      activity: [{ session, state: "ended", reply: prefix.id }],
    });
    assertEquals(reads.length, 3);
    settle.resolve({ ...repaired, time: { created: 1, completed: 2 } });
    await settle.promise;
    assertEquals(ops.at(-1), {
      op: "stream.recovery",
      ...recovery,
      generation: 3,
      state: "ready",
    });
    assertEquals(bridge.recovery(session), []);
  } finally {
    first.resolve(repaired);
    retry.resolve(repaired);
    settle.resolve(repaired);
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("keyed repair publishes whole lines and keeps the raw tail until end", async function testRepairLineBatching() {
  const text = "Complete line\nHeld tail";
  const repair = Promise.withResolvers<MessageFact>();
  const settle = Promise.withResolvers<MessageFact>();
  let reads = 0;
  const { bridge, publication, ops, stream } = liveFixture(function read() {
    return reads++ ? settle.promise : repair.promise;
  });
  const scope = { session, stream };
  const key = { message: "reply", part: "missing" };
  const point: MessageFact = {
    id: key.message,
    role: "assistant",
    time: { created: 1 },
    parts: [{ id: key.part, kind: "text", text }],
  };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({ ...scope, snapshot: { messages: [] } });
    bridge.transcript({ ...scope, append: [{ ...key, offset: 4, text: "?" }] });
    const cut = ops.length;
    repair.resolve(point);
    await repair.promise;

    const [body, ready] = ops.slice(cut);
    assert(body?.op === "message.upsert");
    const part = body.message.parts[0];
    assert(part?.kind === "text");
    assertEquals(part.blocks, markdown("Complete line\n"));
    assertEquals(part.stream?.mode, "replace");
    assertEquals(publication.source(key.part, session, key.message), text);
    assertEquals(ready, undefined);
    assertEquals(
      bridge.recovery(session).map(function state(entry) {
        return entry.state;
      }),
      ["recovering"],
    );

    bridge.transcript({ ...scope, ended: [key] });
    const final = ops.at(-1);
    assert(final?.op === "part.upsert" && final.part.kind === "text");
    assertEquals(final.part.blocks, markdown(text));
    assertEquals(final.part.stream, undefined);

    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
    bridge.transcript({
      ...scope,
      upsert: { messages: [{ ...point, time: { created: 1, completed: 2 } }] },
    });
    assertEquals(reads, 2);
    settle.resolve({ ...point, time: { created: 1, completed: 2 } });
    await settle.promise;
    const settled = ops.at(-1);
    assert(settled?.op === "stream.recovery" && settled.state === "ready");
    assertEquals(bridge.recovery(session), []);
  } finally {
    repair.resolve(point);
    settle.resolve(point);
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("keyed repair leaves live buffers intact for duplicate and stale bodies", async function testRepairAdmission() {
  const key = { message: "reply", part: "text" };
  const prefix: MessageFact = {
    id: key.message,
    role: "assistant",
    revision: "current",
    time: { created: 1 },
    parts: [{ id: key.part, kind: "text", text: "" }],
  };
  const terminal: MessageFact = {
    ...prefix,
    revision: "final",
    time: { created: 1, completed: 11 },
    runStatus: { turnID: key.message, state: "done", at: 11, attempt: 2 },
    parts: [{ id: key.part, kind: "text", text: "Canonical at completion" }],
  };
  const stale: MessageFact = {
    ...terminal,
    revision: "stale",
    runStatus: { ...terminal.runStatus!, attempt: 1 },
  };
  const reads = [prefix, stale, terminal].map(function gate() {
    return Promise.withResolvers<MessageFact>();
  });
  let next = 0;
  const { bridge, publication, ops, stream } = liveFixture(function read() {
    return reads[next++].promise;
  });
  const scope = { session, stream };
  publication.subscriptions(session, 1);
  try {
    bridge.sessions({
      stream,
      activity: [{ session, state: "busy", reply: key.message, attempt: 2 }],
    });
    bridge.transcript({ ...scope, snapshot: { messages: [prefix] } });
    const trusted = "Complete line\nTrusted tail";
    bridge.transcript({
      ...scope,
      append: [{ ...key, offset: 0, text: trusted }],
    });
    bridge.transcript({
      ...scope,
      append: [{ ...key, offset: 100, text: "gap" }],
    });
    const live = publication.part(session, key.message, key.part);
    assertEquals(live?.stream?.mode, "appendable");

    for (const [index, body] of [prefix, stale].entries()) {
      const cut = ops.length;
      reads[index].resolve(body);
      await reads[index].promise;
      const recovery = {
        messageID: key.message,
        partID: key.part,
        generation: index + 1,
        state: "unavailable" as const,
      };
      assertEquals(ops.slice(cut), [{ op: "stream.recovery", ...recovery }]);
      assertEquals(publication.source(key.part, session, key.message), trusted);
      assertEquals(publication.part(session, key.message, key.part), live);
      assertEquals(bridge.recovery(session, true), [{
        ...recovery,
        generation: index + 2,
        state: "recovering",
      }]);
      // The previous read releases the slot in its finally continuation.
      await Promise.resolve();
      assertEquals(next, index + 2);
    }

    const cut = ops.length;
    reads[2].resolve(terminal);
    await reads[2].promise;
    const [body, ready] = ops.slice(cut);
    assert(body?.op === "message.upsert" && body.message.role === "assistant");
    assertEquals(body.message.time.completed, terminal.time.completed);
    const part = body.message.parts[0];
    assert(part.kind === "text");
    assertEquals(part.blocks, markdown(terminal.parts[0].text!));
    assertEquals(part.stream, undefined);
    assert(ready?.op === "stream.recovery" && ready.state === "ready");
    assertEquals(publication.part(session, key.message, key.part), undefined);
  } finally {
    for (const read of reads) read.resolve(terminal);
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("offscreen reports retain raw bytes without numbering a live transcript", function testOffscreenRetention() {
  const { bridge, publication, ops, stream } = liveFixture();
  const retained: unknown[] = [];
  publication.bindRetention(function retain(_session, event, existing) {
    retained.push({ event: heldOperation(event), existing });
  });
  const scope = { session, stream };
  const key = { message: "reply", part: "text" };
  const clock = publication.replay.clock(session);
  try {
    bridge.transcript({
      ...scope,
      upsert: {
        parts: [{ message: key.message, part: { kind: "text", id: key.part } }],
      },
    });
    bridge.transcript({
      ...scope,
      append: [{ ...key, offset: 0, text: "prefix " }],
    });
    assertEquals(publication.source(key.part, session, key.message), "prefix ");
    bridge.transcript({
      ...scope,
      ended: [key],
      final: [{ key, text: "prefix suffix" }],
    });
    assertEquals(ops, []);
    assertEquals(publication.replay.clock(session), clock);
    assert(JSON.stringify(retained.at(-2)).includes("prefix"));
    assert(JSON.stringify(retained.at(-1)).includes("prefix suffix"));
    assert(retained.every(function existingOnly(row) {
      return (row as { existing: boolean }).existing;
    }));
  } finally {
    publication.stop();
  }
});

Deno.test("reported opaque revisions deduplicate equality, never rank different tokens", function testRevisionEquality() {
  const { bridge, stream, calls } = fixture();
  const scope = { session, stream };
  const fact = {
    id: "row",
    role: "user",
    revision: "z",
    time: { created: 1 },
    parts: [],
  };
  bridge.transcript({
    ...scope,
    upsert: { messages: [fact, fact, { ...fact, revision: "a" }] },
  });
  const part = { id: "part", kind: "text", revision: "z", text: "body" };
  bridge.transcript({
    ...scope,
    upsert: {
      parts: [part, part, { ...part, revision: "a" }].map(
        function history(item) {
          return { message: fact.id, part: item };
        },
      ),
    },
  });
  assertEquals(
    calls.map(function event(call) {
      return (call[2] as { op: string }).op;
    }),
    ["message.upsert", "message.upsert", "part.upsert", "part.upsert"],
  );
});

Deno.test("session completeness resets only at current authority", function testSessions() {
  const { bridge, stream, calls } = fixture();
  for (const authority of ["stale", "unknown", "current"]) {
    bridge.sessions({
      stream,
      upsert: [{ id: session }],
      complete: { scope: {}, ids: [session], authority },
    });
  }
  bridge.sessions({ stream, remove: [session] });
  assertEquals(
    calls.map(function label([name]) {
      return name;
    }),
    ["upsert", "upsert", "reset", "remove"],
  );
});

Deno.test("session activity and bootstrap use the matching legacy calls", function testSessionActivity() {
  const { bridge, stream, calls } = fixture();
  bridge.sessions({
    stream,
    activity: [
      { session, state: "busy", reply: "m" },
      { session, state: "ended", reply: "m", outcome: "aborted" },
    ],
    bootstrapped: true,
  });
  assertEquals(calls, [
    ["reply-opened", session, "m"],
    ["reply-ended", session, "m"],
    ["session-ended", session, "aborted"],
    ["bootstrap"],
  ]);
});

Deno.test("stream close marks joined metadata stale without releasing untracked transcript state, and an earlier start is fenced", function testStream() {
  const { bridge, stream, calls, advance } = fixture();
  bridge.sessions({ stream, upsert: [{ id: session }] });
  bridge.close({ stream });
  assertEquals(calls.at(-1), ["upsert", session, "stale"]);
  const old = bridge.open({}).stream;
  advance();
  const current = bridge.open({}).stream;
  bridge.sessions({ stream: old, remove: [session] });
  bridge.sessions({ stream: current, remove: [other] });
  assertEquals(calls.at(-2), ["diagnostic", {
    report: "sessions",
    stream: old,
    dropped: 1,
  }]);
  assertEquals(calls.at(-1), ["remove", other]);
});

Deno.test("closing a mixed stream suspends only its reported transcript", function testMixedStreamClose() {
  const { bridge, stream, calls } = fixture();
  bridge.sessions({ stream, upsert: [{ id: session }] });
  bridge.sessions({ stream, upsert: [{ id: other }] });
  bridge.transcript({ stream, session, snapshot: { messages: [] } });
  const beforeClose = calls.length;
  bridge.close({ stream });
  assertEquals(calls.slice(beforeClose), [
    ["upsert", session, "stale"],
    ["upsert", other, "stale"],
    ["session-ended", session, "idle"],
  ]);
});

Deno.test("transcript cut checkpoints and publishes messages and full part changes", function testTranscriptCut() {
  const { bridge, stream, calls } = fixture();
  bridge.transcript({
    stream,
    session,
    snapshot: {
      messages: [{ id: "m", role: "user", time: { created: 1 }, parts: [] }],
    },
  });
  bridge.transcript({
    stream,
    session,
    upsert: {
      parts: [{
        message: "m",
        part: { id: "p", kind: "text", text: "**raw**" },
      }],
    },
    remove: { parts: [{ message: "m", part: "p" }], messages: ["m"] },
  });
  assertEquals(calls[0], ["checkpoint", session]);
  assertEquals(
    calls.slice(1).map(function op(call) {
      return (call[2] as { op: string }).op;
    }),
    ["message.upsert", "part.upsert", "part.remove", "message.remove"],
  );
});

Deno.test("append uses a reported part identity, checks offsets, and settles raw text", function testAppend() {
  const { bridge, stream, calls } = fixture();
  const key = { message: "m", part: "p" };
  bridge.transcript({
    stream,
    session,
    upsert: {
      parts: [{
        message: "m",
        part: { id: "p", kind: "reasoning", text: "", time: { start: 1 } },
      }],
    },
  });
  bridge.transcript({
    stream,
    session,
    append: [
      { ...key, offset: 0, text: "abc" },
      { ...key, offset: 0, text: "abc" },
      { ...key, offset: 3, text: "d" },
    ],
    ended: [key],
  });
  assertEquals(calls.slice(1), [
    [
      "open",
      session,
      "m",
      { kind: "reasoning", id: "p", time: { start: 1 } },
      "abc",
    ],
    ["publish", session, {
      op: "part.upsert",
      messageID: "m",
      part: { kind: "reasoning", id: "p", time: { start: 1 }, blocks: [] },
    }],
    ["append", session, "m", "p", "d"],
    [
      "ended",
      session,
      "m",
      { kind: "reasoning", id: "p", time: { start: 1 } },
      "abcd",
    ],
    ["publish", session, {
      op: "part.upsert",
      messageID: "m",
      part: { kind: "reasoning", id: "p", time: { start: 1 }, blocks: [] },
    }],
  ]);
  bridge.transcript({
    stream,
    session,
    append: [{ ...key, offset: 9, text: "gap" }, {
      ...key,
      offset: 2,
      text: "overlap",
    }],
  });
  assertEquals(
    calls.slice(4).filter(function diagnostic([name]) {
      return name === "diagnostic";
    }).length,
    1,
  );
  assertEquals(
    calls.slice(4).some(function invalid([name]) {
      return name === "invalid";
    }),
    true,
  );
});

Deno.test("transcript state and invalidation keep the existing publication routes", function testState() {
  const { bridge, stream, calls } = fixture();
  bridge.transcript({
    stream,
    session,
    state: {
      selection: { agent: "build" },
      revert: { messageIDs: [], files: [] },
      todos: [],
      diff: [],
    },
    invalid: { from: "m" },
  });
  assertEquals(calls.slice(1, 3), [["invalid", session], ["notify", session]]);
  assertEquals(
    calls.filter(function published(call) {
      return call[0] === "publish";
    }).map(function op(call) {
      return (call[2] as { op: string }).op;
    }),
    ["session.selection", "session.revert", "todo.set", "diff.set"],
  );
  assertEquals(calls.slice(6), [
    ["repair", session, { kind: "message", messageID: "m" }],
    ["invalid", session],
    ["notify", session],
  ]);
});

Deno.test("a staged revert trims the held tail and publishes its preview on the new cut", function stagedRevert() {
  const { bridge, stream, calls } = fixture();
  const revert = { boundaryID: "m", messageIDs: ["m"], files: [] };
  bridge.transcript({
    stream,
    session,
    state: { revert },
    invalid: { kind: "tail", from: "m" },
  });
  assertEquals(calls, [
    ["repair", session, { kind: "revert", boundaryID: "m" }],
    ["invalid", session],
    ["notify", session],
    ["publish", session, { op: "session.revert", ...revert }],
  ]);
});

Deno.test("report reconnect flushes the old tail and accepts appends only after the session's next snapshot", function testReportReconnect() {
  const { bridge, publication, ops, stream } = liveFixture();
  const scope = { session, stream };
  const key = { message: "reply", part: "text" };
  const part = { kind: "text", id: key.part };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      ...scope,
      upsert: { parts: [{ message: key.message, part }] },
    });
    bridge.transcript({
      ...scope,
      append: [{ ...key, text: "prefix\ntail", offset: 0 }],
    });
    bridge.status({ state: "reconnecting" });
    assertEquals(
      bridge.recovery(session).map(function state(entry) {
        return entry.state;
      }),
      ["recovering"],
    );
    bridge.transcript({
      ...scope,
      append: [{ ...key, text: "late", offset: 11 }],
    });
    assertEquals(
      publication.source(key.part, session, key.message),
      "prefix\ntail",
    );
    const replacement = bridge.open({}).stream;
    bridge.transcript({
      session,
      stream: replacement,
      snapshot: {
        messages: [{
          id: key.message,
          role: "assistant",
          time: { created: 1 },
          parts: [{ ...part, text: "prefix\ntail" }],
        }],
      },
    });
    assertEquals(bridge.recovery(session), []);
    bridge.transcript({
      session,
      stream: replacement,
      append: [{ ...key, text: "prefix\ntail resumed\n", offset: 0 }],
    });
    assertEquals(
      publication.source(key.part, session, key.message),
      "prefix\ntail resumed\n",
    );
    assert(ops.some(function ready(op) {
      return op.op === "stream.recovery" && op.state === "ready";
    }));
  } finally {
    publication.stop();
  }
});

Deno.test("report reconnect keeps retained source past a stale checkpoint and drops unseeded deltas", async function testStaleCheckpoint() {
  const read = Promise.withResolvers<MessageFact>();
  const { bridge, publication, stream } = liveFixture(function repair() {
    return read.promise;
  });
  const key = { message: "reply", part: "text" };
  const part = { kind: "text", id: key.part };
  const retained = "# Retained\n\n";
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      session,
      stream,
      upsert: { parts: [{ message: key.message, part }] },
      append: [{ ...key, text: retained, offset: 0 }],
    });
    bridge.status({ state: "reconnecting" });
    const replacement = bridge.open({}).stream;
    bridge.transcript({
      session,
      stream: replacement,
      snapshot: {
        messages: [{
          id: key.message,
          role: "assistant",
          time: { created: 1 },
          parts: [{ ...part, text: "" }],
        }],
      },
    });
    assertEquals(bridge.recovery(session), []);
    assertEquals(publication.source(key.part, session, key.message), retained);
    bridge.transcript({
      session,
      stream: replacement,
      append: [{ ...key, text: "Next chunk.\n\n", offset: retained.length }],
    });
    const continued = `${retained}Next chunk.\n\n`;
    assertEquals(publication.source(key.part, session, key.message), continued);
    bridge.transcript({
      session,
      stream: replacement,
      append: [{ ...key, text: "Unseeded.", offset: 0 }],
    });
    assertEquals(publication.source(key.part, session, key.message), continued);
    assertEquals(
      bridge.recovery(session).map(function state(entry) {
        return entry.state;
      }),
      ["recovering"],
    );
  } finally {
    read.resolve({
      id: key.message,
      role: "assistant",
      time: { created: 1 },
      parts: [],
    });
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("only an open part past a shorter checkpoint prefix is retained", function testStaleCheckpointParts() {
  function tracked(text: string, open = true) {
    return {
      identity: { kind: "text" as const, id: "p", synthetic: false },
      text,
      open,
      applied: new Map<number, string>(),
    };
  }
  const id = (part: string) => JSON.stringify(["m", part]);
  const parts = new Map([
    [id("stale"), tracked("prefix tail")],
    [id("equal"), tracked("same")],
    [id("diverged"), tracked("abc")],
    [id("closed"), tracked("closed text", false)],
    [id("absent"), tracked("absent text")],
  ]);
  const kept = staleCheckpointParts(parts, {
    messages: [{
      id: "m",
      role: "assistant",
      time: { created: 1 },
      parts: [
        { id: "stale", kind: "text", text: "prefix" },
        { id: "equal", kind: "text", text: "same" },
        { id: "diverged", kind: "text", text: "x" },
        { id: "closed", kind: "text", text: "" },
      ],
    }],
  });
  assertEquals([...kept.keys()], [id("stale")]);
});

Deno.test("a reply fact is settled only when terminal or completed", function testSettledReplyFact() {
  const reply: MessageFact = {
    id: "r",
    role: "assistant",
    time: { created: 1 },
    parts: [],
  };
  assertEquals(settledReplyFact(reply), false);
  assertEquals(settledReplyFact({ ...reply, terminal: true }), true);
  assertEquals(
    settledReplyFact({ ...reply, time: { created: 1, completed: 2 } }),
    true,
  );
  assertEquals(
    settledReplyFact({ ...reply, role: "user", terminal: true }),
    false,
  );
});

for (const boundary of ["reconnect", "close"] as const) {
  Deno.test(`${boundary} suspends appends without blocking full transcript and activity facts`, function testSuspendedReports() {
    const { bridge, publication, ops, stream } = liveFixture();
    const key = { message: "reply", part: "text" };
    const part = { kind: "text", id: key.part };
    publication.subscriptions(session, 1);
    try {
      bridge.transcript({
        session,
        stream,
        upsert: { parts: [{ message: key.message, part }] },
        append: [{ ...key, offset: 0, text: "before\n" }],
      });
      if (boundary === "close") bridge.close({ stream });
      else bridge.status({ state: "reconnecting" });
      const scope = { session, stream: bridge.open({}).stream };
      const cut = ops.length;
      bridge.transcript({
        ...scope,
        upsert: {
          messages: [{
            id: key.message,
            role: "assistant",
            time: { created: 1 },
            agent: "build",
            parts: [],
          }],
        },
      });
      assert(
        ops.slice(cut).some(function upsert(op) {
          return op.op === "message.upsert" && op.message.id === key.message;
        }),
      );
      bridge.transcript({
        ...scope,
        upsert: {
          parts: [{
            message: key.message,
            part: { ...part, text: "checkpoint\n" },
          }],
        },
        append: [{ ...key, offset: 0, text: "must not append\n" }],
      });
      assertEquals(
        publication.source(key.part, session, key.message),
        "checkpoint\n",
      );
      bridge.transcript({
        ...scope,
        ended: [key],
        final: [{ key, kind: "text", text: "canonical tail" }],
        state: { todos: [] },
      });
      assert(
        ops.slice(cut).some(function ended(op) {
          return op.op === "part.upsert" && op.part.kind === "text" &&
            JSON.stringify(op.part.blocks) ===
              JSON.stringify(markdown("canonical tail"));
        }),
      );
      assert(
        ops.slice(cut).some(function state(op) {
          return op.op === "todo.set";
        }),
      );
      bridge.sessions({
        stream: scope.stream,
        activity: [{
          session,
          state: "ended",
          outcome: "error",
          cause: "failed",
        }],
      });
      assert(
        ops.slice(cut).some(function activity(op) {
          return op.op === "session.error" && op.error === "failed";
        }),
      );
    } finally {
      publication.stop();
    }
  });
}

Deno.test("unscoped report invalidation flushes live text on the old epoch before close", function testInvalidationFlush() {
  const { bridge, publication, frames, stream } = liveFixture();
  const key = { message: "reply", part: "text" };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      session,
      stream,
      upsert: {
        parts: [{ message: key.message, part: { kind: "text", id: key.part } }],
      },
      append: [{ ...key, text: "prefix\nunfinished tail", offset: 0 }],
    });
    const epoch = publication.replay.clock(session).epoch;
    const cut = frames.length;
    bridge.transcript({ session, stream, invalid: {} });
    const tail = frames.slice(cut).find(function flushed(frame) {
      return frame.op.op === "part.blocks" &&
        JSON.stringify(frame.op.blocks).includes("unfinished tail");
    });
    assertEquals(tail?.epoch, epoch);
    assert(tail?.op.op === "part.blocks");
    assertEquals(tail.op.stream.epoch, epoch);
    assert(publication.replay.clock(session).epoch !== epoch);
  } finally {
    publication.stop();
  }
});

Deno.test("V2 stale completed page cannot retire a newer retry or restore its finish marker", function testStaleCompletion() {
  const { bridge, publication, ops, stream } = liveFixture();
  const scope = { session, stream };
  const reply = "msg_retry_snapshot";
  const current = {
    id: reply,
    role: "assistant",
    time: { created: 1 },
    terminal: true,
    parts: [],
  };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({ ...scope, snapshot: { messages: [current] } });
    bridge.sessions({
      stream,
      activity: [{
        session,
        reply,
        state: "ended",
        outcome: "error",
        attempt: 1,
        cause: "old attempt",
      }],
    });
    assertEquals(ops.at(-1), { op: "session.error", error: "old attempt" });
    bridge.sessions({
      stream,
      activity: [{ session, reply, state: "busy", attempt: 2, at: 3 }],
    });
    const restart = ops.at(-1);
    assert(
      restart?.op === "message.upsert" && restart.restart &&
        restart.message.role === "assistant",
    );
    assertEquals(restart.message.terminal, false);
    bridge.transcript({ ...scope, upsert: { messages: [current] } });
    bridge.sessions({
      stream,
      activity: [{
        session,
        reply,
        state: "ended",
        outcome: "error",
        cause: "old attempt",
      }],
    });
    assertEquals(ops.at(-1), restart);
    bridge.transcript({
      ...scope,
      upsert: {
        parts: [{ message: reply, part: { id: "part", kind: "text" } }],
      },
    });
    bridge.transcript({
      ...scope,
      append: [{
        message: reply,
        part: "part",
        offset: 0,
        text: "new attempt\n",
      }],
    });
    assert(JSON.stringify(ops.at(-1)).includes("new attempt"));
  } finally {
    publication.stop();
  }
});

Deno.test("a clockless report end requires a strictly newer reply start", function restartAfterClocklessEnd() {
  const { bridge, publication, ops, stream } = liveFixture();
  const scope = { session, stream };
  const reply = "clockless_reply";
  const opened = publication.replyOpened.bind(publication);
  let starts = 0;
  publication.replyOpened = function countStarts(id, message) {
    starts++;
    opened(id, message);
  };
  const body: MessageFact = {
    id: reply,
    role: "assistant",
    time: { created: 1 },
    parts: [],
  };
  publication.subscriptions(session, 1);
  try {
    bridge.sessions({
      stream,
      activity: [{ session, reply, state: "busy", at: 5 }],
    });
    bridge.transcript({ ...scope, upsert: { messages: [body] } });
    bridge.sessions({
      stream,
      activity: [{ session, reply, state: "ended" }],
    });
    bridge.transcript({
      ...scope,
      upsert: { messages: [{ ...body, terminal: true }] },
    });
    const ended = ops.at(-1);
    assert(
      ended?.op === "message.upsert" && ended.message.role === "assistant",
    );
    assertEquals(ended.message.terminal, true);
    assertEquals(ended.message.time.completed, undefined);

    for (const at of [4, 5, undefined]) {
      bridge.sessions({
        stream,
        activity: [{ session, reply, state: "busy", at }],
      });
      assertEquals(ops.at(-1), ended);
    }
    bridge.sessions({
      stream,
      activity: [{ session, reply, state: "busy", at: 6 }],
    });
    const running = { ...body, terminal: false, time: { created: 6 } };
    bridge.transcript({ ...scope, upsert: { messages: [running] } });
    const restart = ops.at(-1);
    assert(
      restart?.op === "message.upsert" && restart.message.role === "assistant",
    );
    assertEquals(restart.restart, true);
    assertEquals(restart.message.terminal, false);
    assertEquals(restart.message.time.completed, undefined);
    assertEquals(restart.message.runStatus, undefined);
    assertEquals(starts, 2);

    bridge.transcript({
      ...scope,
      upsert: {
        messages: [{ ...running, time: { created: 6, lastOutput: 7 } }],
      },
    });
    const fresh = ops.at(-1);
    assert(fresh?.op === "message.upsert");
    assertEquals(fresh.restart, undefined);
    bridge.sessions({
      stream,
      activity: [{ session, reply, state: "ended", at: 5, outcome: "error" }],
    });
    bridge.transcript({
      ...scope,
      upsert: { messages: [{ ...body, time: { created: 1, completed: 5 } }] },
    });
    assertEquals(ops.at(-1), fresh);
    assertEquals(
      ops.filter(function marker(op) {
        return op.op === "message.upsert" && op.restart;
      }).length,
      1,
    );
  } finally {
    publication.stop();
  }
});

Deno.test("a terminal held page supplies restart evidence and cannot restore the old finish", function restartAfterTerminalPage() {
  const { bridge, publication, ops, stream } = liveFixture();
  const reply = "page_reply";
  const old: MessageFact = {
    id: reply,
    role: "assistant",
    time: { created: 3 },
    terminal: true,
    parts: [{ id: "finish", kind: "step", phase: "finish" }],
  };
  publication.subscriptions(session, 1);
  try {
    const terminal = bridge.projectHeldPageMessage(session, old);
    assert(terminal.role === "assistant");
    assertEquals(terminal.terminal, true);
    assertEquals(terminal.time.completed, undefined);
    const cut = ops.length;
    for (const at of [2, 3, undefined]) {
      bridge.sessions({
        stream,
        activity: [{ session, reply, state: "busy", at }],
      });
    }
    assertEquals(ops.length, cut);
    bridge.sessions({
      stream,
      activity: [{ session, reply, state: "busy", at: 4 }],
    });
    const stale = [old, { ...old, time: { created: 3, completed: 3 } }];
    for (const [index, fact] of stale.entries()) {
      const page = bridge.projectHeldPageMessage(session, fact);
      assert(page.role === "assistant");
      assertEquals(page.terminal, false);
      assertEquals(page.time.completed, undefined);
      assertEquals(page.parts, []);
      if (index === 0) {
        bridge.transcript({
          session,
          stream,
          upsert: {
            messages: [{
              ...old,
              terminal: false,
              time: { created: 4 },
              parts: [],
            }],
          },
        });
      }
    }
    const restart = ops.at(-1);
    assert(restart?.op === "message.upsert");
    assertEquals(restart.restart, true);
    assertEquals(ops.slice(cut), [restart]);
  } finally {
    publication.stop();
  }
});

Deno.test("ended before the full part waits for the published identity", function testDeferredPartEnd() {
  const { bridge, stream, calls } = fixture();
  bridge.transcript({ stream, session, ended: [{ message: "m", part: "p" }] });
  assertEquals(calls, []);
  bridge.transcript({
    stream,
    session,
    upsert: {
      parts: [{ message: "m", part: { id: "p", kind: "text", text: "last" } }],
    },
  });
  assertEquals(calls.at(-2), ["ended", session, "m", {
    kind: "text",
    id: "p",
    synthetic: false,
  }, "last"]);
});

Deno.test("native delivery is bounded by session and stream, independent of replay", function testNativeDelivery() {
  const { bridge, stream } = fixture();
  for (let i = 0; i <= 256; i++) {
    bridge.transcript({
      stream,
      session,
      delivered: [{
        correlation: String(i),
        message: `m${i}`,
        state: "queued",
      }],
    });
  }
  assertEquals(bridge.deliveryFor({ session, correlation: "0" }), undefined);
  assertEquals(bridge.deliveryFor({ session, correlation: "256" }), {
    message: "m256",
    state: "queued",
  });
  assertEquals(
    bridge.deliveryFor({ session: other, correlation: "256" }),
    undefined,
  );
  bridge.close({ stream });
  assertEquals(bridge.deliveryFor({ session, correlation: "256" }), undefined);
});

Deno.test("a pulled list cannot remove or re-add a request changed after its cut", function testPull() {
  const { bridge, stream, calls } = fixture(["questions.list"]);
  const ask = { kind: "question", id: "gone", questions: [] };
  bridge.requests({ stream, session, upsert: [ask] });
  const { token } = bridge.markRequests({ session });
  bridge.requests({
    stream,
    session,
    remove: ["gone"],
    upsert: [{ ...ask, id: "keep" }],
  });
  const count = calls.length;
  bridge.applyPulledRequests({ session, token, items: [ask] });
  assertEquals(calls.length, count);
  bridge.requests({
    stream,
    session,
    complete: { authority: "current", ids: [] },
  });
  assertEquals(calls.at(-1), ["publish", session, {
    op: "question.remove",
    sessionID: session,
    requestID: "keep",
  }]);
});

Deno.test("a pull replaces pre-cut pending requests and ignores a prior start's token", function testPullReplacement() {
  const { bridge, stream, calls, advance } = fixture(["questions.list"]);
  bridge.requests({
    stream,
    session,
    upsert: [{ kind: "question", id: "old", questions: [] }],
  });
  const { token } = bridge.markRequests({ session });
  bridge.applyPulledRequests({
    session,
    token,
    items: [{ kind: "question", id: "new", questions: [] }],
  });
  assertEquals(calls.slice(1), [
    ["publish", session, {
      op: "question.remove",
      sessionID: session,
      requestID: "old",
    }],
    ["publish", session, {
      op: "question.upsert",
      request: { sessionID: session, id: "new", questions: [] },
    }],
  ]);
  advance();
  bridge.applyPulledRequests({
    session,
    token,
    items: [{ kind: "question", id: "stale", questions: [] }],
  });
  assertEquals(calls.length, 3);
});

Deno.test("native project reports update authority, seeds, and metadata", function testProjects() {
  const { bridge, stream, calls } = fixture();
  bridge.projects({
    stream,
    authority: "current",
    upsert: [{
      id: "p",
      name: "A",
      updated: 2,
      topology: "t",
      directories: ["/work"],
    }],
  });
  assertEquals(
    calls.map(function label([name]) {
      return name;
    }),
    ["seeds", "authority", "project"],
  );
});

Deno.test("session facts project the scalar V2 metadata shape", function testSessionFact() {
  // Fixture shape: the legacy adapter's metadata.ts:121-145.
  assertEquals(
    sessionFactToMetadata({
      id: session,
      workspace: { kind: "directory", path: "/work" },
      nativeProject: "p",
      created: 1,
      updated: 2,
    }),
    {
      id: session,
      directory: "/work",
      projectID: "p",
      title: "Untitled session",
      timeCreated: 1,
      timeUpdated: 2,
      archived: false,
      status: "idle",
      activityAuthority: "unknown",
      parentID: undefined,
      agent: undefined,
      retry: undefined,
      checkoutRoot: undefined,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    },
  );
});

Deno.test("message and part facts preserve legacy literal prompts and rendered assistant blocks", function testMessageFact() {
  // Literal prompt and assistant fixtures from the two paths in classify.ts.
  const text = { id: "p", kind: "text", text: "**hello**" };
  const prompt = messageFactToMessage(session, {
    id: "m",
    role: "user",
    time: { created: 1 },
    parts: [text],
  });
  assertEquals(prompt.sessionID, session);
  assertEquals(prompt.parts[0], {
    id: "p",
    kind: "text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text: "**hello**" }] }],
  });
  assertEquals(partFactToPart(text), {
    id: "p",
    kind: "text",
    synthetic: false,
    blocks: [{
      b: "paragraph",
      inline: [{ i: "strong", inline: [{ i: "text", text: "hello" }] }],
    }],
  });
  assertEquals(partFactToPart({ id: "x", kind: "vendor.future" }), {
    id: "x",
    kind: "unknown",
    label: "vendor.future",
  });
});

Deno.test("request facts project the legacy V2 permission category and defaults", function testRequestFact() {
  // Compare the mapped shell approval shape in pending.ts:523-547.
  assertEquals(
    requestFactToOp(session, {
      id: "req",
      kind: "permission",
      permissionKind: "bash",
      patterns: ["echo hello"],
      detail: { kind: "bash", command: "echo hello" },
    }, 9),
    {
      op: "permission.upsert",
      request: {
        id: "req",
        sessionID: session,
        kind: "bash",
        title: "bash",
        patterns: ["echo hello"],
        alwaysPatterns: [],
        options: [],
        detail: { kind: "bash", command: "echo hello" },
        time: 9,
        toolCall: undefined,
      },
    },
  );
  assertEquals(
    requestFactToOp(session, {
      id: "f",
      kind: "form",
      title: "Form",
      directory: "/work",
      fields: [],
    }, 9)?.op,
    "form.upsert",
  );
  assertEquals(
    requestFactToOp(session, { id: "u", kind: "vendor.future" }, 9),
    undefined,
  );
});

Deno.test("the bridge preserves offered permission options, including unknown kinds", function testOfferedPermissionOptions() {
  const { bridge, calls, stream } = fixture(["permissions.list"]);
  const options = [
    { id: "one", label: "Allow once", kind: "allow_once" },
    { id: "two", label: "Continue differently", kind: "vendor.future" },
  ];
  bridge.requests({
    stream,
    session,
    upsert: [{ id: "req", kind: "permission", options }],
  });
  assertEquals(calls, [["publish", session, {
    op: "permission.upsert",
    request: {
      id: "req",
      sessionID: session,
      kind: "generic",
      title: "generic",
      toolCall: undefined,
      patterns: [],
      alwaysPatterns: [],
      options,
      detail: { kind: "generic", summary: "generic" },
      time: 10,
    },
  }]]);
});

Deno.test("the bridge logs missing permission options once per request", function testMissingPermissionOptionsDiagnostic() {
  const { bridge, calls, stream } = fixture(["permissions.list"]);
  const item = { id: "req", kind: "permission" };
  bridge.requests({ stream, session, upsert: [item] });
  bridge.requests({ stream, session, remove: [item.id] });
  const { token } = bridge.markRequests({ session });
  bridge.applyPulledRequests({ session, items: [item], token });
  bridge.requests({
    stream,
    session,
    upsert: [{ ...item, id: "different" }],
  });
  assertEquals(
    calls.filter(function isDiagnostic([label]) {
      return label === "diagnostic";
    }),
    [
      ["diagnostic", {
        report: "requests",
        session,
        requestID: "req",
        message: "permission request without options",
      }],
      ["diagnostic", {
        report: "requests",
        session,
        requestID: "different",
        message: "permission request without options",
      }],
    ],
  );
});

Deno.test("future statuses map to unavailable and keep an explicit reason", function testHarnessStatus() {
  assertEquals(harnessStatusFor({ state: "future.state" }), {
    state: "unavailable",
    problem: { code: "unknown-status", text: "Not available here" },
  });
  assertEquals(harnessStatusFor({ state: "connecting", problem: null }), {
    state: "connecting",
    error: undefined,
  });
});

Deno.test("tool results render with the existing renderer and unknown tool kinds stay generic", function testToolProjection() {
  const call = {
    callID: "c",
    kind: "tool.future",
    status: "running",
    time: {},
    outputContent: { kind: "blocks", text: "**done**" },
  };
  const part = partFactToPart({ id: "p", kind: "tool", call });
  if (part.kind !== "tool") throw new Error("Expected a tool part");
  assertEquals(part.call.tool, "external");
  assertEquals(part.call.outputContent, {
    kind: "blocks",
    blocks: [{
      b: "paragraph",
      inline: [{ i: "strong", inline: [{ i: "text", text: "done" }] }],
    }],
  });
});

Deno.test("mixed tool result items render in source order", function testOrderedToolResultItems() {
  const uri = `media:${"a".repeat(64)}`;
  const picture = { messageID: "message", partID: "tool:1:file:3" };
  const part = partFactToPart({
    id: "part",
    kind: "tool",
    call: {
      callID: "call",
      kind: "external",
      status: "completed",
      time: {},
      outputContent: {
        kind: "blocks",
        text: "Older fallback",
        items: [
          { kind: "text", format: "markdown", text: "**ready**" },
          { kind: "text", text: "*literal*" },
          {
            kind: "file",
            uri: "file:///result.txt",
            name: "Result",
            mime: "text/plain",
          },
          { kind: "file", uri, name: "Preview", mime: "image/png", picture },
        ],
      },
    },
  });
  if (part.kind !== "tool") throw new Error("Expected a tool part");
  assertEquals(part.call.outputContent, {
    kind: "blocks",
    blocks: [
      {
        b: "paragraph",
        inline: [{ i: "strong", inline: [{ i: "text", text: "ready" }] }],
      },
      { b: "code", text: "*literal*" },
      {
        b: "paragraph",
        inline: [
          { i: "text", text: "Result (text/plain) " },
          { i: "code", text: "file:///result.txt" },
        ],
      },
      {
        b: "paragraph",
        inline: [
          { i: "text", text: "Preview (image/png) " },
          { i: "code", text: uri },
        ],
      },
      {
        b: "paragraph",
        inline: [{ i: "image", src: uri, alt: "Preview", picture }],
      },
    ],
  });
});

Deno.test("shouldShowToolFileUri hides only data URI prefixes", function testShouldShowToolFileUri() {
  for (
    const uri of ["data:", "data:image/png;base64,AAAA", "data:text/plain,x"]
  ) {
    assertEquals(shouldShowToolFileUri(uri), false);
  }
  for (
    const uri of [
      "",
      "file:///result.png",
      "https://example.test/result.png",
      `media:${"a".repeat(64)}`,
      "metadata:result",
      "https://example.test/data:result",
    ]
  ) {
    assertEquals(shouldShowToolFileUri(uri), true);
  }
});

Deno.test("toolImageInlineSrc drops data bytes only with a picture reference", function testToolImageInlineSrc() {
  const picture = { messageID: "message", partID: "tool:1:0" };
  const data = "data:image/png;base64,AAAA";
  assertEquals(toolImageInlineSrc(data, picture), "");
  assertEquals(toolImageInlineSrc(data), data);
  for (
    const uri of [
      "",
      "file:///result.png",
      "https://example.test/result.png",
      `media:${"a".repeat(64)}`,
    ]
  ) {
    assertEquals(toolImageInlineSrc(uri, picture), uri);
    assertEquals(toolImageInlineSrc(uri), uri);
  }
});

Deno.test("tool image links preserve non-data URI labels and sources", function testToolImageLinks() {
  const picture = { messageID: "message", partID: "tool:1:0" };
  for (
    const uri of [
      "file:///result.png",
      "https://example.test/result.png",
      `media:${"a".repeat(64)}`,
    ]
  ) {
    const part = partFactToPart({
      id: "part",
      kind: "tool",
      call: {
        callID: "call",
        kind: "external",
        status: "completed",
        time: {},
        outputContent: {
          kind: "blocks",
          items: [{
            kind: "file",
            uri,
            name: "Preview",
            mime: "image/png",
            picture,
          }],
        },
      },
    });
    assert(part.kind === "tool");
    assertEquals(part.call.outputContent, {
      kind: "blocks",
      blocks: [
        {
          b: "paragraph",
          inline: [
            { i: "text", text: "Preview (image/png) " },
            { i: "code", text: uri },
          ],
        },
        {
          b: "paragraph",
          inline: [{ i: "image", src: uri, alt: "Preview", picture }],
        },
      ],
    });
  }
});

for (
  const picture of [{ messageID: "message", partID: "tool:1:0" }, undefined]
) {
  Deno.test(
    `tool data image omits inline URI code ${
      picture ? "with" : "without"
    } picture reference`,
    function testToolDataImage() {
      const uri = "data:image/png;base64,AAAA";
      const part = partFactToPart({
        id: "part",
        kind: "tool",
        call: {
          callID: "call",
          kind: "external",
          status: "completed",
          time: {},
          outputContent: {
            kind: "blocks",
            items: [{
              kind: "file",
              uri,
              name: "Preview",
              mime: "image/png",
              ...(picture && { picture }),
            }],
          },
        },
      });
      assert(part.kind === "tool");
      assertEquals(part.call.outputContent, {
        kind: "blocks",
        blocks: [
          {
            b: "paragraph",
            inline: [{ i: "text", text: "Preview (image/png)" }],
          },
          {
            b: "paragraph",
            inline: [{
              i: "image",
              src: picture ? "" : uri,
              alt: "Preview",
              ...(picture && { picture }),
            }],
          },
        ],
      });
    },
  );
}

Deno.test("non-image tool data file omits inline URI code and image", function testToolDataFile() {
  const part = partFactToPart({
    id: "part",
    kind: "tool",
    call: {
      callID: "call",
      kind: "external",
      status: "completed",
      time: {},
      outputContent: {
        kind: "blocks",
        items: [{
          kind: "file",
          uri: "data:text/plain;base64,SGVsbG8=",
          name: "Result",
          mime: "text/plain",
        }],
      },
    },
  });
  assert(part.kind === "tool");
  assertEquals(part.call.outputContent, {
    kind: "blocks",
    blocks: [{
      b: "paragraph",
      inline: [{ i: "text", text: "Result (text/plain)" }],
    }],
  });
});

Deno.test("native run status and first output stay associated with the reported message", function testOutputTiming() {
  const { bridge, stream, calls } = fixture();
  bridge.transcript({
    stream,
    session,
    upsert: {
      messages: [{
        id: "m",
        role: "assistant",
        time: { created: 1, firstOutput: 2, lastOutput: 3 },
        runStatus: {
          state: "retrying",
          turnID: "turn",
          at: 3,
          attempt: 2,
          cause: "first attempt ended",
        },
        parts: [],
      }],
    },
  });
  assertEquals(calls[0], ["output", session, "m", 2, 3]);
  const op = calls[1][2] as {
    message: { runStatus: unknown; time: { lastOutput: number } };
  };
  assertEquals(op.message.runStatus, {
    state: "retrying",
    turnID: "turn",
    at: 3,
    attempt: 2,
    cause: "first attempt ended",
  });
  assertEquals(op.message.time.lastOutput, 3);
});

Deno.test("a report swallows faults from both the sink and the diagnostic", function testNoThrow() {
  const bridge = createReportBridge({
    sink: {
      connection: function brokenConnection() {
        throw new Error("sink fault");
      },
    } as unknown as HarnessSink,
    publication: {} as TranscriptIngress,
    now: function now() {
      return 0;
    },
    startGeneration: function startGeneration() {
      return 1;
    },
    diagnostic: function brokenDiagnostic() {
      throw new Error("diagnostic fault");
    },
  });
  assertEquals(bridge.status({ state: "connected" }), undefined);
});

Deno.test("snapshot coverage uses native order when present, time then ID otherwise", function testSnapshotRange() {
  const a = { id: "a", role: "user", time: { created: 10 }, parts: [] };
  const b = { ...a, id: "b" };
  assertEquals(snapshotRange({ messages: [b, a] }), {
    kind: "tail",
    oldest: a,
  });
  assertEquals(snapshotRange({ messages: [] }), { kind: "empty" });
  assertEquals(snapshotRange({ messages: [], complete: true }), {
    kind: "complete",
  });
  const later = { ...a, sourceOrder: 2 };
  const earlier = { ...b, sourceOrder: 1, time: { created: 100 } };
  assertEquals(snapshotRange({ messages: [later, earlier] }), {
    kind: "tail",
    oldest: earlier,
  });
});

Deno.test("snapshot removals preserve older history and remove absent known messages and parts", function testSnapshotRemovals() {
  const messages = ["a", "b", "c", "d", "e"].map(function fact(id, i) {
    return { id, role: "assistant", time: { created: i }, parts: [] };
  });
  const [a, b, c, d] = messages;
  assertEquals(
    snapshotRemovals(
      new Map([[a.id, { ...a, parts: new Set<string>() }], [b.id, {
        ...b,
        parts: new Set(["old"]),
      }]]),
      { messages: [b], complete: true },
    ),
    { messages: ["a"], parts: [{ message: "b", part: "old" }] },
  );
  const known = new Map(messages.map(function known(message) {
    return [message.id, { ...message, parts: new Set<string>() }] as const;
  }));
  assertEquals(snapshotRemovals(known, { messages: [c, d] }), {
    messages: ["e"],
    parts: [],
  });
});

Deno.test("stream snapshot publishes removals before the checkpoint and replacement body", function testSnapshotReplacement() {
  const { bridge, stream, calls } = fixture();
  const a = { id: "a", role: "user", time: { created: 1 }, parts: [] };
  const b = { ...a, id: "b", parts: [{ id: "p", kind: "text", text: "old" }] };
  bridge.transcript({ stream, session, snapshot: { messages: [a, b] } });
  calls.length = 0;
  const second = bridge.open({}).stream;
  bridge.transcript({
    stream: second,
    session,
    snapshot: { messages: [{ ...b, parts: [] }], complete: true },
  });
  assertEquals(calls.slice(0, 3), [
    ["publish", session, { op: "part.remove", messageID: "b", partID: "p" }],
    ["publish", session, { op: "message.remove", messageID: "a" }],
    ["checkpoint", session],
  ]);
});

Deno.test("reported compaction deltas publish live without retaining each chunk", function testReportedCompactionDeltas() {
  const { bridge, stream, publication, ops } = liveFixture();
  const retained: string[] = [];
  publication.bindRetention(function record(_id, input) {
    retained.push(
      JSON.stringify(
        Object.getOwnPropertySymbols(input).map(function value(key) {
          return (input as Record<symbol, unknown>)[key];
        }),
      ),
    );
  });
  publication.subscriptions(session, 1);
  const compaction = (running: boolean, body?: string) => ({
    id: "compaction:1",
    role: "context" as const,
    time: { created: 1 },
    parts: [{
      id: "compaction:1:part",
      kind: "external" as const,
      name: "compaction",
      activity: {
        kindLabel: "Compaction",
        layout: "boundary",
        category: "compaction",
        title: running ? "Compacting context" : "Context compacted",
        tone: "normal",
        state: {
          key: running ? "running" : "completed",
          label: running ? "running" : "completed",
          facts: { active: running, terminal: !running },
        },
        ...(body === undefined ? {} : { body }),
      },
    }],
  });
  bridge.transcript({
    stream,
    session,
    upsert: { messages: [compaction(true)] },
  });
  for (let n = 0; n < 10; n++) {
    bridge.transcript({
      stream,
      session,
      upsert: { messages: [compaction(true, `chunk-${n}`)] },
    });
  }
  bridge.transcript({
    stream,
    session,
    upsert: { messages: [compaction(false, "final summary")] },
  });
  assertEquals(ops.length, 12);
  assertEquals(retained.length, 2);
  assert(retained[1].includes("final summary"));
});

Deno.test("pageHelperSummary prefers a ready live summary over an unavailable index summary", function testPageHelperSummaryPrecedence() {
  const unavailable: HelperSummary = {
    state: "unavailable",
    revision: 1,
    progress: knownDerived({ toolCount: 0 }, "digest", 1, true),
  };
  const digesting: HelperSummary = {
    state: "digesting",
    revision: 0,
    progress: { state: "pending" },
  };
  const liveReady: HelperSummary = {
    state: "ready",
    revision: 2,
    progress: knownDerived({ toolCount: 0 }, "reported-helper", 1, true),
  };
  const indexedReady: HelperSummary = {
    state: "ready",
    revision: 3,
    progress: knownDerived({ toolCount: 1 }, "digest", 1, true),
  };
  assertEquals(pageHelperSummary(unavailable, liveReady), liveReady);
  assertEquals(pageHelperSummary(unavailable, digesting), unavailable);
  assertEquals(pageHelperSummary(unavailable, undefined), unavailable);
  assertEquals(pageHelperSummary(indexedReady, liveReady), indexedReady);
  assertEquals(pageHelperSummary(undefined, liveReady), liveReady);
  assertEquals(pageHelperSummary(undefined, undefined), undefined);
});

Deno.test("attachHelpers prefers a ready live helper summary over an unavailable index entry", function testAttachHelpersLiveOverUnavailable() {
  const child = "tstv1-child" as SessionID;
  const unavailable: HelperSummary = {
    state: "unavailable",
    revision: 1,
    progress: knownDerived({ toolCount: 0 }, "digest", 1, true),
  };
  const publication = new TranscriptPublication({
    replayops: 32,
    replaybytes: 16384,
  });
  const bridge = createReportBridge({
    sink: {
      index: {
        publicationPacket: function publicationPacket(apply: () => void) {
          apply();
        },
        helper: function helper(id: string) {
          return id === child ? unavailable : undefined;
        },
      } as HarnessSink["index"],
      invalidate: function invalidate() {},
      connection: function connection() {},
      indexReset: function indexReset() {},
      indexUpsert: function indexUpsert() {},
      indexRemove: function indexRemove() {},
      content: function content() {},
      bootstrapComplete: function bootstrapComplete() {},
    },
    publication,
    now: function now() {
      return 10;
    },
    startGeneration: function startGeneration() {
      return 1;
    },
    diagnostic: function diagnostic() {},
  });
  const { stream } = bridge.open({});
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      stream,
      session: child,
      snapshot: {
        messages: [{
          id: "child_reply",
          role: "assistant",
          time: { created: 1, completed: 2 },
          parts: [{ id: "p", kind: "text", text: "done" }],
        }],
      },
    });
    bridge.sessions({
      stream,
      activity: [{ session: child, state: "ended", at: 2 }],
    });
    const reply = messageFactToMessage(session, {
      id: "parent_reply",
      role: "assistant",
      time: { created: 1 },
      parts: [{
        id: "task",
        kind: "tool",
        call: {
          callID: "task",
          kind: "task",
          status: "completed",
          time: {},
          childSessionID: child,
        },
      }],
    });
    const clock = { epoch: "e", seq: 0 };
    const page = buildMessagePage({
      session: {
        id: session,
        directory: "/work",
        projectID: "project",
        title: "Example",
        archived: false,
        time: { created: 1, updated: 3 },
      },
      items: [reply],
      from: clock,
      clock,
      version: { generation: 1, revision: 1 },
      catchup: [],
      turns: {},
    });
    bridge.attachHelpers(page);
    assertEquals(page.helpers[child]?.state, "ready");
    assertEquals(
      page.helpers[child]?.progress,
      knownDerived(
        { toolCount: 0, time: { start: 1, end: 2 } },
        "reported-helper",
        2,
        true,
      ),
    );
    const taskPart = page.items[0].parts[0];
    assert(taskPart.kind === "tool" && taskPart.call.tool === "task");
    assertEquals(taskPart.call.progress, page.helpers[child]);
  } finally {
    publication.stop();
  }
});

Deno.test("live part upsert resolving a pending repair gap restores append admission", async function testLivePartResolvesPendingGap() {
  const repaired = Promise.withResolvers<void>();
  const { bridge, publication, stream, ops } = liveFixture(
    function readRepair() {
      return Promise.resolve({
        id: "reply",
        role: "assistant" as const,
        time: { created: 1 },
        parts: [],
      }).finally(() => repaired.resolve());
    },
  );
  try {
    publication.subscriptions(session, 1);
    bridge.transcript({
      stream,
      session,
      snapshot: {
        messages: [{
          id: "reply",
          role: "assistant",
          time: { created: 1 },
          parts: [],
        }],
      },
    });
    // Append for unknown part "p" sets view.invalid and triggers keyed repair.
    bridge.transcript({
      stream,
      session,
      append: [{ message: "reply", part: "p", offset: 0, text: "lost" }],
      repair: [{ message: "reply", part: "p" }],
    });
    await repaired.promise;
    await Promise.resolve();
    await Promise.resolve();
    // Live upsert supplies missing part "p" and resolves the gap.
    bridge.transcript({
      stream,
      session,
      upsert: {
        parts: [{
          message: "reply",
          part: { id: "p", kind: "text", text: "" },
        }],
      },
    });
    ops.length = 0;
    // Next append on "p" must be admitted instead of silently dropped.
    bridge.transcript({
      stream,
      session,
      append: [{ message: "reply", part: "p", offset: 0, text: "hello" }],
    });
    assertEquals(
      ops.some((op) =>
        op.op === "part.upsert" && op.messageID === "reply" &&
        op.part.id === "p"
      ),
      true,
    );
  } finally {
    bridge.close({ stream });
    publication.stop();
  }
});

Deno.test("reconnect snapshot with unchanged message revision rebuilds tracked parts for subsequent appends", function testReconnectSameRevisionTracksParts() {
  const { bridge, publication, stream } = liveFixture();
  const key = { message: "reply", part: "text" };
  const part = { kind: "text", id: key.part, text: "hello" };
  const snapshotMessage = {
    id: key.message,
    role: "assistant" as const,
    revision: "rev-1",
    time: { created: 1 },
    parts: [part],
  };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      session,
      stream,
      snapshot: { messages: [snapshotMessage] },
    });
    bridge.status({ state: "reconnecting" });
    const replacement = bridge.open({}).stream;
    bridge.transcript({
      session,
      stream: replacement,
      snapshot: { messages: [snapshotMessage] },
    });
    bridge.transcript({
      session,
      stream: replacement,
      append: [{ ...key, offset: 5, text: " again" }],
    });
    assertEquals(bridge.hasTranscriptSnapshot(session), true);
    assertEquals(
      publication.source(key.part, session, key.message),
      "hello again",
    );
  } finally {
    publication.stop();
  }
});

Deno.test("closed tracked part accepts continuing non-zero append offsets from its current text length", function testContinuingAppendOffset() {
  const key = { message: "reply", part: "text" };
  const { bridge, publication, stream } = liveFixture();
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      session,
      stream,
      snapshot: {
        messages: [{
          id: key.message,
          role: "assistant",
          revision: "rev-1",
          time: { created: 1 },
          parts: [{ kind: "text", id: key.part, text: "hello" }],
        }],
      },
    });
    // Producer continues appending from the tracked text length 5, then 11.
    bridge.transcript({
      session,
      stream,
      append: [{ ...key, offset: 5, text: " world" }],
    });
    bridge.transcript({
      session,
      stream,
      append: [{ ...key, offset: 11, text: "!" }],
    });
    assertEquals(bridge.hasTranscriptSnapshot(session), true);
    assertEquals(
      publication.source(key.part, session, key.message),
      "hello world!",
    );
  } finally {
    publication.stop();
  }
});

Deno.test("numbered retry publishes its completed terminal body even if it arrives before ended", function testNumberedRetryTerminalBeforeEnded() {
  const { bridge, publication, ops, stream } = liveFixture();
  const scope = { session, stream };
  const reply = "msg_retry_completed";
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      ...scope,
      snapshot: {
        messages: [{
          id: reply,
          role: "assistant",
          time: { created: 1, completed: 2 },
          terminal: true,
          parts: [],
        }],
      },
    });
    bridge.sessions({
      stream,
      activity: [{
        session,
        reply,
        state: "ended",
        outcome: "error",
        attempt: 1,
        at: 2,
      }],
    });
    bridge.sessions({
      stream,
      activity: [{ session, reply, state: "busy", attempt: 2, at: 10 }],
    });
    ops.length = 0;
    // Native terminal body of attempt 2 arrives before ended (carries no attempt, completed >= start.at).
    bridge.transcript({
      ...scope,
      upsert: {
        messages: [{
          id: reply,
          role: "assistant",
          time: { created: 1, completed: 15 },
          terminal: true,
          parts: [{ id: "p", kind: "text", text: "finished retry" }],
        }],
      },
    });
    const published = ops.find((op) =>
      op.op === "message.upsert" && op.message.id === reply &&
      op.message.role === "assistant" && op.message.terminal
    );
    assert(published, "completed body of current numbered retry must publish");
  } finally {
    bridge.close({ stream });
    publication.stop();
  }
});

Deno.test("pageEdits discards point read superseded by a live message removal", async function testPageEditSupersededByRemoval() {
  const repairGate = Promise.withResolvers<MessageFact | undefined>();
  const { bridge, publication, ops, stream } = liveFixture(() =>
    repairGate.promise
  );
  const scope = { session, stream };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      ...scope,
      snapshot: {
        messages: [{
          id: "msg_edit",
          role: "assistant",
          time: { created: 1 },
          parts: [{ id: "p", kind: "text", text: "v1" }],
        }],
      },
    });
    const edits = bridge.capturePageEdits(
      session,
      publication.replay.clock(session).epoch,
    );
    // Mark msg_edit as edited on stream -> captures edit.
    bridge.transcript({
      ...scope,
      invalid: { kind: "edit", from: "msg_edit" },
    });
    const joining = edits.join(
      [{
        id: "msg_edit",
        role: "assistant",
        time: { created: 1 },
        parts: [{ kind: "text", id: "p", text: "v1" }],
      }],
      () => Promise.resolve([]),
    );
    await Promise.resolve();
    // While point read is in flight, the stream removes msg_edit.
    bridge.transcript({
      ...scope,
      remove: { messages: ["msg_edit"] },
    });
    ops.length = 0;
    // Older point read resolves with pre-removal body; it must NOT revive msg_edit.
    repairGate.resolve({
      id: "msg_edit",
      role: "assistant",
      time: { created: 1 },
      parts: [{ id: "p", kind: "text", text: "stale v2" }],
    });
    await joining;
    edits.release();
    assertEquals(
      ops.some((op) =>
        op.op === "message.upsert" && op.message.id === "msg_edit"
      ),
      false,
    );
  } finally {
    repairGate.resolve(undefined);
    bridge.close({ stream });
    publication.stop();
  }
});

Deno.test("internal helper-hold snapshots with no browser subscriber do not emit unsubscribed delivery receipts", function testHelperHoldSnapshotNoUnsubscribedReceipts() {
  const { bridge, publication, stream } = liveFixture();
  const retained: unknown[] = [];
  publication.bindRetention(function retain(_id, event) {
    retained.push(event);
  });
  const receipts: Parameters<typeof publication.replay.delivery.record>[0][] =
    [];
  const originalRecord = publication.replay.delivery.record.bind(
    publication.replay.delivery,
  );
  publication.replay.delivery.record = function capture(value) {
    receipts.push(value);
    originalRecord(value);
  };
  try {
    // No browser subscriber on session: internal hold snapshot updates state without receipt spam.
    bridge.transcript({
      stream,
      session,
      snapshot: {
        messages: [
          {
            id: "m1",
            role: "user",
            time: { created: 1 },
            parts: [{ id: "p1", kind: "text", text: "one" }],
          },
          {
            id: "m2",
            role: "assistant",
            time: { created: 2, completed: 3 },
            parts: [{ id: "p2", kind: "text", text: "two" }],
          },
          {
            id: "m3",
            role: "assistant",
            time: { created: 4, completed: 5 },
            parts: [{ id: "p3", kind: "text", text: "three" }],
          },
        ],
      },
    });
    assertEquals(retained.length, 3);
    assertEquals(
      receipts.filter((r) => r.state === "unsubscribed"),
      [],
      "internal snapshot with no browser subscriber must not emit unsubscribed delivery receipts",
    );
    // Non-snapshot live upsert on an unsubscribed non-helper session still records its receipt.
    bridge.transcript({
      stream,
      session: other,
      upsert: {
        messages: [{
          id: "live1",
          role: "assistant",
          time: { created: 6 },
          parts: [{ id: "lp1", kind: "text", text: "live" }],
        }],
      },
    });
    assertEquals(
      receipts.filter((r) =>
        r.sessionID === other && r.state === "unsubscribed"
      )
        .length,
      1,
    );
    assertEquals(
      shouldRecordUnsubscribedReceipt({
        fromSnapshot: true,
        helperHeld: false,
      }),
      false,
    );
    assertEquals(
      shouldRecordUnsubscribedReceipt({
        fromSnapshot: false,
        helperHeld: true,
      }),
      false,
    );
    assertEquals(
      shouldRecordUnsubscribedReceipt({
        fromSnapshot: false,
        helperHeld: false,
      }),
      true,
    );
  } finally {
    bridge.close({ stream });
    publication.stop();
  }
});

Deno.test("mergeSessionMetadata enforces hydrate live override, preserveCurrentActivity on stale/unknown, and scalar/report freshness", () => {
  const base = (
    overrides: Partial<SessionMetadata> = {},
  ): SessionMetadata => ({
    id: session,
    title: "Session",
    directory: "/repo",
    projectID: "proj",
    timeCreated: 1,
    timeUpdated: 100,
    archived: false,
    status: "busy",
    retry: { attempt: 1, message: "retry", next: 200 },
    activityAuthority: "current",
    activity: {
      terminal: 50,
      completion: { pending: ["job-1"], continuation: ["cont-1"] },
      work: { keys: ["run-1"], fresh: true },
    },
    attention: {
      permissions: 2,
      questions: 1,
      childPermissions: 3,
      childQuestions: 4,
    },
    ...overrides,
  });

  const current = base();

  // 1. Live hydrate (activityAuthority: "current") updates status/retry/activity even when
  // current has higher timeUpdated, while preserving current.timeUpdated, newer scalar title, and attention counts.
  const liveIdle = base({
    title: "Older scalar title",
    timeUpdated: 50,
    status: "idle",
    retry: undefined,
    activityAuthority: "current",
    activity: { terminal: 40, work: { keys: [], fresh: false } },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const mergedLive = mergeSessionMetadata(current, liveIdle, "hydrate");
  assertEquals(mergedLive.timeUpdated, 100);
  assertEquals(mergedLive.title, "Session");
  assertEquals(mergedLive.status, "idle");
  assertEquals(mergedLive.retry, undefined);
  assertEquals(mergedLive.activityAuthority, "current");
  assertEquals(mergedLive.activity?.work, { keys: [], fresh: false });
  assertEquals(mergedLive.activity?.terminal, 50);
  assertEquals(mergedLive.attention, current.attention);

  // 2. Failed hydrate (activityAuthority: "stale" or "unknown") against warm current row
  // enforces preserveCurrentActivity: never downgrades current to stale or wipes status/retry/work/completion,
  // while still merging newer scalar fields and newer terminal via latestTerminal.
  for (const authority of ["stale", "unknown"] as const) {
    const failed = base({
      title: "Newer title",
      timeUpdated: 150,
      status: "idle",
      retry: undefined,
      activityAuthority: authority,
      activity: { terminal: 120, work: { keys: [], fresh: false } },
    });
    const mergedFailed = mergeSessionMetadata(current, failed, "hydrate");
    assertEquals(mergedFailed.title, "Newer title");
    assertEquals(mergedFailed.timeUpdated, 150);
    assertEquals(mergedFailed.activityAuthority, "current");
    assertEquals(mergedFailed.status, "busy");
    assertEquals(mergedFailed.retry, current.retry);
    assertEquals(mergedFailed.activity?.work, current.activity?.work);
    assertEquals(
      mergedFailed.activity?.completion,
      current.activity?.completion,
    );
    assertEquals(mergedFailed.activity?.terminal, 120);
  }

  // 3. "scalar" mode preserves activity when next.activityAuthority === "unknown",
  // and "report" mode skips older timeUpdated rows.
  const olderReport = base({ timeUpdated: 50, status: "idle" });
  assertEquals(mergeSessionMetadata(current, olderReport, "report"), current);
  const newerScalar = base({
    title: "Scalar rename",
    timeUpdated: 200,
    status: "idle",
    activityAuthority: "unknown",
  });
  const mergedScalar = mergeSessionMetadata(current, newerScalar, "scalar");
  assertEquals(mergedScalar.title, "Scalar rename");
  assertEquals(mergedScalar.status, "busy");
  assertEquals(mergedScalar.activityAuthority, "current");
});

Deno.test("retireDetachedRequests retires streamless and dead-stream coverage idempotently and accepts Map directly", () => {
  const activeStream = "stream-active" as StreamID;
  const deadStream = "stream-dead" as StreamID;
  const activeStreams = new Map<StreamID, { id: string }>([
    [activeStream, { id: "live" }],
  ]);
  const state = {
    present: new Map([
      ["k-active", {} as never],
      ["k-dead", {} as never],
    ]),
    live: new Map([
      ["k-active", { position: 1, stream: activeStream }],
      ["k-dead", { position: 2, stream: deadStream }],
    ]),
    livePermissions: new Map([
      ["k-perm", new Set<StreamID>([activeStream, deadStream])],
    ]),
    coverage: new Map<
      "permission" | "question" | "form",
      { authority: "current" | "unknown"; stream?: StreamID }
    >([
      ["permission", { authority: "current" }],
      ["question", { authority: "current", stream: activeStream }],
      ["form", { authority: "current", stream: deadStream }],
    ]),
  };

  assertEquals(retireDetachedRequests(state, activeStreams), true);
  assertEquals(state.live.has("k-active"), true);
  assertEquals(state.live.has("k-dead"), false);
  assertEquals([...state.livePermissions.get("k-perm")!], [activeStream]);
  assertEquals(state.coverage.get("permission"), { authority: "unknown" });
  assertEquals(state.coverage.get("question"), {
    authority: "current",
    stream: activeStream,
  });
  assertEquals(state.coverage.get("form"), { authority: "unknown" });

  // Second call is idempotent (returns false).
  assertEquals(retireDetachedRequests(state, activeStreams), false);
});

Deno.test("ReportBridge.ingestHydrated is atomic, protects live rows against stale withdrawn hydrates, ignores deleted rows, replays request routes on directory discovery, and notifies observeMetadata", () => {
  const index = new IndexStore();
  const publication = new TranscriptPublication({
    replayops: 32,
    replaybytes: 16384,
  });
  const observed: { id: string; authority?: string; prev?: string }[] = [];
  const publishedContent: { id: string; op: string }[] = [];
  publication.bind((id, op) => {
    publishedContent.push({ id, op: op.op });
  });
  let packetDepth = 0;
  let packetCount = 0;
  const wrappedIndex = new Proxy(index, {
    get(target, prop, receiver) {
      if (prop === "publicationPacket") {
        return (fn: () => void) => {
          if (packetDepth === 0) packetCount++;
          packetDepth++;
          try {
            return target.publicationPacket(fn);
          } finally {
            packetDepth--;
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const bridge = createReportBridge({
    sink: {
      index: wrappedIndex,
      invalidate() {},
      connection() {},
      indexReset(rows) {
        index.resetMetadata(rows);
      },
      indexUpsert(row) {
        index.upsertMetadata(row);
      },
      indexRemove(key) {
        index.remove(key);
      },
      content() {},
      bootstrapComplete() {},
    },
    declaredMembers: () => ["permissions.list"],
    observeMetadata(next, prev) {
      observed.push({
        id: next.id,
        authority: next.activityAuthority,
        prev: prev?.activityAuthority,
      });
    },
    recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
    publication,
    now: () => 10,
    startGeneration: () => 1,
    diagnostic() {},
  });

  try {
    // 1. Cold stale hydrate records "stale" atomically inside one publicationPacket.
    packetCount = 0;
    const coldFact: SessionFact = {
      id: session,
      workspace: { kind: "directory", path: "" },
      nativeProject: "proj",
      title: "Cold",
      created: 1,
      updated: 10,
      activityAuthority: "stale",
      activity: { session, state: "idle" },
    };
    const cold = bridge.ingestHydrated(coldFact);
    assertEquals(cold?.activityAuthority, "stale");
    assertEquals(packetCount, 1);
    assertEquals(observed.length, 1);

    // Attach a pending permission while directory is empty, then hydrate with a real directory
    // and verify request route replay fires.
    const stream = bridge.open({}).stream;
    bridge.requests({
      stream,
      session,
      complete: {
        authority: "current",
        ids: ["perm-replay"],
        kind: "permission",
      },
      upsert: [{
        kind: "permission",
        id: "perm-replay",
        options: [{ id: "once", kind: "once", label: "Allow" }],
      }],
    });
    const beforeReplay = publishedContent.length;

    // 2. Live current hydrate with completion, work, and newly known directory upgrades atomically
    // inside one publicationPacket (even with request attention reprojection).
    packetCount = 0;
    const liveFact: SessionFact = {
      id: session,
      workspace: { kind: "directory", path: "/repo" },
      nativeProject: "proj",
      title: "Live",
      created: 1,
      updated: 20,
      activityAuthority: "current",
      activity: {
        session,
        state: "busy",
        work: { keys: ["run-1"], fresh: true },
        completion: { pending: ["job-1"], continuation: ["cont-1"] },
      },
    };
    const live = bridge.ingestHydrated(liveFact);
    assertEquals(live?.activityAuthority, "current");
    assertEquals(live?.status, "busy");
    assertEquals(live?.activity?.completion?.continuation, ["cont-1"]);
    assertEquals(packetCount, 1);
    assert(
      publishedContent.slice(beforeReplay).some((entry) =>
        entry.id === session && entry.op === "permission.upsert"
      ),
      "ingestHydrated must replay request routes when directory becomes known",
    );

    // 3. Failed stale hydrate with withdrawn: ["completion"] never downgrades live row or wipes completion/work.
    const staleWithdrawn: SessionFact = {
      id: session,
      workspace: { kind: "directory", path: "/repo" },
      nativeProject: "proj",
      title: "Live updated title",
      created: 1,
      updated: 30,
      activityAuthority: "stale",
      activity: {
        session,
        state: "idle",
        work: { keys: [], fresh: false },
        withdrawn: ["completion"],
      },
    };
    const protectedRow = bridge.ingestHydrated(staleWithdrawn);
    assertEquals(protectedRow?.title, "Live updated title");
    assertEquals(protectedRow?.activityAuthority, "current");
    assertEquals(protectedRow?.status, "busy");
    assertEquals(protectedRow?.activity?.work?.keys, ["run-1"]);
    assertEquals(protectedRow?.activity?.completion?.continuation, ["cont-1"]);

    // 4. Deleted tombstone is ignored by ingestHydrated.
    bridge.observeDurableRemoval(session);
    assertEquals(bridge.ingestHydrated(liveFact), undefined);
    bridge.close({ stream });
  } finally {
    publication.stop();
  }
});

for (
  const order of ["close-then-reconnecting", "reconnecting-then-close"] as const
) {
  for (const withIndex of [true, false] as const) {
    Deno.test(`atomic disconnect retirement (${order}, withIndex=${withIndex}) emits at most one upsert directly to final authority, skips unchanged unknown rows, and never refreshes streamless pulled sessions`, async () => {
      const index = withIndex ? new IndexStore() : undefined;
      const publication = new TranscriptPublication({
        replayops: 32,
        replaybytes: 16384,
      });
      const upserts: SessionMetadata[] = [];
      let packetDepth = 0;
      let packetCount = 0;
      const refreshCalls: SessionID[][] = [];
      const parentID = "tstv1-disc-parent" as SessionID;
      const childID = "tstv1-disc-child" as SessionID;
      const pulledID = "tstv1-disc-pulled" as SessionID;
      const alreadyUnknownID = "tstv1-disc-unknown" as SessionID;

      const wrappedIndex = index
        ? new Proxy(index, {
          get(target, prop, receiver) {
            if (prop === "publicationPacket") {
              return (fn: () => void) => {
                if (packetDepth === 0) packetCount++;
                packetDepth++;
                try {
                  return target.publicationPacket(fn);
                } finally {
                  packetDepth--;
                }
              };
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        })
        : undefined;

      const bridge = createReportBridge({
        sink: {
          ...(wrappedIndex ? { index: wrappedIndex } : {}),
          invalidate() {},
          connection() {},
          indexReset(rows) {
            index?.resetMetadata(rows);
          },
          indexUpsert(row) {
            upserts.push(row);
            index?.upsertMetadata(row);
          },
          indexRemove(key) {
            index?.remove(key);
          },
          content() {},
          bootstrapComplete() {},
        },
        refreshRequests(ids) {
          refreshCalls.push([...ids]);
        },
        declaredMembers: () => ["permissions.list", "questions.list"],
        recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
        publication,
        now: () => 10,
        startGeneration: () => 1,
        diagnostic() {},
      });

      try {
        bridge.status({
          state: "connected",
          capabilities: ["permissions.list", "questions.list"],
        });
        const stream = bridge.open({}).stream;
        bridge.sessions({
          stream,
          upsert: [
            {
              id: parentID,
              workspace: { kind: "directory", path: "/repo" },
              nativeProject: "proj",
              title: "Parent",
              created: 1,
              updated: 10,
              activityAuthority: "current",
              activity: { session: parentID, state: "idle" },
            },
            {
              id: childID,
              parentID,
              workspace: { kind: "directory", path: "/repo" },
              nativeProject: "proj",
              title: "Child",
              created: 2,
              updated: 10,
              activityAuthority: "current",
              activity: { session: childID, state: "idle" },
            },
            {
              id: alreadyUnknownID,
              workspace: { kind: "directory", path: "/repo" },
              nativeProject: "proj",
              title: "Already Unknown",
              created: 4,
              updated: 10,
              activityAuthority: "current",
              activity: { session: alreadyUnknownID, state: "idle" },
            },
          ],
        });
        // Stream-owned request coverage on child (affects child + parent ancestor).
        bridge.requests({
          stream,
          session: childID,
          complete: { authority: "current", ids: [], kind: "permission" },
        });
        bridge.requests({
          stream,
          session: childID,
          complete: { authority: "current", ids: [], kind: "question" },
        });
        bridge.requests({
          stream,
          session: parentID,
          complete: { authority: "current", ids: [], kind: "permission" },
        });
        bridge.requests({
          stream,
          session: parentID,
          complete: { authority: "current", ids: [], kind: "question" },
        });
        // alreadyUnknownID has NO request coverage yet so its index row is already "unknown".
        if (index) {
          assertEquals(
            index.getMetadata(alreadyUnknownID)?.activityAuthority,
            "unknown",
          );
        }

        // Streamless hydrated session with pulled request coverage (applyPulledRequests).
        bridge.ingestHydrated({
          id: pulledID,
          workspace: { kind: "directory", path: "/repo" },
          nativeProject: "proj",
          title: "Pulled",
          created: 3,
          updated: 10,
          activityAuthority: "current",
          activity: { session: pulledID, state: "idle" },
        });
        const permTok = bridge.markRequests({
          session: pulledID,
          kind: "permission",
        }).token;
        bridge.applyPulledRequests({
          session: pulledID,
          token: permTok,
          items: [],
        });
        const qTok = bridge.markRequests({
          session: pulledID,
          kind: "question",
        }).token;
        bridge.applyPulledRequests({
          session: pulledID,
          token: qTok,
          items: [],
        });
        assertEquals(
          bridge.uncoveredRequestSessions(pulledID, "permission"),
          [],
        );
        if (index) {
          assertEquals(
            index.getMetadata(parentID)?.activityAuthority,
            "current",
          );
          assertEquals(
            index.getMetadata(childID)?.activityAuthority,
            "current",
          );
          assertEquals(
            index.getMetadata(pulledID)?.activityAuthority,
            "current",
          );
        }

        // Clear counters before disconnect sequence.
        upserts.length = 0;
        packetCount = 0;

        if (order === "close-then-reconnecting") {
          bridge.close({ stream });
          if (withIndex) {
            assertEquals(
              packetCount,
              1,
              "close() must emit one publicationPacket",
            );
            // alreadyUnknownID was already "unknown" with unchanged attention/activity -> ZERO spurious upserts!
            assertEquals(
              upserts.filter((u) => u.id === alreadyUnknownID).length,
              0,
              "already-unknown row must not emit a spurious indexUpsert on disconnect",
            );
          }
          const firstPassCount = upserts.length;
          for (const sid of [parentID, childID, pulledID]) {
            const perSession = upserts.filter((u) => u.id === sid);
            assertEquals(
              perSession.length,
              1,
              `expected exactly one upsert for ${sid} on close`,
            );
            if (withIndex) {
              assertEquals(perSession[0].activityAuthority, "unknown");
            }
          }
          bridge.status({ state: "reconnecting" });
          assertEquals(upserts.length, firstPassCount);
        } else {
          bridge.status({ state: "reconnecting" });
          if (withIndex) {
            assertEquals(
              packetCount,
              1,
              "reconnecting must emit one publicationPacket",
            );
          }
          bridge.close({ stream });
          if (withIndex) {
            assertEquals(
              upserts.filter((u) => u.id === alreadyUnknownID).length,
              0,
            );
          }
          for (const sid of [parentID, childID, pulledID]) {
            const perSession = upserts.filter((u) => u.id === sid);
            assertEquals(
              perSession.length,
              1,
              `expected exactly one total upsert for ${sid} across reconnecting + close`,
            );
            if (withIndex) {
              assertEquals(perSession[0].activityAuthority, "unknown");
            }
          }
        }

        // Pulled coverage was retired so uncoveredRequestSessions includes pulledID again.
        if (withIndex) {
          assertEquals(
            bridge.uncoveredRequestSessions(pulledID, "permission"),
            [pulledID],
          );
        }

        // Drain microtask queue to inspect scheduled refreshRequests: must NEVER include pulledID!
        await Promise.resolve();
        const refreshedIDs = refreshCalls.flat();
        assertEquals(
          refreshedIDs.includes(pulledID),
          false,
          "streamless pulled sessions must not trigger refreshRequests on close",
        );
      } finally {
        publication.stop();
      }
    });
  }
}

Deno.test("retireDisconnected resets parent childPermissions/childQuestions to 0 in one atomic upsert when the last child request clears on disconnect", () => {
  const index = new IndexStore();
  const publication = new TranscriptPublication({
    replayops: 32,
    replaybytes: 16384,
  });
  const upserts: SessionMetadata[] = [];
  const parentID = "tstv1-clear-parent" as SessionID;
  const childID = "tstv1-clear-child" as SessionID;
  const bridge = createReportBridge({
    sink: {
      index,
      invalidate() {},
      connection() {},
      indexReset(rows) {
        index.resetMetadata(rows);
      },
      indexUpsert(row) {
        upserts.push(row);
        index.upsertMetadata(row);
      },
      indexRemove(key) {
        index.remove(key);
      },
      content() {},
      bootstrapComplete() {},
    },
    declaredMembers: () => ["permissions.list"],
    recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
    publication,
    now: () => 10,
    startGeneration: () => 1,
    diagnostic() {},
  });

  try {
    const stream = bridge.open({}).stream;
    bridge.sessions({
      stream,
      upsert: [
        {
          id: parentID,
          workspace: { kind: "directory", path: "/repo" },
          nativeProject: "proj",
          title: "Parent",
          created: 1,
          updated: 10,
          activityAuthority: "current",
          activity: { session: parentID, state: "idle" },
        },
        {
          id: childID,
          parentID,
          workspace: { kind: "directory", path: "/repo" },
          nativeProject: "proj",
          title: "Child",
          created: 2,
          updated: 10,
          activityAuthority: "current",
          activity: { session: childID, state: "idle" },
        },
      ],
    });
    // Record a stream-owned live permission on child (with undeclared request kinds so
    // coverage stays current after retirement), then remove the item while keeping a
    // stale childPermissions/childQuestions count on parent to verify affected projection resets it.
    bridge.requests({
      stream,
      session: childID,
      upsert: [{
        kind: "permission",
        id: "perm-last",
        options: [{ id: "once", kind: "once", label: "Allow" }],
      }],
    });
    assertEquals(index.getMetadata(parentID)?.attention.childPermissions, 1);
    bridge.requests({
      stream,
      session: childID,
      remove: ["perm-last"],
    });
    // Simulate a live permission mark / coverage transition where parent had stale counts
    // in the index and child's pending stream retires on close (leaving #child empty).
    bridge.requests({
      stream,
      session: childID,
      complete: { authority: "current", ids: [], kind: "permission" },
    });
    index.upsertMetadata({
      ...index.getMetadata(parentID)!,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 1,
        childQuestions: 1,
      },
    });
    upserts.length = 0;

    bridge.close({ stream });
    const parentUpserts = upserts.filter((u) => u.id === parentID);
    assertEquals(parentUpserts.length, 1);
    assertEquals(parentUpserts[0].attention.childPermissions, 0);
    assertEquals(parentUpserts[0].attention.childQuestions, 0);
    assertEquals(index.getMetadata(parentID)?.attention.childPermissions, 0);
    assertEquals(index.getMetadata(parentID)?.attention.childQuestions, 0);
  } finally {
    publication.stop();
  }
});

Deno.test("shouldRepairMissingMessage gates on subscription, current non-suspended stream, missing body, and open repair", () => {
  const base = {
    subscribed: true,
    deleted: false,
    suspended: false,
    streamCurrent: true,
    hasKnownBody: false,
    hasOpenRepair: false,
    hasRepairOwner: true,
  };
  assertEquals(shouldRepairMissingMessage(base), true);
  assertEquals(
    shouldRepairMissingMessage({ ...base, subscribed: false }),
    false,
  );
  assertEquals(shouldRepairMissingMessage({ ...base, deleted: true }), false);
  assertEquals(shouldRepairMissingMessage({ ...base, suspended: true }), false);
  assertEquals(
    shouldRepairMissingMessage({ ...base, streamCurrent: false }),
    false,
  );
  assertEquals(
    shouldRepairMissingMessage({ ...base, hasKnownBody: true }),
    false,
  );
  assertEquals(
    shouldRepairMissingMessage({ ...base, hasOpenRepair: true }),
    false,
  );
  assertEquals(
    shouldRepairMissingMessage({ ...base, hasRepairOwner: false }),
    false,
  );
});

Deno.test("missing-body ended activity records one gap receipt and repairs via message target", async () => {
  const reads: string[] = [];
  const replyID = "reply-missing";
  const repaired: MessageFact = {
    id: replyID,
    role: "assistant",
    time: { created: 1, completed: 2 },
    terminal: true,
    parts: [{ id: "p1", kind: "text", text: "Recovered answer" }],
  };
  const { bridge, publication, ops, stream } = liveFixture(
    (_id, messageID) => {
      reads.push(messageID);
      return Promise.resolve(repaired);
    },
  );
  const gapReceipts: {
    operation: string;
    state: string;
    reason?: string;
    messageID?: string;
  }[] = [];
  const origRecord = publication.replay.delivery.record.bind(
    publication.replay.delivery,
  );
  publication.replay.delivery.record = (entry) => {
    if (entry.state === "gap") gapReceipts.push(entry);
    origRecord(entry);
  };
  publication.subscriptions(session, 1);
  try {
    bridge.sessions({
      stream,
      activity: [{ session, state: "ended", reply: replyID }],
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assertEquals(reads, [replyID]);
    assertEquals(gapReceipts.length, 1);
    assertEquals(gapReceipts[0].operation, "transcript.repair");
    assertEquals(gapReceipts[0].reason, "missing-message-body");
    assertEquals(gapReceipts[0].messageID, replyID);
    const upserts = ops.filter((op) =>
      op.op === "message.upsert" && op.message.id === replyID
    );
    assertEquals(upserts.length, 1);
  } finally {
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("input.remove.messages supersedes a pending pure message repair before read admission", async () => {
  let reads = 0;
  const { bridge, publication, stream } = liveFixture(() => {
    reads++;
    return Promise.resolve(undefined);
  });
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      stream,
      session,
      repair: [{ message: "m-removed", part: "" }],
    });
    bridge.transcript({
      stream,
      session,
      remove: { messages: ["m-removed"] },
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assertEquals(reads, 0);
  } finally {
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("reduceMessage handles unterminated buffered deltas across empty-parts message repair without stream-gap throws", async () => {
  const timers = new ManualClock();
  using _timers = timers.install();
  const messageID = "reply-stream";
  const partID = "reply-stream:text:0";
  const repairGate = Promise.withResolvers<MessageFact>();
  const { bridge, publication, frames, stream } = liveFixture(() =>
    repairGate.promise
  );
  publication.subscriptions(session, 1);
  try {
    // 1. Open text part with a complete line + unterminated line-buffered tail before header arrives.
    bridge.transcript({
      stream,
      session,
      upsert: {
        parts: [{ message: messageID, part: { id: partID, kind: "text" } }],
      },
      append: [
        { message: messageID, part: partID, offset: 0, text: "Hello\n" },
        { message: messageID, part: partID, offset: 6, text: "Wor" },
      ],
      repair: [{ message: messageID, part: "" }],
    });
    // Flush microtask so repair starts, then resolve with an empty-parts non-terminal header.
    await Promise.resolve();
    repairGate.resolve({
      id: messageID,
      role: "assistant",
      time: { created: 1 },
      parts: [],
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();

    // 2. Continue streaming after repair and flush timers.
    bridge.transcript({
      stream,
      session,
      append: [{ message: messageID, part: partID, offset: 9, text: "ld\n" }],
    });
    while (timers.pending) timers.runNext();
    bridge.transcript({
      stream,
      session,
      ended: [{ message: messageID, part: partID }],
    });

    // Reduce every emitted ContentOp through reduceMessage: zero stream-gap throws and full text rendered.
    const state = new Map<string, Message>();
    for (const { op } of frames) {
      if (op.op === "message.upsert") {
        state.set(op.message.id, reduceMessage(state.get(op.message.id), op)!);
      } else if (op.op === "part.upsert" || op.op === "part.blocks") {
        const current = state.get(op.messageID);
        if (!current) continue;
        state.set(op.messageID, reduceMessage(current, op)!);
      }
    }
    const reduced = state.get(messageID);
    assert(reduced && reduced.role === "assistant");
    const part = reduced.parts.find((p) => p.id === partID);
    assert(part && part.kind === "text");
    assertEquals(part.blocks, markdown("Hello\nWorld\n"));
  } finally {
    repairGate.resolve({
      id: messageID,
      role: "assistant",
      time: { created: 1 },
      parts: [],
    });
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("reduceMessage preserves settled text part across empty-parts message repair and header-only terminal upsert", async () => {
  const messageID = "reply-settled";
  const partID = "reply-settled:text:0";
  const repairGate = Promise.withResolvers<MessageFact>();
  const { bridge, publication, frames, stream } = liveFixture(() =>
    repairGate.promise
  );
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      stream,
      session,
      upsert: {
        parts: [{ message: messageID, part: { id: partID, kind: "text" } }],
      },
      append: [{ message: messageID, part: partID, offset: 0, text: "Hello" }],
      ended: [{ message: messageID, part: partID }],
      repair: [{ message: messageID, part: "" }],
    });
    await Promise.resolve();
    repairGate.resolve({
      id: messageID,
      role: "assistant",
      time: { created: 1 },
      parts: [],
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();

    // Header-only completed message.upsert arrives after the empty-parts repair.
    bridge.transcript({
      stream,
      session,
      upsert: {
        messages: [{
          id: messageID,
          role: "assistant",
          time: { created: 1, completed: 2 },
          terminal: true,
          parts: [],
        }],
      },
    });

    const state = new Map<string, Message>();
    for (const { op } of frames) {
      if (op.op === "message.upsert") {
        state.set(op.message.id, reduceMessage(state.get(op.message.id), op)!);
      } else if (op.op === "part.upsert" || op.op === "part.blocks") {
        const current = state.get(op.messageID);
        if (!current) continue;
        state.set(op.messageID, reduceMessage(current, op)!);
      }
    }
    const reduced = state.get(messageID);
    assert(reduced && reduced.role === "assistant");
    const part = reduced.parts.find((p) => p.id === partID);
    assert(part && part.kind === "text");
    assertEquals(part.blocks, markdown("Hello"));
  } finally {
    repairGate.resolve({
      id: messageID,
      role: "assistant",
      time: { created: 1 },
      parts: [],
    });
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("terminal first message repair restores text settled before its header", async function testTerminalFirstHeader() {
  const messageID = "reply-terminal-first";
  const partID = "reply-terminal-first:text:0";
  const repairGate = Promise.withResolvers<MessageFact>();
  const { bridge, publication, frames, stream } = liveFixture(() =>
    repairGate.promise
  );
  publication.subscriptions(session, 1);
  const fact: MessageFact = {
    id: messageID,
    role: "assistant",
    time: { created: 1, completed: 2 },
    terminal: true,
    parts: [],
  };
  try {
    bridge.transcript({
      stream,
      session,
      upsert: {
        parts: [{ message: messageID, part: { id: partID, kind: "text" } }],
      },
      final: [{
        key: { message: messageID, part: partID },
        kind: "text",
        text: "Hello",
      }],
      repair: [{ message: messageID, part: "" }],
    });
    await Promise.resolve();
    repairGate.resolve(fact);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    const published = frames.findLast(({ op }) =>
      op.op === "message.upsert" && op.message.id === messageID
    )?.op;
    assert(published?.op === "message.upsert");
    const part = published.message.parts.find((part) => part.id === partID);
    assert(part?.kind === "text");
    assertEquals(part.blocks, markdown("Hello"));
  } finally {
    repairGate.resolve(fact);
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("applyRepair aligns stream/suspension boundary with acquireViewer across close+open and zero-stream rejection", async () => {
  const messageID = "reply-suspended";
  const partID = "p-open";
  const msgRead = Promise.withResolvers<MessageFact>();
  const partRead = Promise.withResolvers<MessageFact>();
  let callIndex = 0;
  const { bridge, publication, ops, stream: s1 } = liveFixture(
    (_id, msg) => {
      callIndex++;
      if (msg === "m-suspended-msg") return msgRead.promise;
      return partRead.promise;
    },
  );
  publication.subscriptions(session, 1);
  try {
    // Open an active part and a pending message repair on s1.
    bridge.transcript({
      stream: s1,
      session,
      snapshot: {
        messages: [{
          id: messageID,
          role: "assistant",
          time: { created: 1 },
          parts: [{ id: partID, kind: "text", text: "" }],
        }],
      },
      append: [{ message: messageID, part: partID, offset: 0, text: "open\n" }],
      repair: [{ message: "m-suspended-msg", part: "" }],
    });
    await Promise.resolve();
    assertEquals(callIndex, 1);

    // Close s1 -> streams.size === 0 -> suspended. In-flight message repair must be rejected (released on suspend).
    bridge.close({ stream: s1 });
    msgRead.resolve({
      id: "m-suspended-msg",
      role: "assistant",
      time: { created: 1, completed: 2 },
      terminal: true,
      parts: [],
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assertEquals(
      ops.some((op) =>
        op.op === "message.upsert" && op.message.id === "m-suspended-msg"
      ),
      false,
    );

    // Open s2 (before snapshot on s2): view is still suspended on s1, streams.size === 1.
    // acquireViewer(session) triggers keyed part repair (target.kind === "parts") which MUST still apply.
    const { stream: s2 } = bridge.open({});
    bridge.acquireViewer(session);
    partRead.resolve({
      id: messageID,
      role: "assistant",
      time: { created: 1, completed: 2 },
      terminal: true,
      parts: [{ id: partID, kind: "text", text: "recovered on s2" }],
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert(
      ops.some((op) =>
        op.op === "message.upsert" && op.message.id === messageID &&
        op.message.parts.some((p) =>
          p.id === partID && p.kind === "text" &&
          JSON.stringify(p.blocks).includes("recovered on s2")
        )
      ),
      "expected acquireViewer keyed part repair to apply while suspended with replacement stream s2 open",
    );

    // Meanwhile, a message-target repair request on suspended s2 must NOT be scheduled or applied.
    const before = callIndex;
    bridge.transcript({
      stream: s2,
      session,
      repair: [{ message: "m-blocked-suspended", part: "" }],
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assertEquals(callIndex, before);

    // And closing s2 (streams.size === 0) rejects all repairs.
    const zeroRead = Promise.withResolvers<MessageFact>();
    const { bridge: b2, publication: p2, ops: ops2, stream: z1 } = liveFixture(
      () => zeroRead.promise,
    );
    p2.subscriptions(session, 1);
    try {
      b2.transcript({
        stream: z1,
        session,
        snapshot: {
          messages: [{
            id: "m-zero",
            role: "assistant",
            time: { created: 1 },
            parts: [{ id: "p0", kind: "text", text: "" }],
          }],
        },
        append: [{ message: "m-zero", part: "p0", offset: 0, text: "line\n" }],
      });
      b2.close({ stream: z1 });
      const z2 = b2.open({}).stream;
      b2.acquireViewer(session);
      b2.close({ stream: z2 });
      const cut = ops2.length;
      zeroRead.resolve({
        id: "m-zero",
        role: "assistant",
        time: { created: 1, completed: 2 },
        terminal: true,
        parts: [{ id: "p0", kind: "text", text: "should not apply" }],
      });
      for (let i = 0; i < 4; i++) await Promise.resolve();
      assertEquals(
        ops2.slice(cut).some((op) => op.op === "message.upsert"),
        false,
      );
    } finally {
      await b2.stopTranscript();
      p2.stop();
    }
  } finally {
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("non-terminal empty-parts message repair preserves existing blockedGaps and applyRepair only clears fact.id gaps", async () => {
  // 1. Unrelated blocked gap on m-other survives keyed repair of m-one.
  const reads: string[] = [];
  const { bridge, publication, ops, stream } = liveFixture(
    (_id, messageID) => {
      reads.push(messageID);
      if (messageID === "m-one") {
        return Promise.resolve({
          id: "m-one",
          role: "assistant",
          time: { created: 1, completed: 2 },
          terminal: true,
          parts: [{ id: "p-one", kind: "text", text: "one" }],
        });
      }
      if (messageID === "m-header") {
        return Promise.resolve({
          id: "m-header",
          role: "assistant",
          time: { created: 1 },
          parts: [],
        });
      }
      return Promise.resolve(undefined);
    },
  );
  publication.subscriptions(session, 1);
  try {
    // Seed m-other with a live part, then invalidate view via unseeded append when view is already invalid,
    // recording a blockedGap on m-other/p-other.
    bridge.transcript({
      stream,
      session,
      upsert: {
        messages: [{
          id: "m-other",
          role: "assistant",
          time: { created: 1 },
          parts: [{ id: "p-other", kind: "text", text: "" }],
        }],
      },
      invalid: { from: "m-other" },
    });
    // Trigger an unseeded append on m-other while view.invalid is true -> blockedGaps has m-other/p-other.
    // Note: transcriptAppend returns early when view.invalid is true, so trigger blockedGaps via keyed repair missing part.
    const {
      bridge: b,
      publication: p,
      stream: s,
    } = liveFixture((_id, messageID) => {
      if (messageID === "m-blocked") {
        return Promise.resolve({
          id: "m-blocked",
          role: "assistant",
          time: { created: 1 },
          parts: [],
        });
      }
      if (messageID === "m-clean") {
        return Promise.resolve({
          id: "m-clean",
          role: "assistant",
          time: { created: 2, completed: 3 },
          terminal: true,
          parts: [{ id: "p-clean", kind: "text", text: "clean" }],
        });
      }
      return Promise.resolve(undefined);
    });
    p.subscriptions(session, 1);
    try {
      // Seed m-blocked with an unseeded keyed part repair that returns empty parts -> marks blockedGaps on m-blocked/p-miss ("pending").
      b.transcript({
        stream: s,
        session,
        repair: [{ message: "m-blocked", part: "p-miss" }],
      });
      for (let i = 0; i < 6; i++) await Promise.resolve();
      // Now request a non-terminal empty-parts message repair on m-blocked (should NOT clear blockedGaps on m-blocked/p-miss).
      b.transcript({
        stream: s,
        session,
        repair: [{ message: "m-blocked", part: "" }],
      });
      // And repair an unrelated message m-clean -> must NOT wipe m-blocked's blockedGaps!
      b.transcript({
        stream: s,
        session,
        repair: [{ message: "m-clean", part: "p-clean" }],
      });
      for (let i = 0; i < 6; i++) await Promise.resolve();
      // m-blocked must still be recovering (pending its missing part), while m-clean is settled.
      assertEquals(b.recovery(session), [{
        messageID: "m-blocked",
        partID: "p-miss",
        generation: 1,
        state: "recovering",
      }]);
    } finally {
      await b.stopTranscript();
      p.stop();
    }

    // Also verify non-terminal empty-parts message repair on m-header leaves view.invalid intact when unkeyedInvalid was set.
    bridge.transcript({
      stream,
      session,
      repair: [{ message: "m-header", part: "" }],
    });
    for (let i = 0; i < 6; i++) await Promise.resolve();
    assert(reads.includes("m-header"));
    // Because view.invalid was set by invalid: { from: "m-other" }, appending to m-header is still blocked until a snapshot or unkeyed repair resolves it.
    const beforeOps = ops.length;
    bridge.transcript({
      stream,
      session,
      append: [{
        message: "m-header",
        part: "p-h",
        offset: 0,
        text: "blocked",
      }],
    });
    assertEquals(ops.length, beforeOps);
  } finally {
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("acquireViewer and releaseViewer synchronizeStart across start generations", async () => {
  let gen = 1;
  let reads = 0;
  const publication = new TranscriptPublication({
    replayops: 32,
    replaybytes: 16384,
  });
  const bridge = createReportBridge({
    sink: {
      invalidate() {},
      connection() {},
      indexReset() {},
      indexUpsert() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
    },
    readRepair: () => {
      reads++;
      return Promise.resolve(undefined);
    },
    recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
    publication,
    now: () => 10,
    startGeneration: () => gen,
    diagnostic() {},
  });
  publication.subscriptions(session, 1);
  try {
    const { stream: s1 } = bridge.open({});
    bridge.transcript({
      stream: s1,
      session,
      snapshot: {
        messages: [{
          id: "m-gen1",
          role: "assistant",
          time: { created: 1 },
          parts: [{ id: "p-gen1", kind: "text", text: "" }],
        }],
      },
      append: [{ message: "m-gen1", part: "p-gen1", offset: 0, text: "old\n" }],
    });
    bridge.close({ stream: s1 });
    // Advance start generation (simulating detach/reattach before adapter.start opens a new stream).
    gen = 2;
    // acquireViewer must synchronizeStart(), clearing stale gen-1 suspended state and issuing zero reads.
    bridge.acquireViewer(session);
    bridge.releaseViewer(session);
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assertEquals(reads, 0);
    assertEquals(bridge.recovery(session), []);
  } finally {
    await bridge.stopTranscript();
    publication.stop();
  }
});
