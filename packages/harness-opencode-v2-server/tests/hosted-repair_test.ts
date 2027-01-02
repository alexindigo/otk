// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { cfg } from "../../../tests/support/config.ts";
import { hostedFixture } from "../../../tests/support/hosted-registration.ts";
import {
  bounded,
  resources,
  tempDir,
  test,
} from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import {
  classifyMissingLiveEvent,
  isRecoverableBackfillError,
  planReconnectBackfills,
  RECONNECT_TAIL_BACKFILL_LIMIT,
  shouldReconcileRootHold,
} from "../transcript.ts";
import { V2MissingSession } from "../client.ts";
import {
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "../native-failures.ts";
import {
  nativeCursor,
  nativeForwardCursor,
  type NativeMessage,
} from "../messages.ts";
import { partID } from "../map.ts";
import { registration } from "../registration.ts";

type ContentOp = Parameters<
  NonNullable<Parameters<typeof testPublication>[1]>
>[1];

test("hosted V2 preserves a failed native point repair across page reads and acquires it on Retry", async function hostedRepair() {
  const { harness, messages } = cfg();
  const id = "opcv2-ses_repair", messageID = "msg_repair";
  const sessionPath = "/api/session/ses_repair";
  const raw = {
    id: "ses_repair",
    title: "Repair",
    projectID: "project",
    location: { directory: "/repo" },
    time: { created: 1, updated: 3 },
  };
  const reply = {
    id: messageID,
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 2 },
    content: [{ type: "text", text: "trusted prefix\n\n" }],
  };
  const keys: string[] = [];
  const unavailable = Promise.withResolvers<void>();
  const checkpointed = Promise.withResolvers<ContentOp>();
  const ready = Promise.withResolvers<ContentOp | undefined>();
  const connected = Promise.withResolvers<void>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let repaired: ContentOp | undefined;
  const encoder = new TextEncoder();
  function frame(value: object) {
    stream.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
  }
  function respond(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === "/api/info") {
      return Response.json({ version: "2.2.6", pid: 42 });
    }
    if (path === "/api/debug/location") return Response.json([]);
    if (path === "/api/session/active") return Response.json({ data: {} });
    if (path === "/api/shell") return Response.json({ data: [] });
    if (path === sessionPath) return Response.json({ data: raw });
    if (path === `${sessionPath}/inbox`) return Response.json({ data: [] });
    if (path === `${sessionPath}/message`) {
      return Response.json({ data: [reply], cursor: {} });
    }
    if (path === `${sessionPath}/message/${messageID}`) {
      keys.push(path);
      return keys.length === 1
        ? new Response(null, { status: 503 })
        : Response.json({
          data: {
            ...reply,
            content: [...reply.content, {
              type: "tool",
              id: "missing-tool",
              name: "read",
              executed: false,
              time: { created: 2, ran: 3, completed: 4 },
              state: {
                status: "completed",
                input: { path: "example.txt" },
                content: [{ type: "text", text: "repaired point" }],
              },
            }],
          },
        });
    }
    if (path === "/api/event") {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            frame({ type: "server.connected", data: {} });
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response(null, { status: 404 });
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    respond,
  );
  resources().defer("native repair server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-hosted-repair-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const { core } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  resources().defer("hosted repair adapter", () => core.stop());
  await core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content(sessionID, op) {
      if (sessionID !== id) return;
      if (op.op === "message.upsert") {
        repaired = op;
        if (
          op.message.parts.some(({ id }) =>
            id === partID(messageID, "tool", "missing-tool")
          )
        ) {
          checkpointed.resolve(op);
        }
      }
      if (op.op !== "stream.recovery") return;
      if (op.state === "unavailable") unavailable.resolve();
      if (op.state === "ready") ready.resolve(repaired);
    },
  });
  await bounded("native repair stream connected", connected.promise);
  core.subscriptions(id, 1);
  const initial = await core.listMessages(id, {});
  assert(JSON.stringify(initial.items).includes("trusted prefix"));
  frame({
    type: "session.tool.input.delta",
    data: {
      sessionID: raw.id,
      assistantMessageID: messageID,
      id: "missing-tool",
      delta: "missing native start",
    },
  });
  await bounded("point read reported unavailable", unavailable.promise);
  for (let read = 0; read < 2; read++) {
    const page = await core.listMessages(id, {});
    assertEquals(
      page.recovering.map(({ messageID, partID, state }) => ({
        messageID,
        partID,
        state,
      })),
      [
        {
          messageID,
          partID: partID(messageID, "tool", "missing-tool"),
          state: "unavailable",
        },
      ],
    );
    assert(JSON.stringify(page.items).includes("trusted prefix"));
    assertEquals(keys.length, 1);
  }
  await core.listMessages(id, { retryRecovery: true });
  const retryUpsert = await bounded(
    "non-terminal retry applied point repair",
    checkpointed.promise,
  );
  assert(retryUpsert.op === "message.upsert");
  assert(JSON.stringify(retryUpsert).includes("repaired point"));
  const recoveringPage = await core.listMessages(id, {});
  assertEquals(
    recoveringPage.recovering.map(({ messageID, partID, state }) => ({
      messageID,
      partID,
      state,
    })),
    [
      {
        messageID,
        partID: partID(messageID, "tool", "missing-tool"),
        state: "recovering",
      },
    ],
  );
  assertEquals(keys, Array(2).fill(`${sessionPath}/message/${messageID}`));
  frame({
    type: "session.step.ended",
    created: 5,
    data: {
      sessionID: raw.id,
      assistantMessageID: messageID,
      finish: "stop",
    },
  });
  const replacement = await bounded(
    "point repair settled ready after terminal edge",
    ready.promise,
  );
  assert(replacement?.op === "message.upsert");
  assert(
    replacement.message.parts.some(({ id }) =>
      id === partID(messageID, "tool", "missing-tool")
    ),
  );
  assert(JSON.stringify(replacement).includes("repaired point"));
  assertEquals(keys, Array(3).fill(`${sessionPath}/message/${messageID}`));
});

