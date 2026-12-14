// SPDX-License-Identifier: LGPL-3.0-only
import { hostedRegistration } from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { opencodeV1SessionID as ids } from "../ids.ts";
import { test } from "../../../tests/support/resources.ts";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { requireCapability, SessionIndex } from "@otk/harness";
import type { ContentOp } from "@otk/protocol";
import { emptyContent, reduce } from "@otk/client";
import { IndexStore } from "../../../core/index/store.ts";
import { cfg, fixture } from "../../../tests/support/config.ts";
import { OpencodeV1Adapter as Opencode1Adapter } from "../adapter.ts";
import { registration } from "../registration.ts";
import { Attention } from "../attention.ts";
import { consumeEvents } from "../events.ts";
import { AgentColors } from "../agents.ts";
import { Client, NativeRequestFailure } from "../client.ts";
import { mapIndex } from "../map.ts";
import { diagnosticsLog } from "../../../core/diagnostics-log.ts";
import type { Info, Session } from "../types.ts";
import { sourceRef } from "../records.ts";
import type { SessionID } from "@otk/contract";

const wait = async (predicate: () => boolean) => {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert(Date.now() < deadline, "F7 observation stalled");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const session = (
  id: string,
  parentID?: string,
  directory = "/project",
): Session => ({
  id,
  parentID,
  directory,
  projectID: "project",
  title: id,
  time: { created: 1, updated: 1 },
});
const info = (id = "msg_live", sessionID = "root"): Info => ({
  id,
  sessionID,
  role: "assistant",
  agent: "build",
  time: { created: 2 },
  providerID: "fake",
  modelID: "scripted",
});

async function recording(
  extra: (url: URL, options?: RequestInit) => Promise<Response> | undefined =
    () => undefined,
  seeds = [session("root"), session("other")],
  delayed = false,
  recoverypending?: number,
  diagnostic = diagnosticsLog("info"),
  replaybytes?: number,
  retainedSessions: readonly string[] = [],
  retainedTerminalSessions: readonly string[] = [],
  initialHold = true,
) {
  const settings = cfg();
  if (recoverypending !== undefined) {
    settings.messages.recoverypending = recoverypending;
  }
  settings.harness.db = join(await fixture(), "missing.db");
  if (replaybytes !== undefined) settings.messages.replaybytes = replaybytes;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let release!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  const connections: string[] = [],
    ops: { id: string; op: ContentOp }[] = [],
    resyncs: string[] = [];
  const index = new IndexStore(), buffers = testPublication(settings.messages);
  let resets = 0, streams = 0;
  const fetcher: typeof fetch = (input, options) => {
    const url = new URL(String(input));
    const response = extra(url, options);
    if (response) return response;
    if (url.pathname === "/global/health") {
      return Promise.resolve(Response.json({ version: "1.18.34" }));
    }
    if (url.pathname === "/experimental/session") {
      return (delayed ? held : Promise.resolve()).then(() =>
        Response.json(seeds)
      );
    }
    if (url.pathname === "/agent") {
      return Promise.resolve(
        Response.json([{ name: "build", color: "#abcdef" }]),
      );
    }
    if (url.pathname === "/session/status") {
      return Promise.resolve(Response.json({}));
    }
    if (url.pathname === "/permission" || url.pathname === "/question") {
      return Promise.resolve(Response.json([]));
    }
    if (resyncs.length < streams && url.pathname.endsWith("/message")) {
      return Promise.resolve(Response.json([]));
    }
    assertEquals(url.pathname, "/global/event");
    streams++;
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(value) {
            controller = value;
            const close = () => {
              try {
                value.close();
              } catch { /* already ended */ }
            };
            options?.signal?.addEventListener("abort", close, { once: true });
          },
        }),
      ),
    );
  };
  let native!: Opencode1Adapter;
  const hosted = hostedRegistration(
    {
      ...registration(settings, fetcher, undefined, diagnostic),
      create(context) {
        native = new Opencode1Adapter(
          { ...settings, context, report: context.report },
          fetcher,
          undefined,
          diagnostic,
        );
        return native;
      },
    },
    settings.messages,
    buffers,
  );
  const adapter = Object.assign(hosted, {
    live: hosted.contract.capabilities!["sessions.live"]!,
    source: hosted.contract.capabilities!.source!,
  });
  if (initialHold) adapter.core.subscriptions("opcv1-root", 1);
  else buffers.subscriptions("opcv1-root", 1);
  await adapter.core.start({
    index,
    retainedSessions,
    retainedTerminalSessions,
    connection: (state) => connections.push(state),
    indexReset: (entries) => {
      index.reset(entries);
      resets++;
    },
    indexUpsert: (entry) => index.upsert(entry),
    indexRemove: (id) => index.remove(id),
    content: (id, op) => ops.push({ id, op }),
    invalidate() {},
    bootstrapComplete: () => {
      resyncs.push("all");
    },
  });
  await wait(() => !!controller);
  const raw = (text: string) =>
    controller.enqueue(new TextEncoder().encode(`data: ${text}\n\n`));
  const send = (type: string, properties: Record<string, unknown> = {}) =>
    raw(
      JSON.stringify({ directory: "/project", payload: { type, properties } }),
    );
  send("server.connected");
  if (!delayed) await wait(() => resyncs.length === 1);
  let barrier = 0;
  const drain = async () => {
    const attempt = ++barrier;
    send("session.status", {
      sessionID: "other",
      status: { type: "retry", attempt, message: "barrier", next: 0 },
    });
    await wait(() => index.get("opcv1-other")?.retry?.attempt === attempt);
  };
  return {
    adapter,
    native,
    buffers,
    index,
    ops,
    connections,
    resyncs,
    send,
    raw,
    drain,
    release,
    resets: () => resets,
    streams: () => streams,
    disconnect: () => controller.close(),
  };
}

