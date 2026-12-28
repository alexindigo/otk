// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  type AssistantMessage,
  type ContentHeadFrame,
  type ContentOp,
  PROTOCOL_VERSION,
  type ServerFrame,
  type UserMessage,
} from "@otk/protocol";
import { OtkDb, Prefs, prefsMigrations, requestsMigrations } from "@otk/store";
import {
  BackgroundContentPolicy,
  classifyResumeDelivery,
  Connections,
  contentEventMessageID,
  IndexStore,
  isPromptAdmissionMethod,
  lastDeltaMessageID,
  prefsOptions,
  RpcRegistry,
} from "../../../core/mod.ts";
import { ConnectionOutbox } from "../../../core/ws/outbox.ts";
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
  options: { sessionID?: string; terminal?: boolean; completed?: number } = {},
): AssistantMessage {
  return {
    id,
    sessionID: options.sessionID ?? "tstv1-a",
    role: "assistant",
    ...(options.terminal ? { terminal: true } : {}),
    time: {
      created: 20,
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
    parts: [],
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

Deno.test("BackgroundContentPolicy: first-response delivers prompt echo + first assistant message in full, then disarms to head", () => {
  const policy = new BackgroundContentPolicy();
  policy.noteSelection("s1");
  policy.notePromptSent("s1");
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

  // First assistant response starts and streams in full.
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: assistantMessage("a1", { sessionID: "s1" }),
    }),
    "full",
  );
  assertEquals(policy.classify("s1", "s2", textPartUpsert("a1", "he")), "full");
  assertEquals(policy.classify("s1", "s2", partBlocks("a1", "hello")), "full");
  assertEquals(policy.isArmed("s1"), true);

  // Completion of the first assistant response is delivered in full and disarms.
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: assistantMessage("a1", { sessionID: "s1", completed: 50 }),
    }),
    "full",
  );
  assertEquals(policy.isArmed("s1"), false);

  // Subsequent tool-loop assistant messages downgrade to metadata head.
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: assistantMessage("a2", { sessionID: "s1" }),
    }),
    "head",
  );
  assertEquals(policy.classify("s1", "s2", partBlocks("a2", "more")), "head");
});

Deno.test("BackgroundContentPolicy: multi-message turn stops at second assistant message (full response, not turn)", () => {
  const policy = new BackgroundContentPolicy();
  policy.notePromptSent("s1");
  policy.noteSelection("s2");

  // First assistant message begins (non-terminal).
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: assistantMessage("a1", { sessionID: "s1" }),
    }),
    "full",
  );
  assertEquals(policy.isArmed("s1"), true);

  // Second assistant message starts -> immediate disarm and downgrade to head.
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: assistantMessage("a2", { sessionID: "s1" }),
    }),
    "head",
  );
  assertEquals(policy.isArmed("s1"), false);

  // Even a late part for a1 is now head because the window disarmed.
  assertEquals(policy.classify("s1", "s2", textPartUpsert("a1")), "head");
});

Deno.test("BackgroundContentPolicy: switching away mid-stream continues delivering first response until terminal", () => {
  const policy = new BackgroundContentPolicy();
  policy.noteSelection("s1");
  policy.notePromptSent("s1");

  // Assistant message a1 starts while s1 is still selected.
  assertEquals(
    policy.classify("s1", "s1", {
      op: "message.upsert",
      message: assistantMessage("a1", { sessionID: "s1" }),
    }),
    "full",
  );
  assertEquals(policy.isArmed("s1"), true);

  // User switches away to s2 mid-stream.
  policy.noteSelection("s2");

  // Remaining deltas and terminal upsert of a1 are delivered full.
  assertEquals(policy.classify("s1", "s2", partBlocks("a1", "rest")), "full");
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: assistantMessage("a1", { sessionID: "s1", terminal: true }),
    }),
    "full",
  );
  assertEquals(policy.isArmed("s1"), false);

  // Message a2 downgrades to head.
  assertEquals(
    policy.classify("s1", "s2", {
      op: "message.upsert",
      message: assistantMessage("a2", { sessionID: "s1" }),
    }),
    "head",
  );
});

Deno.test("BackgroundContentPolicy: session.error disarms after full delivery; reselection and unsubscribe disarm", () => {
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

  // Reselection of s1 disarms it (it is live now).
  policy.notePromptSent("s1");
  policy.noteSelection("s1");
  assertEquals(policy.isArmed("s1"), false);

  // Unsubscribe disarms.
  policy.notePromptSent("s1");
  policy.noteUnsubscribe("s1");
  assertEquals(policy.isArmed("s1"), false);

  // Helper predicates.
  assertEquals(isPromptAdmissionMethod("session.prompt"), true);
  assertEquals(isPromptAdmissionMethod("session.outbox.enqueue"), true);
  assertEquals(isPromptAdmissionMethod("session.outbox.retry"), true);
  assertEquals(isPromptAdmissionMethod("session.messages"), false);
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
    //    First assistant response on tstv1-a streams in full until terminal, then downgrades to content.head.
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
      params: { sessionID: "tstv1-a", parts: [], mode: "normal" },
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
      {
        op: "message.upsert",
        message: assistantMessage("a1", { sessionID: "tstv1-a" }),
      },
      { epoch: "ea", seq: 2 },
    );
    connections.content(
      "tstv1-a",
      partBlocks("a1", "first reply text"),
      { epoch: "ea", seq: 3 },
    );
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: assistantMessage("a1", {
          sessionID: "tstv1-a",
          completed: 99,
        }),
      },
      { epoch: "ea", seq: 4 },
    );
    // Second assistant message after first completed -> metadata head only!
    connections.content(
      "tstv1-a",
      {
        op: "message.upsert",
        message: assistantMessage("a2", { sessionID: "tstv1-a" }),
      },
      { epoch: "ea", seq: 5 },
    );
    connections.content(
      "tstv1-a",
      partBlocks("a2", "second turn step"),
      { epoch: "ea", seq: 6 },
    );
    await Promise.resolve();

    const contentFrames = modern.frames.filter((f) => f.t === "content");
    const headFrames = modern.frames.filter(
      (f): f is ContentHeadFrame => f.t === "content.head",
    );
    assertEquals(contentFrames.length, 4);
    assertEquals(
      contentFrames.map((f) => f.t === "content" ? f.clock?.seq : -1),
      [1, 2, 3, 4],
    );
    assertEquals(headFrames.length, 1);
    assertEquals(headFrames[0].sessionID, "tstv1-a");
    assertEquals(headFrames[0].clock, { epoch: "ea", seq: 6 });
    assertEquals(headFrames[0].messageID, "a2");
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