test("Transcript.readRepair preserves native sourceOrder from options.facts", async function repairUsesNativeFacts() {
  const { harness, messages } = cfg();
  const id = "opcv2-ses_repair_order", messageID = "msg_ten";
  const sessionPath = "/api/session/ses_repair_order";
  const raw = {
    id: "ses_repair_order",
    title: "Order",
    projectID: "project",
    location: { directory: "/repo" },
    time: { created: 1, updated: 3 },
  };
  const reply = {
    id: messageID,
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 2 },
    content: [{ type: "text", text: "native sequenced" }],
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/debug/location") return Response.json([]);
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/shell") return Response.json({ data: [] });
      if (path === sessionPath) return Response.json({ data: raw });
      if (path === `${sessionPath}/message/${messageID}`) {
        return Response.json({ data: reply });
      }
      if (path === `${sessionPath}/message`) {
        return Response.json({ data: [reply], cursor: {} });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  'data: {"type":"server.connected","data":{}}\n\n',
                ),
              );
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("repair order server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-repair-order-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const connected = Promise.withResolvers<void>();
  const { core, native } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  await core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    content() {},
    invalidate() {},
    bootstrapComplete() {},
  });
  resources().defer("repair order adapter", () => core.stop());
  await bounded("connected", connected.promise);
  native.transcript.options.facts = () =>
    Promise.resolve({
      source: "sql:fixture",
      metadata: { boundaries: [] },
      contexts: { [messageID]: { order: 10, replyTo: "msg_user" } },
    });
  const fact = await native.transcript.readRepair(
    id,
    messageID,
    new AbortController().signal,
  );
  assertEquals(fact?.sourceOrder, 10);
});

Deno.test("classifyMissingLiveEvent, planReconnectBackfills, isRecoverableBackfillError, and shouldReconcileRootHold", () => {
  assertEquals(
    classifyMissingLiveEvent({
      subscribed: false,
      hasLive: false,
      eventType: "session.text.started",
    }),
    "none",
  );
  assertEquals(
    classifyMissingLiveEvent({
      subscribed: true,
      hasLive: true,
      eventType: "session.text.delta",
    }),
    "none",
  );
  assertEquals(
    classifyMissingLiveEvent({
      subscribed: true,
      hasLive: false,
      eventType: "session.step.streamed",
    }),
    "request-message",
  );
  assertEquals(
    classifyMissingLiveEvent({
      subscribed: true,
      hasLive: false,
      eventType: "session.text.started",
    }),
    "request-message",
  );
  assertEquals(
    classifyMissingLiveEvent({
      subscribed: true,
      hasLive: false,
      eventType: "session.reasoning.delta",
    }),
    "request-message",
  );
  assertEquals(
    classifyMissingLiveEvent({
      subscribed: true,
      hasLive: false,
      eventType: "session.step.ended",
    }),
    "terminal-message",
  );
  assertEquals(
    classifyMissingLiveEvent({
      subscribed: true,
      hasLive: false,
      eventType: "session.step.failed",
    }),
    "terminal-message",
  );
  assertEquals(
    classifyMissingLiveEvent({
      subscribed: true,
      hasLive: false,
      eventType: "session.usage.updated",
    }),
    "none",
  );

  assertEquals(
    planReconnectBackfills({
      subscriptions: ["s-live", "s-anchor", "s-active", "s-idle"],
      live: [
        { session: "s-live", raw: { id: "m2" }, context: { order: 2 } },
        { session: "s-live", raw: { id: "m1" }, context: { order: 1 } },
      ],
      anchors: new Map([
        ["s-live", "m0"],
        ["s-anchor", "a1"],
      ]),
      activeSessionIDs: new Set(["s-active"]),
    }),
    [
      { id: "s-live", mode: "from", start: "m1" },
      { id: "s-anchor", mode: "from", start: "a1" },
      { id: "s-active", mode: "tail" },
    ],
  );

  assertEquals(isRecoverableBackfillError(new V2MissingSession()), true);
  assertEquals(
    isRecoverableBackfillError({ _tag: "InvalidCursorError" }),
    true,
  );
  assertEquals(
    isRecoverableBackfillError(new HarnessError("cursor-stale", "stale")),
    true,
  );
  assertEquals(
    isRecoverableBackfillError(new HarnessError("message", "missing")),
    true,
  );
  assertEquals(
    isRecoverableBackfillError(new HarnessError("session", "missing")),
    true,
  );
  assertEquals(
    isRecoverableBackfillError(new HarnessError("unavailable", "down")),
    true,
  );
  assertEquals(
    isRecoverableBackfillError(
      new OperationFailure("unavailable", "native.down", undefined),
    ),
    true,
  );
  assertEquals(
    isRecoverableBackfillError(
      new OperationFailure("rejected", "session", undefined),
    ),
    true,
  );
  assertEquals(
    isRecoverableBackfillError(
      new OperationFailure("rejected", "bad", { _tag: "InvalidCursorError" }),
    ),
    true,
  );
  assertEquals(
    isRecoverableBackfillError(
      new OperationFailure("rejected", "native.rejected", {
        detail: { kind: "InvalidCursorError" },
      }),
    ),
    true,
  );
  assertEquals(isRecoverableBackfillError(new Error("fatal")), false);

  assertEquals(
    shouldReconcileRootHold({
      isHelperChild: false,
      active: true,
      missedEvents: false,
      hasLive: false,
      snapshotted: false,
    }),
    true,
  );
  assertEquals(
    shouldReconcileRootHold({
      isHelperChild: false,
      active: false,
      missedEvents: true,
      hasLive: false,
      snapshotted: false,
    }),
    true,
  );
  assertEquals(
    shouldReconcileRootHold({
      isHelperChild: true,
      active: true,
      missedEvents: true,
      hasLive: false,
      snapshotted: false,
    }),
    false,
  );
  assertEquals(
    shouldReconcileRootHold({
      isHelperChild: false,
      active: false,
      missedEvents: false,
      hasLive: false,
      snapshotted: false,
    }),
    false,
  );
  assertEquals(
    shouldReconcileRootHold({
      isHelperChild: false,
      active: true,
      missedEvents: true,
      hasLive: true,
      snapshotted: false,
    }),
    false,
  );
  assertEquals(
    shouldReconcileRootHold({
      isHelperChild: false,
      active: true,
      missedEvents: true,
      hasLive: false,
      snapshotted: true,
    }),
    false,
  );
  assertEquals(RECONNECT_TAIL_BACKFILL_LIMIT, 4);
});