test("SSE contains bad JSON, bad envelopes and rejected consumers without losing subsequent frames", async () => {
  const failures: unknown[] = [], received: string[] = [];
  await consumeEvents(
    new Response(
      [
        "{bad",
        "null",
        '{"payload":{"type":"poison"}}',
        '{"payload":{"type":"healthy"}}',
      ].map((raw) => `data: ${raw}\n\n`).join(""),
    ),
    () => {},
    (event) => {
      if (event.payload.type === "poison") throw new Error("mapping rejected");
      received.push(event.payload.type);
    },
    undefined,
    (error) => failures.push(error),
  );
  assertEquals(failures.length, 3);
  assertEquals(received, ["healthy"]);
});

test("adapter reports ignored event types once and retains per-type counts", async () => {
  const lines: string[] = [];
  const record = await recording(
    undefined,
    undefined,
    false,
    undefined,
    diagnosticsLog("debug", (_level, line) => lines.push(line)),
  );
  try {
    for (let i = 0; i < 5; i++) record.send("native.unknown");
    for (let i = 0; i < 3; i++) record.send("native.other");
    await record.drain();
    assertEquals(
      lines.filter((line) => line.startsWith("harness event ignored:")),
      [
        "harness event ignored: native.unknown",
        "harness event ignored: native.other",
      ],
    );
    assertEquals([...record.native.ignoredEvents], [["native.unknown", 5], [
      "native.other",
      3,
    ]]);
  } finally {
    await record.adapter.core.stop();
  }
});

test("adapter contains buffered and live poisoned events and failed follow-up reads to their session", async () => {
  let reads = 0;
  const record = await recording(
    (url) => {
      if (url.pathname.includes("/message/")) {
        reads++;
        return Promise.resolve(
          new Response("follow-up failed", { status: 500 }),
        );
      }
    },
    undefined,
    true,
  );
  const warnings: unknown[][] = [], original = console.warn;
  console.warn = (...args) => warnings.push(args);
  try {
    record.send("question.asked", {
      id: "bad",
      sessionID: "root",
      questions: null,
    });
    record.send("session.status", {
      sessionID: "other",
      status: { type: "busy" },
    });
    record.release();
    await wait(() => record.index.get("opcv1-other")?.status === "busy");
    record.raw("{bad");
    record.raw("null");
    record.send("message.updated", {
      info: { ...info(), time: { created: 2, completed: 3 } },
    });
    record.send("session.updated", { info: { id: "root" } });
    record.send("session.status", {
      sessionID: "root",
      status: { type: "invalid" },
    });
    record.adapter.core.subscriptions("opcv1-other", 1);
    record.send("message.part.updated", {
      part: {
        id: "healthy-part",
        messageID: "healthy-message",
        sessionID: "other",
        type: "text",
        text: "Healthy content still arrives",
        time: { start: 2, end: 3 },
      },
    });
    await record.drain();
    // Ordered authority no longer waits for an optional completion-time read.
    await wait(() => reads === 1 && warnings.length >= 5);
    assertEquals(reads, 1);
    assertEquals(record.streams(), 1);
    assertEquals(record.connections, ["connecting", "connected"]);
    assertEquals(record.resets(), 1);
    assertEquals(
      record.index.get("opcv1-root")!.attention.questions,
      0,
      "Failed mapping registered a phantom request",
    );
    assertEquals(
      record.index.get("opcv1-root")!.status,
      "idle",
      "Poisoned status mutated the shared owner",
    );
    assertEquals(
      record.index.get("opcv1-root")!.attention.error,
      undefined,
      "Internal failures impersonated native errors",
    );
    assert(warnings.length >= 5);
    assert(
      record.ops.some(({ id, op }) =>
        id === "opcv1-other" && op.op === "part.upsert" &&
        JSON.stringify(op).includes("Healthy content still arrives")
      ),
    );
  } finally {
    console.warn = original;
    record.release();
    await record.adapter.core.stop();
  }
});

test("native directory changes reach both connector routing and the core index", async () => {
  const directories: string[] = [];
  const record = await recording((url) => {
    if (url.pathname === "/agent") {
      directories.push(url.searchParams.get("directory")!);
      return Promise.resolve(Response.json([]));
    }
  });
  try {
    record.send("session.updated", {
      info: {
        ...session("root", undefined, "/changed"),
        title: "Core owner edit",
      },
    });
    record.send("session.status", {
      sessionID: "root",
      status: { type: "retry", attempt: 8, message: "keep metadata", next: 0 },
    });
    await record.drain();
    await requireCapability(record.adapter.capabilities, "agents").listAgents(
      "opcv1-root",
    );
    assertEquals(directories, ["/changed"]);
    assertEquals(record.index.get("opcv1-root")!.title, "Core owner edit");
    assertEquals(record.index.get("opcv1-root")!.retry?.attempt, 8);
  } finally {
    await record.adapter.core.stop();
  }
});

