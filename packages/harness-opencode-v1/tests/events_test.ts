// SPDX-License-Identifier: LGPL-3.0-only
import {
  type HostedContentOp as ContentOp,
  hostedRegistration,
  type HostedSessionMetadata as IndexEntry,
} from "../../../tests/support/hosted-registration.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { opencodeV1SessionID } from "@otk/harness-opencode-v1";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { loadServiceConfig } from "../../../core/config/loader.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { registration } from "../registration.ts";
import { mapIndex, mergeSessionMetadataUpdate } from "../map.ts";
import type { Envelope } from "../types.ts";
import { cfg, fixture } from "../../../tests/support/config.ts";

test("adapter maps legacy event chain while ignoring its captured durable sync companion", async () => {
  const cfg = loadServiceConfig({
    defaultsPath: fromFileUrl(
      new URL("../../../defaults/otk.toml", import.meta.url),
    ),
    env: {},
  }).config;
  cfg.harness.db = join(await tempDir("native-events-"), "missing.db");
  const session = {
    id: "ses_fixture",
    projectID: "global",
    directory: "/project",
    title: "Streaming",
    time: { created: 1, updated: 1 },
  };
  const message = {
    id: "msg_fixture",
    sessionID: session.id,
    role: "assistant",
    agent: "build",
    providerID: "fake",
    modelID: "scripted",
    time: { created: 2, completed: 3 },
  };
  const sync = JSON.parse(
    await Deno.readTextFile(
      new URL(
        "../../../tests/fixtures/opencode1/sync-envelope.json",
        import.meta.url,
      ),
    ),
  );
  const event = (
    type: string,
    properties: Record<string, unknown>,
  ): Envelope => ({ directory: "/project", payload: { type, properties } });
  const frames = [
    event("server.connected", {}),
    event("session.created", { info: session }),
    sync,
    event("session.status", {
      sessionID: session.id,
      status: { type: "busy" },
    }),
    event("session.error", {
      sessionID: session.id,
      error: { name: "UnknownError", data: { message: "fixture error" } },
    }),
    event("permission.asked", {
      id: "per_fixture",
      sessionID: session.id,
      permission: "bash",
      patterns: ["echo otk"],
      always: ["echo *"],
      metadata: { command: "echo otk" },
    }),
    event("permission.replied", {
      requestID: "per_fixture",
      sessionID: session.id,
      reply: "once",
    }),
    event("question.asked", {
      id: "que_fixture",
      sessionID: session.id,
      questions: [{
        header: "Choice",
        question: "Choose",
        options: [{ label: "Yes" }],
      }],
    }),
    event("question.replied", {
      requestID: "que_fixture",
      sessionID: session.id,
    }),
    event("question.asked", {
      id: "que_second",
      sessionID: session.id,
      questions: [{
        header: "Choice",
        question: "Choose",
        options: [{ label: "Yes" }],
      }],
    }),
    event("question.rejected", {
      requestID: "que_second",
      sessionID: session.id,
    }),
    event("message.updated", { info: message }),
    event("message.part.updated", {
      part: {
        id: "subtask",
        sessionID: session.id,
        messageID: message.id,
        type: "subtask",
        description: "Inspect",
        prompt: "Inspect data",
      },
    }),
    event("message.part.delta", {
      sessionID: session.id,
      messageID: message.id,
      partID: "subtask",
      field: "description",
      delta: " records",
    }),
    event("message.part.updated", {
      part: {
        id: "prt_fixture",
        sessionID: session.id,
        messageID: message.id,
        type: "text",
        text: "# Fixture",
        time: { start: 2, end: 3 },
      },
    }),
    event("message.part.removed", {
      sessionID: session.id,
      messageID: message.id,
      partID: "prt_fixture",
    }),
    event("session.diff", {
      sessionID: session.id,
      diff: [{ file: "fixture.ts", additions: 1, deletions: 0 }],
    }),
    event("todo.updated", {
      sessionID: session.id,
      todos: [{ content: "fixture", status: "completed", priority: "medium" }],
    }),
    event("message.removed", { sessionID: session.id, messageID: message.id }),
    event("session.status", {
      sessionID: session.id,
      status: { type: "retry", attempt: 2, message: "retry", next: 4 },
    }),
    event("session.idle", { sessionID: session.id }),
    event("session.updated", { info: { ...session, title: "Updated" } }),
    event("session.deleted", { info: session }),
  ];
  let nativeReads = 0;
  const fetcher: typeof fetch = (input, options) => {
    const url = new URL(String(input));
    if (url.pathname === "/global/health") {
      return Promise.resolve(Response.json({ version: "1.18.34" }));
    }
    if (url.pathname === "/experimental/session" || url.pathname === "/agent") {
      return Promise.resolve(Response.json([]));
    }
    if (url.pathname === `/session/${session.id}/message/${message.id}`) {
      nativeReads++;
      return Promise.resolve(
        Response.json({
          info: message,
          parts: frames.flatMap((frame) =>
            frame.payload.type === "message.part.updated"
              ? [frame.payload.properties!.part]
              : []
          ),
        }),
      );
    }
    assertEquals(url.pathname, "/global/event");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(
            new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`),
          );
        }
        options?.signal?.addEventListener("abort", () => controller.close(), {
          once: true,
        });
      },
    });
    return Promise.resolve(new Response(stream));
  };
  const adapter = hostedRegistration(
    registration(cfg, fetcher),
    cfg.messages,
  );
  const ops: ContentOp[] = [], entries: IndexEntry[] = [];
  const index = new IndexStore();
  const stopObserving = index.observe(function record(entry) {
    entries.push(structuredClone(entry));
  });
  let removed = false, reconnects = 0;
  adapter.core.subscriptions(opencodeV1SessionID.encode(session.id), 1);
  try {
    await adapter.core.start({
      index,
      connection: (state) => {
        if (state === "reconnecting") reconnects++;
      },
      indexReset: index.resetMetadata.bind(index),
      indexUpsert: index.upsertMetadata.bind(index),
      indexRemove: (id) => {
        index.remove(id);
        removed = true;
      },
      content: (_id, op) => ops.push(op),
      bootstrapComplete() {},
      invalidate() {},
    });
    const deadline = Date.now() + 2000;
    while (!removed && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(removed, "Event chain stalled on sync companion");
    assertEquals(reconnects, 0);
    // Removal retires the optional clock before its scheduled read is admitted.
    assertEquals(nativeReads, 0);
    const finished = ops.find((op) =>
      op.op === "message.upsert" && op.message.role === "assistant"
    );
    assert(
      finished?.op === "message.upsert" &&
        finished.message.role === "assistant",
    );
    assertEquals(finished.message.time.lastOutput, 3);
    assert(
      ops.some((op) =>
        op.op === "part.upsert" && op.part.kind === "external" &&
        op.part.id === "subtask" &&
        op.part.activity?.detail === "Inspect records"
      ),
    );
    assert(entries.some((entry) => entry.attention.permissions === 1));
    assert(entries.some((entry) => entry.attention.questions === 1));
    assert(
      entries.some((entry) =>
        entry.status === "retry" && entry.retry?.attempt === 2
      ),
    );
    // Optional decoration is independent of the ordered native content chain.
    assertEquals(
      ops.filter((op) => op.op !== "agent.colors").map((op) => op.op),
      [
        "session.error",
        "message.upsert",
        "session.error",
        "permission.upsert",
        "permission.remove",
        "message.upsert",
        "question.upsert",
        "question.remove",
        "message.upsert",
        "question.upsert",
        "question.remove",
        "message.upsert",
        "message.upsert",
        "part.upsert",
        "part.upsert",
        "part.upsert",
        "part.remove",
        "diff.set",
        "todo.set",
        "message.remove",
        "message.upsert",
        "session.error",
      ],
    );
    // A native deletion can retire the optional scheduled read before delivery.
    const decorations = ops.filter((op) => op.op === "agent.colors");
    assert(decorations.length <= 1);
    for (const decoration of decorations) {
      assertEquals(decoration, { op: "agent.colors", colors: {} });
    }
    const failures = ops.filter((op) =>
      op.op === "message.upsert" &&
      op.message.parts.some((part) => part.kind === "external" && part.failure)
    );
    assertEquals(
      failures.length,
      1,
      "The native error has one retained failure record, not a duplicate sync companion",
    );
    assert(
      failures[0].op === "message.upsert" &&
        failures[0].message.parts.some((part) =>
          part.kind === "external" &&
          part.failure?.facts?.reason === "fixture error"
        ),
    );
    assert(failures[0].op === "message.upsert");
    const failure = failures[0].message.parts.find((part) =>
      part.kind === "external" && part.failure
    );
    assert(failure?.kind === "external" && failure.failure);
    assertEquals(
      failure.failure.facts?.target?.sessionID,
      "opcv1-" + session.id,
    );
    assertEquals(ops.filter((op) => op.op === "session.error").slice(0, 2), [
      {
        op: "session.error",
        error: undefined,
        errorState: { revision: 1, observations: [] },
      },
      {
        op: "session.error",
        error: "fixture error",
        errorState: {
          revision: 2,
          observations: [{
            id: "observation-2",
            source: "event",
            failure: failure.failure,
            message: "fixture error",
            kind: "UnknownError",
          }],
        },
      },
    ]);
    assertEquals(ops.at(-1), {
      op: "session.error",
      error: undefined,
      errorState: { revision: 3, observations: [] },
    });
    assert(entries.some((entry) => entry.attention.error === "fixture error"));
    stopObserving();
  } finally {
    await adapter.core.stop();
  }
});

test("adapter replays bootstrap events and invalidates streaming ownership on instance disposal", async () => {
  const settings = cfg();
  settings.harness.db = join(await fixture(), "missing.db");
  const session = {
    id: "ses_reload",
    projectID: "global",
    directory: "/project",
    title: "Before reload",
    time: { created: 1, updated: 1 },
  };
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let release!: (response: Response) => void, queries = 0, resyncs = 0;
  const initialSnapshot = new Promise<Response>((resolve) => {
    release = resolve;
  });
  const fetcher: typeof fetch = (input, options) => {
    const path = new URL(String(input)).pathname;
    if (path === "/global/health") {
      return Promise.resolve(Response.json({ version: "1.18.34" }));
    }
    if (path === "/experimental/session") {
      queries++;
      return queries === 1 ? initialSnapshot : Promise.resolve(
        Response.json([{ ...session, title: "After reload" }]),
      );
    }
    if (path === "/session/status") {
      return Promise.resolve(Response.json({}));
    }
    if (path === "/permission" || path === "/question") {
      return Promise.resolve(Response.json([]));
    }
    assertEquals(path, "/global/event");
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(value) {
            controller = value;
            options?.signal?.addEventListener("abort", () => value.close(), {
              once: true,
            });
          },
        }),
      ),
    );
  };
  const buffers = testPublication(settings.messages),
    adapter = hostedRegistration(
      registration(settings, fetcher),
      settings.messages,
      buffers,
    );
  const snapshots: IndexEntry[][] = [], updates: IndexEntry[] = [];
  const send = (type: string, properties: Record<string, unknown>) =>
    controller.enqueue(
      new TextEncoder().encode(
        `data: ${
          JSON.stringify({
            directory: "/project",
            payload: { type, properties },
          })
        }\n\n`,
      ),
    );
  const wait = async (predicate: () => boolean) => {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      assert(Date.now() < deadline, "Bootstrap/disposal delivery stalled");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  try {
    adapter.core.subscriptions(opencodeV1SessionID.encode(session.id), 1);
    await adapter.core.start({
      connection: () => {},
      indexReset: (entries) => snapshots.push(structuredClone(entries)),
      indexUpsert: (entry) => updates.push(structuredClone(entry)),
      indexRemove: () => {},
      content: () => {},
      invalidate() {},
      bootstrapComplete: () => {
        resyncs++;
      },
    });
    await wait(() => !!controller);
    send("server.connected", {});
    await wait(() => queries === 1);
    send("session.created", { info: session });
    send("session.status", { sessionID: session.id, status: { type: "busy" } });
    send("message.part.updated", {
      part: {
        id: "prt_reload",
        messageID: "msg_reload",
        sessionID: session.id,
        type: "text",
        text: "Open stream",
        time: { start: 2 },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assertEquals(snapshots, []);
    assertEquals(updates, []);
    release(Response.json([]));
    await wait(() => buffers.size === 1);
    assertEquals(snapshots, [[]]);
    assert(
      updates.some((entry) =>
        entry.id === opencodeV1SessionID.encode(session.id) &&
        entry.status === "busy"
      ),
    );
    send("server.instance.disposed", {});
    await wait(() => resyncs === 2);
    assertEquals(snapshots[1][0].title, "After reload");
    assertEquals(snapshots[1][0].status, "idle");
    assertEquals(
      buffers.size,
      0,
      "Disposed instance retained a stale streaming buffer",
    );
  } finally {
    release(Response.json([]));
    await adapter.core.stop();
  }
});

test("mergeSessionMetadataUpdate preserves observed activity authority and clones attention", () => {
  const base = mapIndex({
    id: "ses_meta",
    projectID: "global",
    directory: "/project",
    title: "Before",
    time: { created: 1, updated: 2 },
  });
  base.status = "idle";
  base.activityAuthority = "current";
  base.attention.permissions = 1;
  const fresh = mapIndex({
    id: "ses_meta",
    projectID: "global",
    directory: "/project",
    title: "After",
    time: { created: 1, updated: 3 },
  });
  const merged = mergeSessionMetadataUpdate(fresh, base);
  assertEquals(merged.title, "After");
  assertEquals(merged.timeUpdated, 3);
  assertEquals(merged.status, "idle");
  assertEquals(merged.activityAuthority, "current");
  assertEquals(merged.attention, base.attention);
  merged.attention.permissions = 0;
  assertEquals(base.attention.permissions, 1);
  assertEquals(mergeSessionMetadataUpdate(fresh, undefined), fresh);
});

test("live session.created without a cached row publishes current activityAuthority", async () => {
  const settings = cfg();
  settings.harness.db = join(await fixture(), "missing.db");
  const session = {
    id: "ses_live_created_authority",
    projectID: "global",
    directory: "/project",
    title: "Created after bootstrap",
    time: { created: 1, updated: 1 },
  };
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const send = (type: string, properties: Record<string, unknown>) =>
    streamController?.enqueue(
      new TextEncoder().encode(
        `data: ${
          JSON.stringify({
            directory: "/project",
            payload: { type, properties },
          })
        }\n\n`,
      ),
    );
  const fetcher: typeof fetch = (input, options) => {
    const path = new URL(String(input)).pathname;
    if (path === "/global/health") {
      return Promise.resolve(Response.json({ version: "1.18.34" }));
    }
    if (path === "/session/status") {
      return Promise.resolve(Response.json({}));
    }
    if (
      path === "/experimental/session" || path === "/agent" ||
      path === "/permission" || path === "/question"
    ) {
      return Promise.resolve(Response.json([]));
    }
    assertEquals(path, "/global/event");
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            send("server.connected", {});
            options?.signal?.addEventListener(
              "abort",
              () => controller.close(),
              { once: true },
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
  };
  const adapter = hostedRegistration(
    registration(settings, fetcher),
    settings.messages,
    testPublication(settings.messages),
  );
  const index = new IndexStore();
  const observed: IndexEntry[] = [];
  const stopObserving = index.observe((entry) => {
    observed.push(structuredClone(entry));
  });
  let bootstrapped = false;
  try {
    await adapter.core.start({
      index,
      connection: () => {},
      indexReset: index.resetMetadata.bind(index),
      indexUpsert: index.upsertMetadata.bind(index),
      indexRemove: index.remove.bind(index),
      content: () => {},
      bootstrapComplete() {
        bootstrapped = true;
      },
      invalidate() {},
    });
    const bootstrapDeadline = Date.now() + 2000;
    while (!bootstrapped && Date.now() < bootstrapDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(bootstrapped, "Expected empty bootstrap completion");
    assertEquals(observed, []);
    send("session.created", { info: session });
    const deadline = Date.now() + 2000;
    while (!observed.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const created = observed.find((entry) =>
      entry.id === opencodeV1SessionID.encode(session.id)
    );
    assert(created, "Expected live session.created publication");
    assertEquals(created.status, "idle");
    assertEquals(created.activityAuthority, "current");
  } finally {
    stopObserving();
    await adapter.core.stop();
  }
});

test("session.updated after session.idle preserves current activityAuthority", async () => {
  const settings = cfg();
  settings.harness.db = join(await fixture(), "missing.db");
  const session = {
    id: "ses_authority",
    projectID: "global",
    directory: "/project",
    title: "Before turn",
    time: { created: 1, updated: 1 },
  };
  const event = (
    type: string,
    properties: Record<string, unknown>,
  ): Envelope => ({ directory: "/project", payload: { type, properties } });
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const send = (type: string, properties: Record<string, unknown>) =>
    streamController?.enqueue(
      new TextEncoder().encode(
        `data: ${JSON.stringify(event(type, properties))}\n\n`,
      ),
    );
  const fetcher: typeof fetch = (input, options) => {
    const url = new URL(String(input));
    if (url.pathname === "/global/health") {
      return Promise.resolve(Response.json({ version: "1.18.34" }));
    }
    if (url.pathname === "/session/status") {
      return Promise.resolve(Response.json({}));
    }
    if (url.pathname === "/experimental/session") {
      return Promise.resolve(Response.json([session]));
    }
    if (
      url.pathname === "/agent" ||
      url.pathname === "/permission" || url.pathname === "/question"
    ) {
      return Promise.resolve(Response.json([]));
    }
    assertEquals(url.pathname, "/global/event");
    return Promise.resolve(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            send("server.connected", {});
            options?.signal?.addEventListener(
              "abort",
              () => controller.close(),
              { once: true },
            );
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
  };
  const adapter = hostedRegistration(
    registration(settings, fetcher),
    settings.messages,
    testPublication(settings.messages),
  );
  const index = new IndexStore();
  const observed: IndexEntry[] = [];
  const stopObserving = index.observe((entry) => {
    observed.push(structuredClone(entry));
  });
  let bootstrapped = false;
  adapter.core.subscriptions(opencodeV1SessionID.encode(session.id), 1);
  try {
    await adapter.core.start({
      index,
      connection: () => {},
      indexReset: index.resetMetadata.bind(index),
      indexUpsert: index.upsertMetadata.bind(index),
      indexRemove: index.remove.bind(index),
      content: () => {},
      bootstrapComplete() {
        bootstrapped = true;
      },
      invalidate() {},
    });
    const bootstrapDeadline = Date.now() + 2000;
    while (!bootstrapped && Date.now() < bootstrapDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert(bootstrapped, "Expected bootstrap completion");
    send("session.status", {
      sessionID: session.id,
      status: { type: "busy" },
    });
    send("session.idle", { sessionID: session.id });
    send("session.updated", {
      info: {
        ...session,
        title: "After turn",
        time: { created: 1, updated: 5 },
      },
    });
    const deadline = Date.now() + 2000;
    while (
      !observed.some((entry) => entry.title === "After turn") &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const updated = observed.findLast((entry) => entry.title === "After turn");
    assert(updated, "Expected session.updated publication");
    assertEquals(updated.status, "idle");
    assertEquals(updated.activityAuthority, "current");
  } finally {
    stopObserving();
    await adapter.core.stop();
  }
});