test("hosted V2 repairs missed step.started without blackout, preserves streamed text, and seeds live state for step.ended", async function missedStepStartedRepair() {
  const { harness, messages } = cfg();
  const id = "opcv2-ses_missed_start", messageID = "msg_missed";
  const sessionPath = "/api/session/ses_missed_start";
  const raw = {
    id: "ses_missed_start",
    title: "Missed start",
    projectID: "project",
    location: { directory: "/repo" },
    time: { created: 1, updated: 3 },
  };
  const header = {
    id: messageID,
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 2 },
    content: [],
  };
  const reads: string[] = [];
  const connected = Promise.withResolvers<void>();
  const firstUpsert = Promise.withResolvers<ContentOp>();
  const terminalUpsert = Promise.withResolvers<ContentOp>();
  const allOps: ContentOp[] = [];
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  function frame(value: object) {
    stream.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/debug/location") return Response.json([]);
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/shell") return Response.json({ data: [] });
      if (path === sessionPath) return Response.json({ data: raw });
      if (path === `${sessionPath}/inbox`) return Response.json({ data: [] });
      if (path === `${sessionPath}/message`) {
        return Response.json({ data: [header], cursor: {} });
      }
      if (path === `${sessionPath}/message/${messageID}`) {
        reads.push(path);
        return Response.json({ data: header });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              frame({ type: "server.connected", data: {} });
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("missed-start server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-missed-start-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const { core } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  resources().defer("missed-start adapter", () => core.stop());
  await core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content(sessionID, op) {
      if (sessionID !== id) return;
      allOps.push(op);
      if (op.op === "message.upsert" && op.message.id === messageID) {
        firstUpsert.resolve(op);
        if (
          op.message.role === "assistant" &&
          op.message.time.completed !== undefined
        ) {
          terminalUpsert.resolve(op);
        }
      }
    },
  });
  await bounded("connected", connected.promise);
  core.subscriptions(id, 1);

  // Stream text.* WITHOUT an earlier session.step.started.
  frame({
    type: "session.text.started",
    created: 3,
    data: { sessionID: raw.id, assistantMessageID: messageID, ordinal: 0 },
  });
  frame({
    type: "session.text.delta",
    created: 4,
    data: {
      sessionID: raw.id,
      assistantMessageID: messageID,
      ordinal: 0,
      delta: "Hello\nWor",
    },
  });
  const recovered = await bounded("header repaired", firstUpsert.promise);
  assert(recovered.op === "message.upsert");
  assert(JSON.stringify(recovered).includes("Hello"));
  assertEquals(reads.length, 1);

  // Continue streaming after repair seeded #live, then end text + step.
  frame({
    type: "session.text.delta",
    created: 5,
    data: {
      sessionID: raw.id,
      assistantMessageID: messageID,
      ordinal: 0,
      delta: "ld",
    },
  });
  frame({
    type: "session.text.ended",
    created: 6,
    data: {
      sessionID: raw.id,
      assistantMessageID: messageID,
      ordinal: 0,
      text: "Hello\nWorld",
    },
  });
  frame({
    type: "session.step.ended",
    created: 7,
    data: {
      sessionID: raw.id,
      assistantMessageID: messageID,
      finish: "stop",
    },
  });
  const finished = await bounded("step ended upsert", terminalUpsert.promise);
  assert(finished.op === "message.upsert");
  // No second read needed because readRepair seeded #live via #map(), and zero synthetic :finish recovery.
  assertEquals(reads.length, 1);
  assertEquals(
    allOps.some((op) =>
      op.op === "stream.recovery" && op.partID.endsWith(":finish")
    ),
    false,
  );
  assert(
    allOps.some((op) =>
      op.op === "part.upsert" && op.messageID === messageID &&
      JSON.stringify(op.part).includes("World")
    ),
  );
});