test("colour cache shares in-flight directory lookups, retries failures and invalidates on disposal", async () => {
  let calls = 0, release!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  const colors = new AgentColors(
    new Client(cfg().harness, () => {
      const call = ++calls;
      return held.then(() =>
        call === 1
          ? new Response("failed", { status: 500 })
          : Response.json([{ name: "build", color: "#123456" }])
      );
    }),
  );
  const first = colors.get("/project"), second = colors.get("/project");
  assert(first === second);
  release();
  const failed = await Promise.allSettled([first, second]);
  assert(failed.every((result) => result.status === "rejected"));
  assertEquals((await colors.get("/project")).get("build"), "#123456");
  assertEquals(calls, 2);
  await colors.get("/project");
  assertEquals(calls, 2);
  colors.clear();
  await colors.get("/project");
  assertEquals(calls, 3);
});

test("optional agent failure cannot reject an otherwise valid transcript page", async () => {
  const raw = session("root");
  const record = await recording((url) => {
    if (url.pathname === "/agent") {
      return Promise.resolve(new Response("optional failure", { status: 500 }));
    }
    if (url.pathname === "/session/root") {
      return Promise.resolve(Response.json(raw));
    }
    if (url.pathname === "/session/root/message") {
      return Promise.resolve(Response.json([{ info: info(), parts: [] }]));
    }
  });
  try {
    const { items: messages } = await record.adapter.core.listMessages(
      "opcv1-root",
      {},
    );
    assertEquals(messages.map((message) => message.id), ["msg_live"]);
    assert(messages[0].role !== "context");
    assertEquals(messages[0].agentColor, undefined);
  } finally {
    await record.adapter.core.stop();
  }
});

test("optional color retries retain independent subscribers and cleared generations cannot publish", async () => {
  const held = [
    Promise.withResolvers<Response>(),
    Promise.withResolvers<Response>(),
    Promise.withResolvers<Response>(),
  ];
  let reads = 0;
  const deliveries: string[][] = [];
  const colors = new AgentColors(
    new Client(cfg().harness, () => held[reads++].promise),
    (_colors, sessions) => deliveries.push([...sessions.keys()]),
  );
  const first = colors.get("/project");
  colors.peek("/project", "first");
  colors.peek("/project", "second");
  held[0].resolve(new Response("optional failure", { status: 500 }));
  await first.catch(() => {});
  const retry = colors.get("/project");
  held[1].resolve(Response.json([{ name: "build", color: "#123456" }]));
  await retry;
  assertEquals(deliveries, [["first", "second"]]);
  colors.clear();
  const retired = colors.get("/project");
  colors.peek("/project", "retired");
  const cancelled = assertRejects(() => retired, NativeRequestFailure);
  colors.clear();
  held[2].resolve(Response.json([{ name: "build", color: "#abcdef" }]));
  assertEquals((await cancelled).outcome, "unavailable");
  assertEquals(deliveries, [["first", "second"]]);
});

test("held agent decoration never gates live headers and late colors invalidate only their subscribed directory", async () => {
  const held = Promise.withResolvers<Response>();
  let readingPage = false;
  const record = await recording((url) => {
    if (url.pathname === "/agent") return held.promise;
    if (url.pathname === "/session/root") {
      return Promise.resolve(Response.json(session("root")));
    }
    if (url.pathname === "/session/root/message") {
      return Promise.resolve(
        Response.json(readingPage ? [{ info: info(), parts: [] }] : []),
      );
    }
  });
  try {
    record.send("message.updated", { info: info() });
    await record.drain();
    assert(
      record.ops.some(({ op }) =>
        op.op === "message.upsert" && op.message.id === "msg_live"
      ),
    );
    const before = record.ops.length;
    held.resolve(Response.json([{ name: "build", color: "#123456" }]));
    await wait(() =>
      record.ops.slice(before).some(({ op }) => op.op === "agent.colors")
    );
    const decorations = record.ops.slice(before).filter(({ op }) =>
      op.op === "agent.colors"
    );
    assertEquals(decorations.map(({ id }) => id), ["opcv1-root"]);
    const content = record.ops.filter(({ id }) => id === "opcv1-root").reduce(
      (state, { op }) => reduce(state, op),
      emptyContent(),
    );
    const live = content.messages.find((message) => message.id === "msg_live");
    assert(live && live.role !== "context");
    assertEquals(live.agentColor, "#123456");
    readingPage = true;
    const snapshot =
      (await record.adapter.core.listMessages("opcv1-root", {})).items[0];
    assert(snapshot.role !== "context");
    assertEquals(snapshot.agentColor, "#123456");
  } finally {
    held.resolve(Response.json([]));
    await record.adapter.core.stop();
  }
});

