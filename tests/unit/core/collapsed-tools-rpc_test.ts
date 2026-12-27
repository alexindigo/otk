// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Harness } from "@otk/harness";
import type {
  ContentSession,
  Message,
  MessagePage,
  Part,
  RpcResult,
} from "@otk/protocol";
import { OtkDb } from "@otk/store";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { register } from "../../../core/features/sessions.ts";
import { fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";

const sessionInfo = (id: string): ContentSession => ({
  id,
  directory: "/work",
  projectID: "p1",
  archived: false,
  title: "Collapsed test",
  time: { created: 1, updated: 2 },
});

const fullToolMessage = (
  sessionID: string,
  messageID: string,
  partID: string,
  output: string,
  status: "completed" | "running" | "error" = "completed",
): Message => ({
  id: messageID,
  sessionID,
  role: "assistant",
  agent: "build",
  model: { provider: "p", model: "m" },
  tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  cost: 0,
  interrupted: false,
  time: { created: 1, ...(status !== "running" ? { completed: 2 } : {}) },
  parts: [{
    kind: "tool",
    id: partID,
    call: {
      tool: "bash",
      callID: `call-${partID}`,
      status,
      ...(status === "error" ? { error: "failed" } : {}),
      command: "deno test",
      description: "Run tests",
      output,
      time: { start: 1, ...(status !== "running" ? { end: 2 } : {}) },
    },
  }],
});

const pageOf = (sessionID: string, items: Message[]): MessagePage => ({
  sessionID,
  version: { generation: 1, revision: 1 },
  clock: { epoch: "e1", seq: 1 },
  from: { epoch: "e1", seq: 0 },
  session: sessionInfo(sessionID),
  items,
  older: null,
  catchup: [],
  turns: {},
  helpers: {},
  recovering: [],
});

test("session.messages ships collapsed tool summaries by default and session.part fetches full details", async () => {
  const sid = "tstv1-s1";
  const bigOutput = "line of output\n".repeat(300);
  const fullMsg = fullToolMessage(sid, "m1", "p-big", bigOutput, "completed");
  const runningMsg = fullToolMessage(sid, "m2", "p-run", bigOutput, "running");
  let snapshotCalls = 0;

  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: (id) => Promise.resolve(sessionInfo(id)),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "g" }),
      createSession: () => Promise.reject(new Error("read only")),
      listMessages: (id) => Promise.resolve(pageOf(id, [fullMsg, runningMsg])),
      snapshotMessages: (id, opts) => {
        snapshotCalls++;
        const wanted = new Set(opts.scope?.messageIDs ?? []);
        return Promise.resolve(
          pageOf(
            id,
            [fullMsg, runningMsg].filter((m) => wanted.has(m.id)),
          ),
        );
      },
    },
    capabilities: {},
  };

  const store = new OtkDb(await fixture(), [], { busyms: 5000 });
  const rpc = new RpcRegistry(backend, store);
  register(rpc, backend);
  try {
    // Default session.messages collapses bulky completed tool calls, keeps running full.
    const wire = await rpc.dispatch("session.messages", {
      sessionID: sid,
      known: [],
    }) as MessagePage & { bodies: [string, string][] };
    const pBig = wire.items[0].parts[0];
    const pRun = wire.items[1].parts[0];
    assert(pBig.kind === "tool" && pBig.call.tool === "bash");
    assertEquals(pBig.call.collapsed, true);
    assertEquals(pBig.call.output, "");
    assertEquals(pBig.call.command, "deno test");
    assert((pBig.call.detailBytes ?? 0) >= bigOutput.length);

    assert(pRun.kind === "tool" && pRun.call.tool === "bash");
    assertEquals(pRun.call.collapsed, undefined);
    assertEquals(pRun.call.output, bigOutput);

    // 2.364 known digests match the collapsed wire form on the next read.
    const resumed = await rpc.dispatch("session.messages", {
      sessionID: sid,
      known: wire.bodies,
    }) as MessagePage & { bodies: [string, string][] };
    assertEquals(resumed.items, []);
    assertEquals(resumed.bodies, wire.bodies);

    // session.part serves the full uncollapsed part from LRU cache with zero snapshot I/O!
    const expanded = await rpc.dispatch("session.part", {
      sessionID: sid,
      messageID: "m1",
      partID: "p-big",
    }) as RpcResult<"session.part">;
    assertEquals(snapshotCalls, 0);
    assert(expanded.part.kind === "tool" && expanded.part.call.tool === "bash");
    assertEquals(expanded.part.call.collapsed, undefined);
    assertEquals(expanded.part.call.output, bigOutput);

    // Explicit opt-out via collapsedTools: false returns full inline bodies.
    const full = await rpc.dispatch("session.messages", {
      sessionID: sid,
      collapsedTools: false,
    }) as MessagePage;
    const pFull = full.items[0].parts[0];
    assert(pFull.kind === "tool" && pFull.call.tool === "bash");
    assertEquals(pFull.call.collapsed, undefined);
    assertEquals(pFull.call.output, bigOutput);
  } finally {
    await store.close();
  }
});