test("hosted V2 repairs bare session.step.ended without prior live state", async function bareStepEndedRepair() {
  const { harness, messages } = cfg();
  const id = "opcv2-ses_bare_end", messageID = "msg_bare_end";
  const sessionPath = "/api/session/ses_bare_end";
  const raw = {
    id: "ses_bare_end",
    title: "Bare end",
    projectID: "project",
    location: { directory: "/repo" },
    time: { created: 1, updated: 5 },
  };
  const reply = {
    id: messageID,
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 2, completed: 5 },
    finish: "stop",
    content: [{ type: "text", text: "Bare terminal body" }],
  };
  const connected = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<ContentOp>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  function frame(value: object) {
    stream.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
  }
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/debug/location") return Response.json([]);
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/shell") return Response.json({ data: [] });
      if (path === sessionPath) return Response.json({ data: raw });
      if (path === `${sessionPath}/inbox`) return Response.json({ data: [] });
      if (path === `${sessionPath}/message`) {
        return Response.json({ data: [reply], cursor: {} });
      }
      if (path === `${sessionPath}/message/${messageID}`) {
        return Response.json({ data: reply });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              frame({ type: "server.connected", data: {} });
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("bare-end server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-bare-end-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const { core } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  resources().defer("bare-end adapter", () => core.stop());
  await core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content(sessionID, op) {
      if (
        sessionID === id && op.op === "message.upsert" &&
        op.message.id === messageID
      ) delivered.resolve(op);
    },
  });
  await bounded("connected", connected.promise);
  core.subscriptions(id, 1);
  frame({
    type: "session.step.ended",
    created: 5,
    data: { sessionID: raw.id, assistantMessageID: messageID, finish: "stop" },
  });
  const op = await bounded("bare end repaired", delivered.promise);
  assert(op.op === "message.upsert");
  assert(JSON.stringify(op).includes("Bare terminal body"));
});