test("attention changes only the affected ancestor path and handles duplicates, moves and late parents", () => {
  const index = new SessionIndex();
  const entries = Array.from(
    { length: 2000 },
    (_, i) => mapIndex(session(`unrelated-${i}`)),
  );
  entries.push(
    ...[
      session("a"),
      session("b"),
      session("child", "a"),
      session("leaf", "child"),
    ].map(mapIndex),
  );
  index.reset(entries);
  const published: string[] = [], looked: string[] = [];
  const attention = new Attention(
    (id) => {
      looked.push(id);
      return index.get(id);
    },
    (entry) => {
      published.push(entry.id);
      index.upsert(entry);
    },
    (id) => index.remove(id),
    (id) => index.descendants(id),
  );
  attention.reset(entries, [], []);
  attention.change("opcv1-leaf", "permissions", 1);
  assertEquals(published, ["opcv1-leaf", "opcv1-child", "opcv1-a"]);
  assertEquals(looked.some((id) => id.startsWith("opcv1-unrelated")), false);
  assertEquals(index.get("opcv1-a")!.attention.childPermissions, 1);
  attention.upsert({ ...index.get("opcv1-child")!, parentID: "opcv1-b" });
  assertEquals(index.get("opcv1-a")!.attention.childPermissions, 0);
  assertEquals(index.get("opcv1-b")!.attention.childPermissions, 1);
  attention.remove("opcv1-child");
  assertEquals(index.get("opcv1-b")!.attention.childPermissions, 0);
  attention.upsert(mapIndex(session("child", "a")));
  assertEquals(index.get("opcv1-a")!.attention.childPermissions, 1);
  attention.change("opcv1-missing", "questions", 1);
  attention.upsert(mapIndex(session("missing", "a")));
  assertEquals(index.get("opcv1-missing")!.attention.questions, 1);
  assertEquals(index.get("opcv1-a")!.attention.childQuestions, 1);
  attention.change("opcv1-leaf", "permissions", -1);
  assertEquals(index.get("opcv1-a")!.attention.childPermissions, 0);
});

test("attention request replay is idempotent and moving owners updates only their families", async () => {
  const record = await recording(undefined, [
    session("root"),
    session("other"),
    session("child", "root"),
  ]);
  try {
    const asked = {
      id: "q",
      sessionID: "child",
      questions: [{ question: "Choose", options: [{ label: "yes" }] }],
    };
    record.send("question.asked", asked);
    record.send("question.asked", asked);
    await record.drain();
    assertEquals(record.index.get("opcv1-child")!.attention.questions, 1);
    assertEquals(record.index.get("opcv1-root")!.attention.childQuestions, 1);
    record.send("question.asked", { ...asked, sessionID: "other" });
    record.send("question.replied", { requestID: "q", sessionID: "other" });
    record.send("question.replied", { requestID: "q", sessionID: "other" });
    await record.drain();
    for (const entry of record.index.values()) {
      assertEquals(entry.attention.questions, 0);
      assertEquals(entry.attention.childQuestions, 0);
    }
  } finally {
    await record.adapter.core.stop();
  }
});

test("oversize record deltas publish their coherent snapshot and recover the next missing delta", async () => {
  let reads = 0;
  const full = "Known" + "x".repeat(1024);
  const part = {
    id: "context",
    messageID: "msg_live",
    sessionID: "root",
    type: "text",
    text: "Known",
    synthetic: true,
  };
  const header = { ...info(), role: "user" };
  const record = await recording(
    (url) => {
      if (!url.pathname.includes("/message/")) return;
      reads++;
      return Promise.resolve(
        Response.json({ info: header, parts: [{ ...part, text: full + "!" }] }),
      );
    },
    undefined,
    undefined,
    undefined,
    undefined,
    512,
  );
  try {
    record.send("message.updated", { info: header });
    record.send("message.part.updated", { part });
    await record.drain();
    record.send("message.part.delta", {
      sessionID: "root",
      messageID: "msg_live",
      partID: "context",
      field: "text",
      delta: "x".repeat(1024),
    });
    await record.drain();
    const emitted = (text: string) =>
      record.ops.some(({ op }) =>
        op.op === "message.upsert" && op.message.id === header.id &&
        op.message.parts.some((value) =>
          value.kind === "external" && value.id === part.id &&
          value.source?.payload === text
        )
      );
    assert(emitted(full));
    assertEquals(reads, 0);
    record.send("message.part.delta", {
      sessionID: "root",
      messageID: "msg_live",
      partID: "context",
      field: "text",
      delta: "!",
    });
    await record.drain();
    await wait(() => emitted(full + "!"));
    assertEquals(reads, 1);
  } finally {
    await record.adapter.core.stop();
  }
});

test("unseeded record deltas acquire one authoritative replacement instead of dropping the update", async () => {
  let reads = 0;
  const complete = {
    id: "context",
    messageID: "msg_live",
    sessionID: "root",
    type: "text",
    text: "Full native context after delta",
    synthetic: true,
  };
  const record = await recording((url) => {
    if (!url.pathname.includes("/message/")) return;
    reads++;
    return Promise.resolve(
      Response.json({ info: { ...info(), role: "user" }, parts: [complete] }),
    );
  });
  try {
    record.send("message.part.updated", {
      part: { ...complete, text: "Full native" },
    });
    await record.drain();
    record.send("message.part.delta", {
      sessionID: "root",
      messageID: "msg_live",
      partID: "context",
      field: "text",
      delta: " context after delta",
    });
    await record.drain();
    await wait(() =>
      record.ops.some(({ op }) =>
        op.op === "message.upsert" && op.message.role === "context" &&
        JSON.stringify(op.message).includes(complete.text)
      )
    );
    assertEquals(reads, 1);
  } finally {
    await record.adapter.core.stop();
  }
});

