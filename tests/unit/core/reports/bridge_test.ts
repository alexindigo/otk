// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { markdown } from "@otk/content";
import type {
  MessageFact,
  SessionFact,
  SessionID,
  SessionsLiveOutcomesResult,
} from "@otk/contract";
import {
  type HarnessSink,
  SessionIndex,
  type TranscriptIngress,
} from "@otk/harness";
import type { ContentOp } from "@otk/protocol";
import {
  createReportBridge,
  harnessStatusFor,
  messageFactToMessage,
  partFactToPart,
  type ReportBridgeOptions,
  requestFactToOp,
  sessionFactToMetadata,
  snapshotRange,
  snapshotRemovals,
} from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";
import { heldOperation } from "../../../../core/held-transcript-input.ts";

const session = "tstv1-a" as SessionID;
const other = "tstv1-b" as SessionID;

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
  const reported = {
    ...failure,
    field: undefined,
    facts: { ...failure.facts, status: undefined },
  };
  const outcomeTime = { state: "unknown", reason: "No native clock" } as const;
  const message = messageFactToMessage(session, {
    id: "failure",
    role: "context",
    time: { created: 10 },
    outcomeTime,
    runStatus: {
      turnID: "prompt",
      at: 10,
      state: "failed",
      cause: "Usage limit reached",
    },
    runFailure: reported,
    parts: [{
      kind: "external",
      id: "failure:record",
      publicFailure: reported,
    }],
  });
  assert(message.role === "context" && message.runStatus?.state === "failed");
  assertEquals(message.outcomeTime, outcomeTime);
  assertEquals(message.runStatus.failure, failure);
  assert(!Object.hasOwn(message.runStatus.failure!, "field"));
  assert(!Object.hasOwn(message.runStatus.failure!.facts!, "status"));
  const part = message.parts[0];
  assert(part.kind === "external");
  assertEquals(part.failure, failure);
  assert(!Object.hasOwn(part.failure!, "field"));
  assert(!Object.hasOwn(part.failure!.facts!, "status"));
});