test("session.part falls back to snapshotMessages(bodyOnly) on cold cache and rejects missing/invalid requests", async () => {
  const sid = "tstv1-cold";
  const bigOutput = "cold-restart-output\n".repeat(200);
  const fullMsg = fullToolMessage(sid, "m-old", "p-old", bigOutput);
  const scopes: unknown[] = [];

  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: (id) => Promise.resolve(sessionInfo(id)),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "g" }),
      createSession: () => Promise.reject(new Error("read only")),
      listMessages: (id) => Promise.resolve(pageOf(id, [])),
      snapshotMessages: (id, opts) => {
        scopes.push(opts.scope);
        const items = opts.scope?.messageIDs.includes("m-old") ? [fullMsg] : [];
        return Promise.resolve(pageOf(id, items));
      },
    },
    capabilities: {},
  };

  const store = new OtkDb(await fixture(), [], { busyms: 5000 });
  const rpc = new RpcRegistry(backend, store);
  register(rpc, backend);
  try {
    // Reject invalid params.
    for (
      const bad of [
        { sessionID: "bare", messageID: "m1", partID: "p1" },
        { sessionID: sid, messageID: "", partID: "p1" },
        { sessionID: sid, messageID: "m1", partID: "" },
        { sessionID: sid, messageID: "m1", partID: "p1", extra: true },
      ]
    ) {
      await assertRejects(() => rpc.dispatch("session.part", bad));
    }

    // Cold cache (no prior session.messages in this process): fetches via snapshotMessages(bodyOnly).
    const first = await rpc.dispatch("session.part", {
      sessionID: sid,
      messageID: "m-old",
      partID: "p-old",
    }) as RpcResult<"session.part">;
    assertEquals(scopes, [{ messageIDs: ["m-old"], bodyOnly: true }]);
    assert(first.part.kind === "tool" && first.part.call.tool === "bash");
    assertEquals(first.part.call.output, bigOutput);

    // Second fetch hits the cache populated by the first fetch.
    const second = await rpc.dispatch("session.part", {
      sessionID: sid,
      messageID: "m-old",
      partID: "p-old",
    }) as RpcResult<"session.part">;
    assertEquals(scopes.length, 1);
    assertEquals(second.part, first.part);

    // Missing part throws not-found.
    await assertRejects(() =>
      rpc.dispatch("session.part", {
        sessionID: sid,
        messageID: "m-missing",
        partID: "p-missing",
      })
    );
  } finally {
    await store.close();
  }
});

test("session.part falls back to listMessages when harness does not support snapshotMessages", async () => {
  const sid = "tstv1-nosnap";
  const bigOutput = "fallback-output\n".repeat(200);
  const fullMsg = fullToolMessage(sid, "m-fb", "p-fb", bigOutput);
  let listCalls = 0;

  const backend: Harness = {
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: () => Promise.resolve([]),
      getSession: (id) => Promise.resolve(sessionInfo(id)),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "g" }),
      createSession: () => Promise.reject(new Error("read only")),
      listMessages: (id) => {
        listCalls++;
        return Promise.resolve(pageOf(id, [fullMsg]));
      },
    },
    capabilities: {},
  };

  const store = new OtkDb(await fixture(), [], { busyms: 5000 });
  const rpc = new RpcRegistry(backend, store);
  register(rpc, backend);
  try {
    const res = await rpc.dispatch("session.part", {
      sessionID: sid,
      messageID: "m-fb",
      partID: "p-fb",
    }) as { part: Part };
    assertEquals(listCalls, 1);
    assert(res.part.kind === "tool" && res.part.call.tool === "bash");
    assertEquals(res.part.call.output, bigOutput);
  } finally {
    await store.close();
  }
});