test("reconnect takes one replacement checkpoint despite more deltas and authoritative updates end recovery", async () => {
  let reads = 0, collections = 0, inFlight = 0, maximum = 0;
  let bootstraps = 0, recovery = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => release = resolve);
  const checkpoint = "Before reconnect\nHeld tail";
  let text = checkpoint;
  const record = await recording((url, options) => {
    if (/\/message$/.test(url.pathname)) {
      if (recovery) collections++;
      else bootstraps++;
      return Promise.resolve(Response.json([]));
    }
    if (url.pathname.includes("/message/")) {
      const n = ++reads;
      maximum = Math.max(maximum, ++inFlight);
      options?.signal?.addEventListener("abort", release, { once: true });
      const snapshot = text;
      return (n === 1 ? held : Promise.resolve()).then(() => {
        inFlight--;
        return Response.json({
          info: info(),
          parts: [{
            id: "part",
            messageID: "msg_live",
            sessionID: "root",
            type: "text",
            text: snapshot,
            time: { start: 2 },
          }],
        });
      });
    }
  });
  const delta = () =>
    record.send("message.part.delta", {
      sessionID: "root",
      messageID: "msg_live",
      partID: "part",
      field: "text",
      delta: "!",
    });
  try {
    record.disconnect();
    await wait(() => record.streams() === 2);
    record.send("server.connected");
    await wait(() => record.resyncs.length === 2);
    assertEquals(bootstraps, 2, "Each held stream starts with its native cut");
    recovery = true;
    for (let i = 0; i < 50; i++) delta();
    await wait(() => reads === 1);
    text = "Authoritative after fifty more deltas";
    for (let i = 0; i < 50; i++) delta();
    await record.drain();
    await new Promise((resolve) => setTimeout(resolve, 75));
    assertEquals(reads, 1);
    release();
    await wait(() =>
      record.ops.filter(({ op }) => op.op === "part.upsert").length >= 1
    );
    await new Promise((resolve) => setTimeout(resolve, 120));
    assertEquals(
      reads,
      1,
      "deltas must not rearm an unaligned HTTP checkpoint",
    );
    assertEquals(maximum, 1);
    assertEquals(collections, 0);
    assertEquals(
      record.buffers.source("part", "opcv1-root", "msg_live"),
      checkpoint,
      "The replacement checkpoint retains all acquired text",
    );
    const rendered = () =>
      record.ops.filter(({ id }) => id === "opcv1-root").reduce(
        (state, { op }) => reduce(state, op),
        emptyContent(),
      ).messages[0].parts[0];
    const recovered = rendered();
    assert(recovered.kind === "text");
    assertEquals(recovered.stream?.mode, "replace");
    assertEquals(
      record.ops.filter(({ op }) => op.op === "part.upsert").every(({ op }) =>
        !("lastOutput" in op)
      ),
      true,
      "HTTP receipt must not invent a native output observation",
    );
    assertEquals(recovered.blocks, [{
      b: "paragraph",
      inline: [{ i: "text", text: "Before reconnect" }],
    }]);
    record.send("message.part.updated", {
      part: {
        id: "part",
        messageID: "msg_live",
        sessionID: "root",
        type: "text",
        text,
        time: { start: 2 },
      },
    });
    await record.drain();
    for (let i = 0; i < 50; i++) delta();
    record.send("message.part.delta", {
      sessionID: "root",
      messageID: "msg_live",
      partID: "part",
      field: "text",
      delta: "\n",
    });
    await record.drain();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assertEquals(reads, 1);
    const last = record.ops.findLast(({ op }) => op.op === "part.blocks")!;
    assert(JSON.stringify(last).includes(text + "!".repeat(50)));
    const streamed = rendered();
    assert(streamed.kind === "text");
    assert(streamed.stream!.generation > recovered.stream!.generation);
    assertEquals(streamed.blocks, [{
      b: "paragraph",
      inline: [{ i: "text", text: text + "!".repeat(50) }],
    }]);
  } finally {
    release();
    await record.adapter.core.stop();
  }
});

test("retained reconnect source reconciles missed bytes at terminal authority", async () => {
  let terminal = false;
  const complete = "Known prefix, bytes missed during the outage, then suffix.";
  const record = await recording((url) => {
    if (!url.pathname.includes("/message/")) return;
    return Promise.resolve(Response.json({
      info: terminal
        ? { ...info(), time: { created: 2, completed: 5 } }
        : info(),
      parts: [{
        id: "part",
        messageID: "msg_live",
        sessionID: "root",
        type: "text",
        text: terminal ? complete : "",
        time: terminal ? { start: 2, end: 5 } : { start: 2 },
      }],
    }));
  });
  try {
    record.send("message.updated", { info: info() });
    record.send("message.part.updated", {
      part: {
        id: "part",
        messageID: "msg_live",
        sessionID: "root",
        type: "text",
        text: "Known prefix",
        time: { start: 2 },
      },
    });
    await record.drain();
    record.disconnect();
    await wait(() => record.streams() === 2);
    record.send("server.connected");
    await wait(() => record.resets() === 2);
    record.send("message.part.delta", {
      sessionID: "root",
      messageID: "msg_live",
      partID: "part",
      field: "text",
      delta: " then suffix.",
    });
    await record.drain();
    assert(
      record.ops.some(({ op }) =>
        op.op === "stream.recovery" && op.state === "recovering"
      ),
    );
    terminal = true;
    record.send("message.updated", {
      info: { ...info(), time: { created: 2, completed: 5 } },
    });
    await wait(() =>
      record.ops.some(({ op }) =>
        op.op === "part.upsert" &&
        JSON.stringify(op.part).includes(complete)
      )
    );
    assertEquals(record.buffers.size, 0);
  } finally {
    await record.adapter.core.stop();
  }
});