Deno.test("structured session failures keep exact state and explicit clearing across projections", function testSessionFailureProjection() {
  const index = new SessionIndex();
  const { bridge, stream, calls } = fixture([], { index });
  const observation = {
    id: "native-error",
    source: "event" as const,
    message: "Usage limit reached",
    failure: {
      code: "provider.auth",
      retry: "none" as const,
      diagnosticID: "diagnostic",
      facts: { reason: "Usage limit reached" },
    },
  };
  const expected = { revision: 7, observations: [observation] };
  const reported = {
    revision: 7,
    currentRequestID: undefined,
    observations: [{
      ...observation,
      eventID: undefined,
      failure: { ...observation.failure, diagnosticSource: undefined },
    }],
  };
  const fact = { id: session, failure: reported };
  bridge.sessions({ stream, upsert: [fact] });
  bridge.sessions({ stream, upsert: [{ id: session }] });
  bridge.transcript({ stream, session, state: { failure: reported } });
  const read = sessionFactToMetadata(fact).attention.errorState;
  const indexed = index.getMetadata(session)?.attention.errorState;
  const published = calls.at(-1)?.[2] as ContentOp | undefined;
  assert(published?.op === "session.error");
  for (const state of [read, indexed, published.errorState]) {
    assertEquals(state, expected);
    assert(!Object.hasOwn(state!, "currentRequestID"));
    assert(!Object.hasOwn(state!.observations[0], "eventID"));
    assert(!Object.hasOwn(state!.observations[0].failure!, "diagnosticSource"));
  }
  assertEquals(published.error, observation.message);

  const cleared = { revision: 8, observations: [] };
  bridge.sessions({
    stream,
    upsert: [{
      id: session,
      failure: { ...reported, revision: 8 },
      cleared: ["failure"],
    }],
  });
  bridge.transcript({ stream, session, state: { failure: cleared } });
  assertEquals(index.getMetadata(session)?.attention.errorState, cleared);
  assertEquals(calls.at(-1), ["publish", session, {
    op: "session.error",
    errorState: cleared,
    error: undefined,
  }]);
  assert(Object.hasOwn(calls.at(-1)?.[2] as object, "error"));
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

function fixture(
  members: string[] = [],
  { index, retainedSessions, ...reads }:
    & Pick<
      ReportBridgeOptions,
      "readSession" | "readQuestions" | "readOutcomes" | "refreshRequests"
    >
    & Pick<HarnessSink, "index" | "retainedSessions"> = {},
) {
  const calls: unknown[][] = [];
  const retirements: unknown[][] = [];
  const deleting = new Set<string>();
  const sink = {
    index,
    retainedSessions,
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
      index?.upsertMetadata(entry);
      calls.push(["upsert", entry.id, entry.activityAuthority]);
    },
    indexRemove: function indexRemove(id) {
      index?.remove(id);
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
    part: function part() {
      return undefined;
    },
    observeOutput: function observeOutput(id, message, first, last) {
      calls.push(["output", id, message, first, last]);
    },
  } satisfies Partial<TranscriptIngress>;
  let generation = 1;
  function advance() {
    generation++;
  }
  const bridge = createReportBridge({
    ...reads,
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

Deno.test("deleted request routes cannot publish a late read across same-stream readmission", async function testDeletedRequestRoute() {
  const index = new SessionIndex();
  const begun = Promise.withResolvers<SessionID>();
  const late = Promise.withResolvers<SessionFact>();
  const routeReads: SessionID[] = [];
  const { bridge, stream } = fixture(["questions.list"], {
    index,
    readSession: function readSession(id) {
      routeReads.push(id);
      begun.resolve(id);
      return late.promise;
    },
    readQuestions: function readQuestions() {
      return Promise.resolve();
    },
  });
  bridge.sessions({ stream, upsert: [{ id: session }] });
  const upsert = [{ id: "request", kind: "question" }];
  bridge.requests({ stream, session, upsert });
  assertEquals(await begun.promise, session);
  const oldRoute = bridge.refreshQuestions(session);
  await Promise.resolve(); // Let refreshQuestions join the original attempt.

  bridge.sessions({ stream, remove: [session] });
  bridge.requests({ stream, session, upsert });
  assertEquals(
    bridge.mergeListed([sessionFactToMetadata({ id: session })]),
    [],
  );
  await Promise.resolve();
  assertEquals(routeReads, [session]);
  assertEquals(index.getMetadata(session), undefined);

  bridge.sessions({ stream, upsert: [{ id: session, title: "Fresh" }] });
  late.resolve({
    id: session,
    title: "Stale route",
    updated: 100,
    workspace: { kind: "directory", path: "/old" },
  });
  await oldRoute;
  assertEquals(index.getMetadata(session)?.title, "Fresh");
  assertEquals(index.getMetadata(session)?.directory, "");
});

Deno.test("an accepted durable tombstone fences every active report stream until a new native upsert", function testDurableRemovalFencesReports() {
  const { bridge, stream, calls, retirements } = fixture(["questions.list"]);
  bridge.sessions({ stream, upsert: [{ id: session }] });
  const other = bridge.open({}).stream;
  bridge.sessions({ stream: other, upsert: [{ id: session }] });
  const { token } = bridge.markRequests({ session });
  bridge.observeDurableRemoval(session);
  bridge.observeDurableRemoval(session);
  assertEquals(retirements, [
    ["session-ended", session, "deleted"],
    ["release", session],
    ["reset-clock", session],
  ]);
  const before = calls.length;
  bridge.sessions({ stream, activity: [{ session, state: "busy" }] });
  const items = [{ id: "stale", kind: "question" }];
  bridge.requests({ stream: other, session, upsert: items });
  assertEquals(
    bridge.mergeListed([sessionFactToMetadata({ id: session })]),
    [],
  );
  assertEquals(calls.length, before);

  bridge.sessions({ stream: other, upsert: [{ id: session }] });
  assertEquals(calls.slice(before), [["upsert", session, "unknown"]]);
  bridge.applyPulledRequests({ session, token, items });
  assertEquals(bridge.requestViews(session), []);
});

Deno.test("retained outcomes cannot cross deletion but still apply to uninterrupted sessions", async function testDeletedRetainedOutcome() {
  const index = new SessionIndex();
  const outcomes = Promise.withResolvers<SessionsLiveOutcomesResult>();
  const { bridge, stream } = fixture([], {
    index,
    retainedSessions: [session, other],
    readOutcomes: function readOutcomes() {
      return outcomes.promise;
    },
  });
  bridge.sessions({
    stream,
    upsert: [{ id: session }, { id: other }],
    bootstrapped: true,
  });
  bridge.sessions({ stream, remove: [session] });
  bridge.sessions({ stream, upsert: [{ id: session }] });
  const failure = {
    code: "provider.auth",
    retry: "none" as const,
    diagnosticID: "diagnostic",
  };
  const terminal = {
    terminal: 10,
    outcome: "failed",
    failure: { ...failure, field: undefined },
  };
  outcomes.resolve({
    items: [{ id: session, terminal }, { id: other, terminal }],
  });
  await outcomes.promise;
  assertEquals(index.getMetadata(session)?.activity?.terminal, undefined);
  const published = index.getMetadata(other)?.activity?.terminalFailure;
  assertEquals(published, failure);
  assert(!Object.hasOwn(published!, "field"));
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

Deno.test("a held page reuses the parser output of its open stream part", function testHeldPageParseOwner() {
  const { bridge, publication, stream } = liveFixture();
  const id = "message";
  const part = { kind: "text", id: "part" } as const;
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({
      stream,
      session,
      snapshot: {
        messages: [{
          id,
          role: "assistant",
          time: { created: 1 },
          parts: [part],
        }],
      },
      append: [{
        message: id,
        part: part.id,
        offset: 0,
        text: "Event-owned text\n",
      }],
    });
    const live = publication.part(session, id, part.id);
    const result = bridge.projectHeldPageMessage(session, {
      id,
      role: "assistant",
      time: { created: 1 },
      parts: [{ ...part, text: "Checkpoint replaced by event" }],
    });
    const body = result.parts[0];
    assert(body.kind === "text" && live?.kind === "text");
    assertStrictEquals(body.blocks, live.blocks);
  } finally {
    publication.stop();
  }
});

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
  const reads: [SessionID, string][] = [];
  const { bridge, publication, ops, stream } = liveFixture(
    function read(id, messageID) {
      reads.push([id, messageID]);
      return reads.length === 1 ? first.promise : retry.promise;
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

    const [body, ready] = ops.slice(cut);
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
    assertEquals(ready, {
      op: "stream.recovery",
      ...recovery,
      generation: 2,
      state: "ready",
    });
    for (const [index, part] of body.message.parts.entries()) {
      assert(part.kind === "text");
      const text = repaired.parts[index].text!;
      const visible = text.slice(0, text.lastIndexOf("\n") + 1);
      assertEquals(part.blocks, markdown(visible));
      assertEquals(part.stream?.sourceLength, visible.length);
      assertEquals(part.stream?.mode, "replace");
      assertEquals(publication.source(part.id, session, prefix.id), text);
    }
    assertEquals(bridge.recovery(session), []);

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
  } finally {
    first.resolve(repaired);
    retry.resolve(repaired);
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("keyed repair publishes whole lines and keeps the raw tail until end", async function testRepairLineBatching() {
  const text = "Complete line\nHeld tail";
  const repair = Promise.withResolvers<MessageFact>();
  const { bridge, publication, ops, stream } = liveFixture(function read() {
    return repair.promise;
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
    assert(ready?.op === "stream.recovery" && ready.state === "ready");

    const replacement = ops.length;
    bridge.transcript({
      ...scope,
      append: [{ ...key, offset: text.length, text: "untrusted\n" }],
    });
    assertEquals(ops.slice(replacement), []);
    assertEquals(publication.source(key.part, session, key.message), text);

    bridge.transcript({ ...scope, ended: [key] });
    const final = ops.at(-1);
    assert(final?.op === "part.upsert" && final.part.kind === "text");
    assertEquals(final.part.blocks, markdown(text));
    assertEquals(final.part.stream, undefined);
  } finally {
    repair.resolve(point);
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("a live part supersedes a reported gap before its point read starts", async function testReportedGapSupersession() {
  let reads = 0;
  const { bridge, publication, stream } = liveFixture(function read() {
    reads++;
    return Promise.resolve(undefined);
  });
  const scope = { session, stream };
  const key = { message: "reply", part: "text" };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({ ...scope, snapshot: { messages: [] } });
    bridge.transcript({ ...scope, repair: [key] });
    assertEquals(bridge.recovery(session), [{
      messageID: key.message,
      partID: key.part,
      generation: 1,
      state: "recovering",
    }]);
    bridge.transcript({
      ...scope,
      upsert: {
        parts: [{ message: key.message, part: { id: key.part, kind: "text" } }],
      },
    });
    await Promise.resolve();
    assertEquals(reads, 0);
    assertEquals(bridge.recovery(session), []);
  } finally {
    await bridge.stopTranscript();
    publication.stop();
  }
});

Deno.test("a keyed point without the reported part does not certify that repair", async function testIncompleteReportedPoint() {
  const result = Promise.withResolvers<MessageFact>();
  const { bridge, publication, ops, stream } = liveFixture(function read() {
    return result.promise;
  });
  const scope = { session, stream };
  const key = { message: "reply", part: "missing" };
  const point: MessageFact = {
    id: key.message,
    role: "assistant",
    time: { created: 1 },
    parts: [{ kind: "text", id: "other", text: "Known line\n" }],
  };
  publication.subscriptions(session, 1);
  try {
    bridge.transcript({ ...scope, snapshot: { messages: [] } });
    bridge.transcript({ ...scope, repair: [key] });
    await Promise.resolve();
    const cut = ops.length;
    result.resolve(point);
    await result.promise;
    assertEquals(bridge.recovery(session), [{
      messageID: key.message,
      partID: key.part,
      generation: 1,
      state: "recovering",
    }]);
    assertEquals(
      ops.slice(cut).map(function operation(op) {
        return op.op;
      }),
      ["message.upsert"],
    );
    assertEquals(
      publication.source("other", session, key.message),
      "Known line\n",
    );
  } finally {
    result.resolve(point);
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

Deno.test("stream close refreshes only sessions whose request evidence it retires", async function testRequestCloseScope() {
  const refreshes: SessionID[][] = [];
  const { bridge, stream } = fixture(["questions.list"], {
    refreshRequests: (ids) => refreshes.push([...ids]),
  });
  bridge.sessions({ stream, upsert: [{ id: session }] });
  bridge.close({ stream });
  await Promise.resolve();
  assertEquals(refreshes, []);

  const covered = bridge.open({}).stream;
  const independent = bridge.open({}).stream;
  const live = "test-live-request-owner" as SessionID;
  const unknown = "test-unknown-request-owner" as SessionID;
  bridge.sessions({
    stream: covered,
    upsert: [{ id: session }, { id: other }, { id: live }, { id: unknown }],
  });
  bridge.requests({
    stream: covered,
    session,
    complete: { kind: "question", ids: [], authority: "current" },
  });
  bridge.requests({
    stream: independent,
    session: other,
    complete: { kind: "question", ids: [], authority: "current" },
  });
  bridge.requests({
    stream: covered,
    session: unknown,
    complete: { kind: "question", ids: [], authority: "unknown" },
  });
  bridge.requests({
    stream: covered,
    session: live,
    upsert: [{ id: "ask", kind: "question" }],
  });
  bridge.close({ stream: covered });
  await Promise.resolve();
  assertEquals(refreshes, [[session, live]]);
  bridge.close({ stream: independent });
  await Promise.resolve();
  assertEquals(refreshes, [[session, live], [other]]);
  const replaced = bridge.open({}).stream;
  bridge.requests({
    stream: replaced,
    session,
    complete: { kind: "question", ids: [], authority: "current" },
  });
  bridge.close({ stream: replaced });
  bridge.open({ instanceRestarted: true });
  await Promise.resolve();
  assertEquals(refreshes, [[session, live], [other]]);
});

Deno.test("unavailable request coverage preserves stale native activity", function testStaleActivityWithUnknownRequests() {
  const index = new SessionIndex();
  const { bridge, stream } = fixture(["questions.list"], { index });
  bridge.sessions({
    stream,
    upsert: [{ id: session, activityAuthority: "stale" }],
  });
  bridge.requests({
    stream,
    session,
    complete: { kind: "question", ids: [], authority: "unknown" },
  });
  assertEquals(index.getMetadata(session)?.activityAuthority, "stale");
  assertEquals(index.getMetadata(session)?.activity?.inputs?.fresh, false);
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
    ["session-ended", session, "idle"],
    ["upsert", other, "stale"],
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

Deno.test("a reported native output clock refines the message without replacing its body", function testReportedClock() {
  const { bridge, stream, calls } = fixture();
  bridge.transcript({
    stream,
    session,
    clocks: [{ message: "m", lastOutput: 12 }],
  });
  assertEquals(
    calls.filter(function published([name]) {
      return name === "publish";
    }),
    [
      ["publish", session, {
        op: "message.clock",
        messageID: "m",
        lastOutput: 12,
      }],
    ],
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
  const current: MessageFact = {
    id: reply,
    role: "assistant",
    time: { created: 1 },
    outcomeTime: { state: "known", at: 2, source: "completed" },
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
    assert(!Object.hasOwn(restart.message, "outcomeTime"));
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
    ["authority", "seeds", "project"],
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
