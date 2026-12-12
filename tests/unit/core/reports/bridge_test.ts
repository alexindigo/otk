// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import type { HarnessSink, TranscriptIngress } from "@otk/harness";
import {
  createReportBridge,
  harnessStatusFor,
  messageFactToMessage,
  partFactToPart,
  requestFactToOp,
  sessionFactToMetadata,
  snapshotRange,
  snapshotRemovals,
} from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";
import { heldOperation } from "../../../../core/held-transcript-input.ts";

const session = "tstv1-a" as SessionID;
const other = "tstv1-b" as SessionID;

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
  const { bridge, stream, calls, advance, retirements } = fixture();
  bridge.sessions({ stream, upsert: [{ id: session }] });
  bridge.sessions({ stream, remove: [session] });
  assertEquals(retirements, [
    ["session-ended", session, "deleted"],
    ["release", session],
    ["reset-clock", session],
  ]);
  const count = calls.length;
  bridge.sessions({
    stream,
    upsert: [{ id: session }],
    activity: [{ session, state: "busy", reply: "r" }],
  });
  bridge.transcript({ stream, session, snapshot: { messages: [] } });
  assertEquals(calls.length, count);
  advance();
  bridge.sessions({
    stream: bridge.open({}).stream,
    upsert: [{ id: session }],
  });
  assertEquals(calls.length, count + 1);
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

function liveFixture() {
  const publication = new TranscriptPublication({
    replayops: 32,
    replaybytes: 16384,
  });
  const ops: Parameters<TranscriptIngress["publish"]>[1][] = [];
  publication.bind(function emit(_id, op) {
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
    publication,
    now: function now() {
      return 10;
    },
    startGeneration: function startGeneration() {
      return 1;
    },
    diagnostic: function diagnostic() {},
  });
  return { bridge, publication, ops, stream: bridge.open({}).stream };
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

Deno.test("stream close releases joined sessions and an earlier start is fenced", function testStream() {
  const { bridge, stream, calls, advance } = fixture();
  bridge.sessions({ stream, upsert: [{ id: session }] });
  bridge.close({ stream });
  assertEquals(calls.slice(-2), [["upsert", session, "stale"], [
    "release",
    session,
  ]]);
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
  assertEquals(
    calls.slice(0, 4).map(function op(call) {
      return (call[2] as { op: string }).op;
    }),
    ["session.selection", "session.revert", "todo.set", "diff.set"],
  );
  assertEquals(calls.slice(4), [
    ["repair", session, { kind: "message", messageID: "m" }],
    ["invalid", session],
    ["notify", session],
  ]);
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