test("held V1 reply resumes from a snapshot before buffered reconnect appends", async function testHeldReconnectSnapshot() {
  const held: string[] = [];
  const terminals = ["opcv1-other"];
  const reads: string[] = [];
  const part = {
    id: "text",
    messageID: "msg_live",
    sessionID: "root",
    type: "text",
    time: { start: 2 },
  };
  const cut = "Before reconnect\n";
  const suffix = "After reconnect\n";
  const snapshot = Promise.withResolvers<Response>();
  let reconnecting = false;
  const record = await recording(
    (url) => {
      if (url.pathname === "/session/root/message/msg_live") {
        return Promise.resolve(Response.json({
          info: info(),
          parts: [{ ...part, text: cut }],
        }));
      }
      if (!url.pathname.endsWith("/message")) return;
      if (!reconnecting) return Promise.resolve(Response.json([]));
      reads.push(url.pathname);
      return snapshot.promise;
    },
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    held,
    terminals,
  );
  try {
    record.send("message.updated", { info: info() });
    record.send("message.part.updated", { part: { ...part, text: cut } });
    await record.drain();
    assertEquals(
      record.buffers.source(part.id, "opcv1-root", part.messageID),
      cut,
    );
    held.push("opcv1-root", ...terminals);
    reconnecting = true;
    record.disconnect();
    await wait(() => record.streams() === 2);
    await record.adapter.contract.capabilities!["sessions.live"]!.hold!({
      ids: ["opcv1-root" as SessionID],
    }, {
      signal: new AbortController().signal,
    });
    record.send("server.connected");
    await wait(() => reads.length > 0);
    record.send("message.part.delta", {
      ...part,
      partID: part.id,
      field: "text",
      delta: suffix,
    });
    snapshot.resolve(
      Response.json([{ info: info(), parts: [{ ...part, text: cut }] }]),
    );
    await record.drain();
    assertEquals(reads, ["/session/root/message"]);
    assertEquals(
      record.buffers.source(part.id, "opcv1-root", part.messageID),
      cut + suffix,
    );
    await wait(() =>
      record.ops.some(({ op }) =>
        op.op === "part.blocks" && JSON.stringify(op).includes(suffix.trim())
      )
    );
    record.buffers.source = function forbidPublicationRead() {
      throw new Error("V1 must own the text it last reported");
    };
    const { source } = await record.adapter.source.read!({
      id: "opcv1-root" as SessionID,
      ref: sourceRef({
        origin: "message",
        id: part.messageID,
        path: `p:${part.id}`,
      }),
    }, { signal: new AbortController().signal });
    assertEquals(JSON.parse(source.preview).text, cut + suffix);
  } finally {
    snapshot.resolve(Response.json([]));
    await record.adapter.core.stop();
  }
});

test("V1 contract hold publishes the native cut before a queued delta", async function testContractHoldCut() {
  const snapshot = Promise.withResolvers<Response>();
  let reads = 0;
  const id = "opcv1-root" as SessionID;
  const part = {
    id: "text",
    messageID: "msg_live",
    sessionID: "root",
    type: "text",
    time: { start: 2 },
  };
  const record = await recording(
    function native(url) {
      if (url.pathname !== "/session/root/message") return;
      reads++;
      return snapshot.promise;
    },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
  );
  try {
    const call = { signal: new AbortController().signal };
    await record.drain();
    const live = record.adapter.contract.capabilities!["sessions.live"]!;
    const holding = live.hold!({ ids: [id] }, call);
    await wait(() => reads === 1);
    record.send("message.part.delta", {
      ...part,
      partID: part.id,
      field: "text",
      delta: "after\n",
    });
    snapshot.resolve(Response.json([{
      info: info(),
      parts: [{ ...part, text: "before\n" }],
    }]));
    await holding;
    await record.drain();
    assertEquals(
      record.buffers.source(part.id, id, part.messageID),
      "before\nafter\n",
    );
    await live.release!({ ids: [id] }, call);
  } finally {
    snapshot.resolve(Response.json([]));
    await record.adapter.core.stop();
  }
});