test("hosted V2 resync handles InvalidCursorError fallback without duplicate rows, revert cutoff with/without anchored paging, active shells, and recoverable errors", async function hostedResyncHardening() {
  const { harness, messages } = cfg();
  const idAnchor = "opcv2-ses_anchor";
  const idShell = "opcv2-ses_shell";
  const idMissing = "opcv2-ses_missing";
  const idRevert = "opcv2-ses_revert";
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  let anchorForwardFails = false;
  let anchorForwardHit = 0;
  let missingSessionFails = false;
  let shellActive = false;
  let revertAnchored = true;
  let connected = Promise.withResolvers<void>();
  const opsBySession = new Map<string, ContentOp[]>();
  const encoder = new TextEncoder();
  function frame(value: object) {
    stream.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
  }
  const msgA1 = {
    id: "msg_a1",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 1, completed: 2 },
    finish: "stop",
    content: [{ type: "text", text: "first-row" }],
  };
  const msgA2 = {
    id: "msg_a2",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 3, completed: 4 },
    finish: "stop",
    content: [{ type: "text", text: "second-row" }],
  };
  const msgShell = {
    id: "msg_sh1",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 5, completed: 6 },
    finish: "stop",
    content: [{ type: "text", text: "shell-session-row" }],
  };
  const msgRev1 = {
    id: "msg_rev1",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 1, completed: 2 },
    finish: "stop",
    content: [{ type: "text", text: "before-revert" }],
  };
  const msgRev2 = {
    id: "msg_rev2",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 3, completed: 4 },
    finish: "stop",
    content: [{ type: "text", text: "reverted-row" }],
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      const path = url.pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/debug/location") {
        return Response.json([{ directory: "/repo" }]);
      }
      if (path === "/api/project") return Response.json([]);
      if (
        path === "/api/permission/request" || path === "/api/form" ||
        path === "/api/experimental/job"
      ) {
        return Response.json({
          location: { directory: "/repo" },
          data: [],
        });
      }
      if (path === "/api/session/active") {
        return Response.json({
          data: { ses_revert: { running: true } },
        });
      }
      if (path === "/api/shell") {
        return Response.json({
          location: { directory: "/repo" },
          data: shellActive
            ? [{
              id: "sh1",
              command: "sleep 10",
              status: "running",
              metadata: { sessionID: "ses_shell" },
              time: { started: 5 },
            }]
            : [],
        });
      }
      if (path === "/api/session/ses_anchor") {
        return Response.json({
          data: {
            id: "ses_anchor",
            title: "Anchor",
            projectID: "project",
            location: { directory: "/repo" },
            time: { created: 1, updated: 4 },
          },
        });
      }
      if (path === "/api/session/ses_anchor/message/msg_a1") {
        return Response.json({ data: msgA1 });
      }
      if (path === "/api/session/ses_anchor/message/msg_a2") {
        return Response.json({ data: msgA2 });
      }
      if (path === "/api/session/ses_anchor/message") {
        const cursor = url.searchParams.get("cursor");
        const limit = Number(url.searchParams.get("limit") ?? "200");
        if (
          anchorForwardFails &&
          (cursor === nativeForwardCursor("msg_a1") ||
            cursor === nativeForwardCursor("msg_a2"))
        ) {
          anchorForwardHit++;
          return Response.json(
            {
              _tag: "InvalidCursorError",
              name: "InvalidCursorError",
              message: "stale cursor",
            },
            { status: 400 },
          );
        }
        const all = url.searchParams.get("order") === "desc"
          ? [msgA2, msgA1]
          : [msgA1, msgA2];
        const items = all.slice(0, limit);
        const hasMore = items.length < all.length;
        return Response.json({
          data: items,
          cursor: hasMore
            ? {
              next: revertAnchored
                ? nativeCursor(items.at(-1)!.id)
                : "opaque-token",
            }
            : {},
        });
      }
      if (path === "/api/session/ses_shell") {
        return Response.json({
          data: {
            id: "ses_shell",
            title: "Shell",
            projectID: "project",
            location: { directory: "/repo" },
            time: { created: 1, updated: 6 },
          },
        });
      }
      if (path === "/api/session/ses_shell/message") {
        return Response.json({ data: [msgShell], cursor: {} });
      }
      if (path === "/api/session/ses_missing") {
        if (missingSessionFails) {
          return Response.json(
            {
              _tag: "SessionNotFoundError",
              name: "SessionNotFoundError",
              message: "gone",
            },
            { status: 404 },
          );
        }
        return Response.json({
          data: {
            id: "ses_missing",
            title: "Missing",
            projectID: "project",
            location: { directory: "/repo" },
            time: { created: 1, updated: 2 },
          },
        });
      }
      if (path === "/api/session/ses_missing/message") {
        return Response.json({ data: [], cursor: {} });
      }
      if (path === "/api/session/ses_revert") {
        return Response.json({
          data: {
            id: "ses_revert",
            title: "Revert",
            projectID: "project",
            location: { directory: "/repo" },
            revert: { messageID: "msg_rev2" },
            time: { created: 1, updated: 4 },
          },
        });
      }
      if (path === "/api/session/ses_revert/message") {
        const cursor = url.searchParams.get("cursor");
        const limit = Number(url.searchParams.get("limit") ?? "200");
        if (!revertAnchored && cursor) {
          return Response.json(
            {
              _tag: "InvalidCursorError",
              name: "InvalidCursorError",
              message: "unsupported",
            },
            { status: 400 },
          );
        }
        if (cursor === nativeCursor("msg_rev2")) {
          return Response.json({ data: [msgRev1], cursor: {} });
        }
        const all = url.searchParams.get("order") === "desc"
          ? [msgRev2, msgRev1]
          : [msgRev1, msgRev2];
        const items = all.slice(0, limit);
        const hasMore = items.length < all.length;
        return Response.json({
          data: items,
          cursor: hasMore
            ? {
              next: revertAnchored
                ? nativeCursor(items.at(-1)!.id)
                : "opaque-token",
            }
            : {},
        });
      }
      if (path.endsWith("/inbox")) return Response.json({ data: [] });
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              frame({ type: "server.connected", data: {} });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("resync server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-resync-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const { core } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  resources().defer("resync adapter", () => core.stop());
  await core.start({
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content(sessionID, op) {
      const list = opsBySession.get(sessionID) ?? [];
      list.push(op);
      opsBySession.set(sessionID, list);
    },
  });
  await bounded("initial connected", connected.promise);
  core.subscriptions(idAnchor, 1);
  core.subscriptions(idShell, 1);
  core.subscriptions(idMissing, 1);
  core.subscriptions(idRevert, 1);
  // Seed #lastAnchor for idAnchor via initial page read, and seed live/anchor for idMissing.
  await core.listMessages(idAnchor, {});
  frame({
    type: "session.step.started",
    created: 2,
    data: {
      sessionID: "ses_missing",
      assistantMessageID: "msg_m1",
      agent: "build",
      model: { id: "fake", providerID: "test" },
    },
  });
  await Promise.resolve();

  // Trigger reconnect #1 with InvalidCursorError on forward paging of idAnchor,
  // active shell on idShell, and V2MissingSession on idMissing.
  opsBySession.clear();
  anchorForwardFails = true;
  missingSessionFails = true;
  shellActive = true;
  connected = Promise.withResolvers<void>();
  stream.close();
  await bounded("reconnect 1 connected", connected.promise);

  // 1. idAnchor hit InvalidCursorError on forward paging and fell back to tail with backfill.length = 0 -> msg_a1 and msg_a2 emitted ONCE each (no duplicates).
  assertEquals(anchorForwardHit, 1);
  const anchorUpserts = (opsBySession.get(idAnchor) ?? []).filter((op) =>
    op.op === "message.upsert"
  );
  assertEquals(
    anchorUpserts.map((op) => op.op === "message.upsert" ? op.message.id : ""),
    ["msg_a1", "msg_a2"],
  );
  // 2. idShell was included via active shells -> msg_sh1 backfilled on reconnect!
  const shellUpserts = (opsBySession.get(idShell) ?? []).filter((op) =>
    op.op === "message.upsert"
  );
  assertEquals(
    shellUpserts.map((op) => op.op === "message.upsert" ? op.message.id : ""),
    ["msg_sh1"],
  );
  // 3. idMissing caught V2MissingSession without aborting SSE and emitted stream.reconcile atomically.
  assert(
    (opsBySession.get(idMissing) ?? []).some((op) =>
      op.op === "stream.reconcile"
    ),
    "expected stream.reconcile forwarded on recoverable missing-session backfill error",
  );

  // 4. idRevert respected revert cutoff WITH anchored paging on reconnect #1.
  const revertAnchoredUpserts = (opsBySession.get(idRevert) ?? []).filter((
    op,
  ) => op.op === "message.upsert");
  assertEquals(
    revertAnchoredUpserts.map((op) =>
      op.op === "message.upsert" ? op.message.id : ""
    ),
    ["msg_rev1"],
  );

  // Trigger reconnect #2 testing revert cutoff when supportsAnchoredPaging is false (opaque server cursor).
  // Re-subscribe idRevert so #lastAnchor is cleared and mode === "tail" exercises #readTailPage without anchored paging.
  core.subscriptions(idRevert, 0);
  core.subscriptions(idRevert, 1);
  opsBySession.clear();
  revertAnchored = false;
  connected = Promise.withResolvers<void>();
  stream.close();
  await bounded("reconnect 2 connected", connected.promise);
  const revertUpserts = (opsBySession.get(idRevert) ?? []).filter((op) =>
    op.op === "message.upsert"
  );
  assertEquals(
    revertUpserts.map((op) => op.op === "message.upsert" ? op.message.id : ""),
    ["msg_rev1"],
  );
});