test("stock V1's empty open-part checkpoint cannot erase acquired text on reconnect", async function testUnpersistedReconnectText() {
  const id = "opcv1-root";
  const retained: string[] = [];
  const part = {
    id: "text",
    messageID: "msg_live",
    sessionID: "root",
    type: "text",
    time: { start: 2 },
    text: "",
  };
  const record = await recording(
    function native(url) {
      const row = { info: info(), parts: [part] };
      if (url.pathname === "/session/root/message") {
        return Promise.resolve(Response.json([row]));
      }
      if (url.pathname === "/session/root/message/msg_live") {
        return Promise.resolve(Response.json(row));
      }
    },
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    retained,
  );
  function delta(text: string): void {
    record.send("message.part.delta", {
      ...part,
      partID: part.id,
      field: "text",
      delta: text,
    });
  }
  try {
    record.send("message.updated", { info: info() });
    record.send("message.part.updated", { part });
    delta("Last complete line\nUnfinished");
    await record.drain();
    retained.push(id);
    record.disconnect();
    await wait(() => record.streams() === 2);
    record.send("server.connected");
    await record.drain();
    assertEquals(
      record.buffers.source(part.id, id, part.messageID),
      "Last complete line\nUnfinished",
    );
    delta("not an aligned append\n");
    await record.drain();
    assertEquals(
      record.buffers.source(part.id, id, part.messageID),
      "Last complete line\nUnfinished",
    );
    record.send("message.part.updated", {
      part: {
        ...part,
        text: "Last complete line\nAuthoritative end\n",
        time: { start: 2, end: 3 },
      },
    });
    await record.drain();
    const { source } = await record.adapter.source.read!({
      id: id as SessionID,
      ref: sourceRef({
        origin: "message",
        id: part.messageID,
        path: `p:${part.id}`,
      }),
    }, { signal: new AbortController().signal });
    assertEquals(
      JSON.parse(source.preview).text,
      "Last complete line\nAuthoritative end\n",
    );
  } finally {
    await record.adapter.core.stop();
  }
});

test("retained reconnect source acquires recovery only while watched", async () => {
  let reads = 0;
  const raw = {
    id: "part",
    messageID: "msg_live",
    sessionID: "root",
    type: "text",
    text: "Retained unwatched source",
    time: { start: 2 },
  };
  const record = await recording((url) => {
    if (!url.pathname.includes("/message/")) return;
    reads++;
    return Promise.resolve(Response.json({ info: info(), parts: [raw] }));
  });
  try {
    record.send("message.updated", { info: info() });
    record.send("message.part.updated", { part: raw });
    await record.drain();
    record.adapter.core.subscriptions("opcv1-root", 0);
    record.disconnect();
    await wait(() => record.streams() === 2);
    record.send("server.connected");
    await wait(() => record.resets() === 2);
    await record.drain();
    assertEquals(
      reads,
      0,
      "An unwatched retained source cannot acquire bodies",
    );
    const before = record.ops.length;
    record.adapter.core.subscriptions("opcv1-root", 1);
    await wait(() => reads === 1);
    assert(
      record.ops.slice(before).some(({ op }) =>
        op.op === "stream.recovery" && op.state === "recovering"
      ),
      "Reacquiring the source must retain its reconciliation lifetime",
    );
  } finally {
    await record.adapter.core.stop();
  }
});

test("collapsed recovery keys reconcile terminal bodies without bypassing shared checkpoint admission", async () => {
  let reads = 0;
  const record = await recording(
    (url) => {
      if (url.pathname.includes("/message/")) {
        reads++;
        return Promise.resolve(
          Response.json({
            info: info(url.pathname.split("/").at(-1)),
            parts: [],
          }),
        );
      }
    },
    undefined,
    false,
    1,
  );
  try {
    for (const messageID of ["msg_live", "msg_other"]) {
      record.send("message.part.delta", {
        sessionID: "root",
        messageID,
        partID: messageID + "-part",
        field: "text",
        delta: "!",
      });
      await record.drain();
    }
    assert(record.ops.some(({ op }) => op.op === "stream.reconcile"));
    const before = reads;
    record.send("message.updated", {
      info: { ...info(), time: { created: 2, completed: 5 } },
    });
    await record.drain();
    assertEquals(
      reads,
      before,
      "scoped recovery must use the page owner, not an unbounded completion point read",
    );
    assertEquals(
      record.ops.filter(({ op }) => op.op === "stream.reconcile").length,
      2,
    );
  } finally {
    await record.adapter.core.stop();
  }
});