test("reconcileActiveHold reconciles active/missed roots additively without deleting concurrent M_new, keeps idle cold zero-read, and aborts on invalidate/revert", async function reconcileActiveHoldSemantics() {
  const { harness, messages } = cfg();
  const idActive = "opcv2-ses_active";
  const idIdle = "opcv2-ses_idle";
  const idRevert = "opcv2-ses_revh";
  const bodyReads: string[] = [];
  let holdPhase = false;
  const activeEntered = Promise.withResolvers<void>();
  const activeGate = Promise.withResolvers<void>();
  const revertGate = Promise.withResolvers<void>();
  const revertEntered = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<void>();
  const opsBySession = new Map<string, ContentOp[]>();
  const activeUpserted = Promise.withResolvers<void>();
  const newUpserted = Promise.withResolvers<void>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  function frame(value: object) {
    stream.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`));
  }
  const msgOld = {
    id: "msg_old",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 1, completed: 2 },
    finish: "stop",
    content: [{ type: "text", text: "from-tail" }],
  };
  const msgPreRevert = {
    id: "msg_pre_rev",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 1, completed: 2 },
    finish: "stop",
    content: [{ type: "text", text: "must-not-resurrect" }],
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/debug/location") return Response.json([]);
      if (path === "/api/session/active") {
        return Response.json({
          data: {
            ses_active: { running: true },
            ses_revh: { running: true },
          },
        });
      }
      if (path === "/api/shell") return Response.json({ data: [] });
      if (path === "/api/session/ses_active") {
        return Response.json({
          data: {
            id: "ses_active",
            title: "Active",
            projectID: "project",
            location: { directory: "/repo" },
            time: { created: 1, updated: 2 },
          },
        });
      }
      if (path === "/api/session/ses_active/message") {
        if (holdPhase) {
          bodyReads.push("ses_active");
          activeEntered.resolve();
          await activeGate.promise;
        }
        return Response.json({ data: [msgOld], cursor: {} });
      }
      if (path === "/api/session/ses_idle") {
        return Response.json({
          data: {
            id: "ses_idle",
            title: "Idle",
            projectID: "project",
            location: { directory: "/repo" },
            time: { created: 1, updated: 2 },
          },
        });
      }
      if (path === "/api/session/ses_idle/message") {
        if (holdPhase) bodyReads.push("ses_idle");
        return Response.json({ data: [], cursor: {} });
      }
      if (path === "/api/session/ses_revh") {
        return Response.json({
          data: {
            id: "ses_revh",
            title: "RevH",
            projectID: "project",
            location: { directory: "/repo" },
            time: { created: 1, updated: 2 },
          },
        });
      }
      if (path === "/api/session/ses_revh/message") {
        if (holdPhase) {
          bodyReads.push("ses_revh");
          revertEntered.resolve();
          await revertGate.promise;
        }
        return Response.json({ data: [msgPreRevert], cursor: {} });
      }
      if (path.endsWith("/inbox")) return Response.json({ data: [] });
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              stream = controller;
              frame({ type: "server.connected", data: {} });
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("hold-reconcile server", () => server.shutdown());
  resources().defer("release active gate", () => activeGate.resolve());
  resources().defer("release revert gate", () => revertGate.resolve());
  const serviceFile = `${await tempDir("v2-hold-reconcile-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const { core, native } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  resources().defer("hold-reconcile adapter", () => core.stop());
  await core.start({
    retainedSessions: [],
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content(sessionID, op) {
      const list = opsBySession.get(sessionID) ?? [];
      list.push(op);
      opsBySession.set(sessionID, list);
      if (
        sessionID === idActive && op.op === "message.upsert" &&
        op.message.id === "msg_old"
      ) activeUpserted.resolve();
      if (
        sessionID === idActive && op.op === "message.upsert" &&
        op.message.id === "msg_new"
      ) newUpserted.resolve();
    },
  });
  await bounded("connected", connected.promise);
  holdPhase = true;

  // 1. Idle cold root session -> zero body reads on hold.
  core.subscriptions(idIdle, 1);
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assertEquals(bodyReads.includes("ses_idle"), false);

  // 2. Active root session -> reconcileActiveHold runs; while in flight, concurrent live M_new arrives!
  core.subscriptions(idActive, 1);
  await bounded("active tail read entered", activeEntered.promise);
  frame({
    type: "session.step.started",
    created: 10,
    data: {
      sessionID: "ses_active",
      assistantMessageID: "msg_new",
      agent: "build",
      model: { id: "fake", providerID: "test" },
    },
  });
  await bounded("concurrent M_new delivered", newUpserted.promise);
  activeGate.resolve();
  await bounded("active tail delivered", activeUpserted.promise);
  const activeOps = opsBySession.get(idActive) ?? [];
  // Must have emitted msg_new AND additive msg_old, with ZERO message.remove deleting msg_new!
  assert(
    activeOps.some((op) =>
      op.op === "message.upsert" && op.message.id === "msg_new"
    ),
  );
  assert(
    activeOps.some((op) =>
      op.op === "message.upsert" && op.message.id === "msg_old"
    ),
  );
  assertEquals(
    activeOps.some((op) =>
      op.op === "message.remove" && op.messageID === "msg_new"
    ),
    false,
  );

  // 3. Staged revert / invalidate(id) aborts in-flight reconcileActiveHold and prevents pre-revert row publishing.
  core.subscriptions(idRevert, 1);
  await bounded("revert tail read entered", revertEntered.promise);
  native.transcript.invalidate(idRevert);
  revertGate.resolve();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  assertEquals(
    (opsBySession.get(idRevert) ?? []).some((op) =>
      op.op === "message.upsert" && op.message.id === "msg_pre_rev"
    ),
    false,
  );
});

async function coldHoldFixture(rows: NativeMessage[]) {
  const { harness, messages } = cfg();
  const id = "opcv2-ses_cold_hold";
  const requests: string[] = [];
  const ops: ContentOp[] = [];
  const waiters = new Set<{
    matches(op: ContentOp): boolean;
    resolve(op: ContentOp): void;
  }>();
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    function respond(request) {
      const path = new URL(request.url).pathname;
      requests.push(path);
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/debug/location") return Response.json([]);
      if (path === "/api/session/active") {
        return Response.json({ data: { ses_cold_hold: { running: true } } });
      }
      if (path === "/api/shell") return Response.json({ data: [] });
      if (path === "/api/session/ses_cold_hold") {
        return Response.json({
          data: {
            id: "ses_cold_hold",
            title: "Cold hold",
            projectID: "project",
            location: { directory: "/repo" },
            time: { created: 1, updated: 2 },
          },
        });
      }
      if (path === "/api/session/ses_cold_hold/message") {
        return Response.json({ data: [...rows].reverse(), cursor: {} });
      }
      if (path === "/api/shell/sh_cold/output") {
        return Response.json({
          data: {
            output: "watched shell output",
            cursor: 20,
            size: 20,
            truncated: false,
          },
        });
      }
      if (path === "/api/event") {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(
                'data: {"type":"server.connected","data":{}}\n\n',
              ));
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(null, { status: 404 });
    },
  );
  resources().defer("cold hold server", () => server.shutdown());
  const serviceFile = `${await tempDir("v2-cold-hold-")}/service.json`;
  await Deno.writeTextFile(
    serviceFile,
    JSON.stringify({
      url: `http://127.0.0.1:${server.addr.port}`,
      version: "2.2.6",
      pid: 42,
    }),
  );
  const { core, native } = hostedFixture(
    registration,
    { serviceFile, harness, messages },
    {},
    testPublication(messages),
  );
  resources().defer("cold hold adapter", () => core.stop());
  const connected = Promise.withResolvers<void>();
  await core.start({
    retainedSessions: [],
    connection(state) {
      if (state === "connected") connected.resolve();
    },
    indexUpsert() {},
    indexRemove() {},
    indexReset() {},
    bootstrapComplete() {},
    invalidate() {},
    content(session, op) {
      if (session !== id) return;
      ops.push(op);
      for (const waiter of waiters) {
        if (!waiter.matches(op)) continue;
        waiters.delete(waiter);
        waiter.resolve(op);
      }
    },
  });
  await bounded("cold hold connected", connected.promise);
  native.transcript.options.facts = () =>
    Promise.resolve({
      source: "sql:fixture",
      metadata: { boundaries: [] },
      contexts: Object.fromEntries(
        rows.map((row, index) => [row.id, { order: index + 1 }]),
      ),
    });
  function waitFor(matches: (op: ContentOp) => boolean) {
    const existing = ops.find(matches);
    if (existing) return Promise.resolve(existing);
    const gate = Promise.withResolvers<ContentOp>();
    waiters.add({ matches, resolve: gate.resolve });
    return gate.promise;
  }
  return { core, native, id, requests, ops, waitFor };
}

test("reconcileActiveHold starts shell output watching for an active cold root without reading idle cold roots", async function coldHoldShellWatch() {
  const fixture = await coldHoldFixture([{
    id: "msg_shell_cold",
    type: "shell",
    shellID: "sh_cold",
    command: "echo watched",
    status: "running",
    time: { created: 1 },
  }]);
  fixture.requests.length = 0;
  fixture.core.subscriptions("opcv2-ses_idle_cold", 1);
  fixture.native.transcript.reconcileActiveHold("opcv2-ses_idle_cold", false);
  fixture.core.subscriptions(fixture.id, 1);
  await bounded(
    "cold shell output published",
    fixture.waitFor((op) =>
      op.op === "message.upsert" &&
      JSON.stringify(op.message).includes("watched shell output")
    ),
  );
  assertEquals(
    fixture.requests.filter((path) =>
      path.startsWith("/api/session/ses_idle_cold")
    ),
    [],
  );
  assertEquals(
    fixture.requests.filter((path) => path === "/api/session/ses_cold_hold"),
    ["/api/session/ses_cold_hold"],
  );
  assert(fixture.requests.includes("/api/shell/sh_cold/output"));
});

test("reconcileActiveHold does not publish a stale row after live tool success during helper lookup", async function coldHoldLiveMappingFence() {
  const fixture = await coldHoldFixture([{
    id: "msg_task_cold",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 1 },
    content: [{
      type: "tool",
      id: "tool_cold",
      name: "task",
      executed: false,
      time: { created: 1 },
      state: { status: "running", input: { prompt: "inspect" }, metadata: {} },
    }],
  }, {
    id: "msg_later_cold",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 2 },
    content: [],
  }, {
    id: "msg_tail_end",
    type: "assistant",
    agent: "build",
    model: { id: "fake", providerID: "test" },
    time: { created: 3, completed: 4 },
    finish: "stop",
    content: [{ type: "text", text: "tail complete" }],
  }]);
  const entered = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<string | undefined>();
  let lookups = 0;
  resources().defer(
    "release cold helper lookup",
    () => lookup.resolve(undefined),
  );
  fixture.native.transcript.helperEdges.child = function child() {
    if (++lookups > 1) return Promise.resolve(undefined);
    entered.resolve();
    return lookup.promise;
  };
  fixture.core.subscriptions(fixture.id, 1);
  await bounded("tail mapping helper lookup entered", entered.promise);
  const data = {
    sessionID: "ses_cold_hold",
    assistantMessageID: "msg_task_cold",
  };
  await fixture.native.transcript.event({
    type: "session.step.started",
    created: 1,
    data: {
      ...data,
      agent: "build",
      model: { id: "fake", providerID: "test" },
    },
  });
  await fixture.native.transcript.event({
    type: "session.tool.input.started",
    data: { ...data, id: "tool_cold", name: "task" },
  });
  await fixture.native.transcript.event({
    type: "session.tool.called",
    data: { ...data, id: "tool_cold", input: { prompt: "inspect" } },
  });
  await fixture.native.transcript.event({
    type: "session.tool.success",
    data: {
      ...data,
      id: "tool_cold",
      content: [{ type: "text", text: "live result" }],
    },
  });
  const success = await bounded(
    "live tool success published",
    fixture.waitFor((op) =>
      op.op === "part.upsert" && op.part.kind === "tool" &&
      op.part.call.status === "completed"
    ),
  );
  // A later row is completed while the first row is still mapping. Its stale
  // tail header must be fenced before mapping, not only after the await.
  await fixture.native.transcript.event({
    type: "session.step.started",
    created: 2,
    data: {
      ...data,
      assistantMessageID: "msg_later_cold",
      agent: "build",
      model: { id: "fake", providerID: "test" },
    },
  });
  await fixture.native.transcript.event({
    type: "session.step.ended",
    created: 3,
    data: {
      ...data,
      assistantMessageID: "msg_later_cold",
      finish: "stop",
    },
  });
  const afterSuccess = fixture.ops.indexOf(success) + 1;
  const afterLater = fixture.ops.length;
  lookup.resolve(undefined);
  await bounded(
    "remaining tail row published",
    fixture.waitFor((op) =>
      op.op === "message.upsert" && op.message.id === "msg_tail_end"
    ),
  );
  assertEquals(
    fixture.ops.slice(afterSuccess).filter((op) =>
      op.op === "message.upsert" && op.message.id === "msg_task_cold"
    ),
    [],
  );
  assertEquals(
    fixture.ops.slice(afterSuccess).some((op) =>
      op.op === "part.upsert" && op.part.kind === "tool" &&
      op.part.call.status === "running"
    ),
    false,
  );
  assertEquals(
    fixture.ops.slice(afterLater).some((op) =>
      op.op === "message.upsert" && op.message.id === "msg_later_cold"
    ),
    false,
  );
});