test("agent colours are shared per directory across sessions, pages, events and reconnect", async () => {
  const lookups = new Map<string, number>();
  let readingPages = false;
  const history = new Map<string, Info[]>();
  const record = await recording((url) => {
    if (url.pathname === "/agent") {
      const directory = url.searchParams.get("directory")!;
      lookups.set(directory, (lookups.get(directory) ?? 0) + 1);
      return Promise.resolve(
        Response.json([{ name: "build", color: "#abcdef" }]),
      );
    }
    if (/\/session\/(root|other|third)$/.test(url.pathname)) {
      const id = url.pathname.split("/").at(-1)!;
      return Promise.resolve(
        Response.json(
          session(id, undefined, id === "third" ? "/second" : "/project"),
        ),
      );
    }
    if (/\/message$/.test(url.pathname)) {
      const id = url.pathname.split("/")[2];
      const messages = readingPages
        ? [info("page", id)]
        : history.get(id) ?? [];
      return Promise.resolve(
        Response.json(messages.map((info) => ({ info, parts: [] }))),
      );
    }
  }, [
    session("root"),
    session("other"),
    session("third", undefined, "/second"),
  ]);
  try {
    readingPages = true;
    await Promise.all(
      ["root", "other", "third"].map((id) =>
        record.adapter.core.listMessages(ids.encode(id), {})
      ),
    );
    readingPages = false;
    record.adapter.core.subscriptions("opcv1-other", 1);
    history.set("root", [info("event-root", "root")]);
    history.set("other", [info("event-other", "other")]);
    record.send("message.updated", { info: info("event-root", "root") });
    record.send("message.updated", { info: info("event-other", "other") });
    await record.drain();
    record.disconnect();
    await wait(() => record.streams() === 2);
    record.send("server.connected");
    await wait(() => record.resets() === 2);
    record.send("message.updated", { info: info("after-reconnect", "root") });
    await record.drain();
    // Native connection recovery revalidates each demanded directory once.
    // Ordered event drainage does not join optional catalog acquisition.
    await wait(() =>
      lookups.get("/project") === 2 && lookups.get("/second") === 2
    );
    assertEquals([...lookups], [["/project", 2], ["/second", 2]]);
    for (
      const [id, expected] of [["root", ["event-root", "after-reconnect"]], [
        "other",
        ["event-other"],
      ]] as const
    ) {
      const rendered = () =>
        record.ops.filter((item) => item.id === ids.encode(id)).reduce(
          (state, { op }) => reduce(state, op),
          emptyContent(),
        );
      await wait(() =>
        rendered().messages.filter((message) => message.role === "assistant")
            .length === expected.length &&
        rendered().messages.filter((message) => message.role === "assistant")
          .every((message) => message.agentColor === "#abcdef")
      );
      assertEquals(
        rendered().messages.filter((message) => message.role === "assistant")
          .map((message) => message.id).sort(),
        [...expected].sort(),
      );
      for (
        const message of rendered().messages.filter((message) =>
          message.role === "assistant"
        )
      ) {
        assertEquals(message.role, "assistant");
        assertEquals(message.agentColor, "#abcdef");
      }
    }
  } finally {
    await record.adapter.core.stop();
  }
});

test("disconnect while bootstrap drains cannot start recovery in the retired generation", async () => {
  let reads = 0;
  const record = await recording(
    (url) => {
      if (url.pathname.includes("/message/")) {
        reads++;
        return Promise.resolve(Response.json({ info: info(), parts: [] }));
      }
    },
    undefined,
    true,
  );
  try {
    record.send("message.part.delta", {
      sessionID: "root",
      messageID: "msg_live",
      partID: "part",
      field: "text",
      delta: "!",
    });
    // Bootstrap is still waiting for its held index response; this delta is buffered.
    await new Promise((resolve) => setTimeout(resolve, 10));
    record.disconnect();
    record.release();
    await wait(() => record.connections.includes("reconnecting"));
    await new Promise((resolve) => setTimeout(resolve, 75));
    assertEquals(reads, 0);
  } finally {
    record.release();
    await record.adapter.core.stop();
  }
});

for (
  const ending of [
    "unsubscribe",
    "part update",
    "part removal",
    "message removal",
    "session deletion",
    "disposal",
    "disconnect",
    "stop",
  ] as const
) {
  test(`unseeded recovery cancels pending reads and suppresses stale output on ${ending}`, async () => {
    let release!: () => void, started = false, aborted = false;
    const held = new Promise<void>((resolve) => release = resolve);
    const record = await recording((url, options) => {
      if (!url.pathname.includes("/message/")) return;
      started = true;
      options?.signal?.addEventListener("abort", () => {
        aborted = true;
        release();
      }, { once: true });
      return held.then(() =>
        Response.json({
          info: info(),
          parts: [{
            id: "part",
            messageID: "msg_live",
            sessionID: "root",
            type: "text",
            text: "STALE SNAPSHOT",
            time: { start: 2 },
          }],
        })
      );
    });
    let stopped = false;
    try {
      record.send("message.part.delta", {
        sessionID: "root",
        messageID: "msg_live",
        partID: "part",
        field: "text",
        delta: "!",
      });
      await wait(() => started);
      if (ending === "unsubscribe") {
        record.adapter.core.subscriptions("opcv1-root", 0);
      } else if (ending === "stop") {
        await record.adapter.core.stop();
        stopped = true;
      } else if (ending === "disconnect") record.disconnect();
      else if (ending === "disposal") record.send("server.instance.disposed");
      else if (ending === "session deletion") {
        record.send("session.deleted", { info: session("root") });
      } else if (ending === "message removal") {
        record.send("message.removed", {
          sessionID: "root",
          messageID: "msg_live",
        });
      } else if (ending === "part removal") {
        record.send("message.part.removed", {
          sessionID: "root",
          messageID: "msg_live",
          partID: "part",
        });
      } else {record.send("message.part.updated", {
          part: {
            id: "part",
            sessionID: "root",
            messageID: "msg_live",
            type: "text",
            text: "Authoritative update",
            time: { start: 2 },
          },
        });}
      await wait(() => aborted);
      release();
      await new Promise((resolve) => setTimeout(resolve, 75));
      assert(!JSON.stringify(record.ops).includes("STALE SNAPSHOT"));
    } finally {
      release();
      if (!stopped) await record.adapter.core.stop();
    }
  });
}
