// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Call, InstanceID, PipeInput, Process } from "@otk/contract";
import {
  type ContentOp,
  type HarnessSink,
  hostContractAdapter,
  OperationFailure,
  TranscriptPublication,
} from "../../../tests/support/contract-host.ts";
import { AcpError, AcpPeer } from "../rpc.ts";
import { AntigravityAdapter, registration } from "../adapter.ts";
import { acpArgv } from "../profile.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import { permissionResponse } from "../permissions.ts";
import { promptBlocks, toolUpdate } from "../transcript.ts";

const directory = "/guest/workspace";
const home = "/guest/home";
const id = ids.encode("fixture-session");
const nativeConfig = [
  {
    id: "selected-model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "fixture-base",
    options: [{ value: "fixture-base", name: "Fixture model" }],
  },
  {
    id: "selected-mode",
    name: "Agent",
    category: "mode",
    type: "select",
    currentValue: "ode",
    options: [{ value: "ode", name: "Ode" }],
  },
];
const updateText = (sessionUpdate: string, text: string) => ({
  sessionUpdate,
  content: { type: "text", text },
});

function fake(
  signedOut = false,
  options: { extraModels?: string[] } = {},
) {
  let created = false;
  let saved = false;
  let currentModel = "fixture-base";
  const currentConfig = () => [
    {
      ...nativeConfig[0],
      currentValue: currentModel,
      options: [
        ...nativeConfig[0].options,
        ...(options.extraModels ?? []).map((value) => ({ value, name: value })),
      ],
    },
    nativeConfig[1],
  ];
  const methods: string[] = [], replies: unknown[] = [];
  const configCalls: { configId: string; value: string }[] = [];
  let cancelled = Promise.withResolvers<void>();
  let started = 0;
  function pipe(input: PipeInput, call: Call) {
    assertEquals(input, { argv: acpArgv(home) });
    const client = new TransformStream<Uint8Array, Uint8Array>();
    const server = new TransformStream<Uint8Array, Uint8Array>();
    const sessionId = "fixture-session";
    async function update(update: unknown) {
      await peer.notify("session/update", { sessionId, update });
    }
    const peer = new AcpPeer(client.readable, server.writable, {
      async request(method, raw) {
        methods.push(method);
        const params = raw as { cwd?: string; prompt?: { text: string }[] };
        if (method === "initialize") {
          return {
            protocolVersion: 1,
            agentInfo: { version: "fixture" },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
              sessionCapabilities: { list: {}, resume: {} },
            },
          };
        }
        if (signedOut) throw new AcpError(-32000);
        switch (method) {
          case "session/new":
            assertEquals(params.cwd, directory);
            created = true;
            return { sessionId, configOptions: currentConfig() };
          case "session/set_config_option": {
            const set = raw as { configId: string; value: string };
            configCalls.push({ configId: set.configId, value: set.value });
            if (set.configId === "selected-model") currentModel = set.value;
            return { configOptions: currentConfig() };
          }
          case "session/list":
            return {
              sessions: created
                ? [{ sessionId, cwd: directory, title: "Fixture" }]
                : [],
            };
          case "session/load":
            if (saved) {
              await update(
                updateText("user_message_chunk", "Use the fixture tool"),
              );
              await update(updateText("agent_message_chunk", "Fixture end"));
            }
            return { configOptions: currentConfig() };
          case "session/resume":
            return { configOptions: currentConfig() };
          case "session/prompt": {
            if (params.prompt?.[0]?.text === "No tool") {
              await update(updateText("agent_message_chunk", "ok"));
              saved = true;
              return { stopReason: "end_turn" };
            }
            if (params.prompt?.[0]?.text === "Wait for cancel") {
              await update(updateText("agent_message_chunk", "Waiting"));
              await cancelled.promise;
              cancelled = Promise.withResolvers<void>();
              return { stopReason: "cancelled" };
            }
            await update(updateText("agent_message_chunk", "Fixture"));
            await update({
              sessionUpdate: "tool_call",
              title: "Read fixture",
              toolCallId: "tool-1",
              status: "in_progress",
            });
            const reply = await peer.call("session/request_permission", {
              sessionId,
              toolCall: { toolCallId: "tool-1", title: "Read fixture" },
              options: [
                {
                  optionId: "one",
                  name: "Use regular scope",
                  kind: "allow_once",
                },
                {
                  optionId: "two",
                  name: "Use narrow scope",
                  kind: "allow_once",
                },
              ],
            });
            replies.push(reply);
            await update({
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-1",
              status: "completed",
            });
            await update(updateText("agent_message_chunk", " end"));
            saved = true;
            return { stopReason: "end_turn" };
          }
          default:
            throw new AcpError(-32601);
        }
      },
      notification(method) {
        if (method === "session/cancel") cancelled.resolve();
      },
    });
    call.signal.addEventListener("abort", function stop() {
      void peer.close();
    }, { once: true });
    return Promise.resolve({
      handle: String(++started),
      stdin: client.writable,
      stdout: server.readable,
      stderr: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
    });
  }
  return { pipe, methods, replies, configCalls };
}

function fixture(peer: ReturnType<typeof fake>) {
  const ingress = new TranscriptPublication({
    replayops: 128,
    replaybytes: 64 * 1024,
  });
  const states: string[] = [], events: ContentOp[] = [];
  let arrival = Promise.withResolvers<void>();
  const sink: HarnessSink = {
    connection(state) {
      states.push(state);
    },
    content(_id, op) {
      events.push(op);
      arrival.resolve();
    },
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    bootstrapComplete() {},
    invalidate() {},
  };
  ingress.bind(sink.content);
  function unexpectedProcessCall(): Promise<never> {
    return Promise.reject(new Error("Unexpected fake process operation"));
  }
  const process: Process = {
    run: unexpectedProcessCall,
    spawn: unexpectedProcessCall,
    adopt: unexpectedProcessCall,
    state: unexpectedProcessCall,
    signal: unexpectedProcessCall,
    output: unexpectedProcessCall,
    owned: unexpectedProcessCall,
    env: unexpectedProcessCall,
    pipe: peer.pipe,
    which({ name }) {
      return Promise.resolve({ path: `/guest/bin/${name}` });
    },
  };
  const adapter = hostContractAdapter({
    adapter(report) {
      return new AntigravityAdapter({
        instanceID: "fake" as InstanceID,
        report,
        log() {},
        clock: {
          now() {
            return { now: 100 };
          },
        },
      }, 2000);
    },
    registration,
    environment: {
      id: "fake",
      epoch: 1,
      facets: { home: { path: home }, process },
    },
    settings: {},
    sink,
    publication: ingress,
    bridgeDeps: {
      now() {
        return 100;
      },
      diagnostic() {},
    },
  });
  async function observe(predicate: (op: ContentOp) => boolean) {
    while (!events.some(predicate)) {
      await arrival.promise;
      arrival = Promise.withResolvers<void>();
    }
  }
  return { adapter, sink, events, states, observe };
}

Deno.test("ACP adapter creates, lists, streams, accepts the chosen permission and reopens native history", async () => {
  const peer = fake(), f = fixture(peer);
  const { core } = f.adapter;
  await core.start(f.sink);
  try {
    assertEquals(f.states, ["connecting", "connected"]);
    const session = await core.createSession({ directory });
    assertEquals(session.id, id);
    assertEquals(
      (await core.listSessions({ directory })).items.map((row) => row.id),
      [id],
    );
    assertEquals(await core.identities([id, "opcv2-other"]), [{
      id,
      directory,
    }]);
    assertEquals(
      (await f.adapter.capabilities.models!.listModels(id)).default?.model,
      "fixture-base",
    );
    assertEquals(
      (await f.adapter.capabilities.agents!.listAgents(id))[0].id,
      "ode",
    );
    core.subscriptions(id, 1);
    const call = f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "message",
      parts: [{ kind: "text", text: "Use the fixture tool" }],
    });
    await f.observe((op) => op.op === "permission.upsert");
    const [request] = await f.adapter.capabilities.permissions!.listPermissions(
      id,
    );
    assertEquals(request.options.map((option) => option.id), ["one", "two"]);
    await assertRejects(() =>
      f.adapter.capabilities.permissions!.replyPermission({
        sessionID: id,
        requestID: request.id,
        optionId: "wrong",
      })
    );
    await f.adapter.capabilities.permissions!.replyPermission({
      sessionID: id,
      requestID: request.id,
      optionId: "two",
    });
    assertEquals(await call, { messageID: "message", state: "started" });
    assertEquals(peer.replies, [permissionResponse("two")]);
    assert(
      f.events.some((op) =>
        op.op === "part.upsert" && op.part.kind === "tool" &&
        op.part.call.status === "completed"
      ),
    );
  } finally {
    await core.stop();
  }
  const reopened = fixture(peer);
  await reopened.adapter.core.start(reopened.sink);
  try {
    const page = await reopened.adapter.core.listMessages(id, {});
    assertEquals(page.items.map((item) => item.role), ["user", "assistant"]);
    assertEquals(
      reopened.events.filter((item) => item.op === "message.upsert"),
      [],
    );
    const pending = reopened.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      parts: [{ kind: "text", text: "Wait for cancel" }],
    });
    reopened.adapter.core.subscriptions(id, 1);
    await reopened.observe((op) =>
      op.op === "message.upsert" && op.message.role === "assistant"
    );
    await reopened.adapter.capabilities.prompt!.abort(id);
    await pending;
    assert(peer.methods.includes("session/load"));
    assert(peer.methods.includes("session/resume"));
    assert(
      reopened.events.some((op) =>
        op.op === "message.upsert" && op.message.role === "assistant" &&
        op.message.interrupted
      ),
    );
  } finally {
    await reopened.adapter.core.stop();
  }
});

Deno.test("ACP signed-out listing and creation fail without disconnecting the adapter", async () => {
  const f = fixture(fake(true)), { core } = f.adapter;
  await core.start(f.sink);
  try {
    for (
      const read of [
        () => core.listSessions({ directory }),
        () => core.createSession({ directory }),
      ]
    ) {
      const error = await assertRejects(async () => {
        await read();
      }, OperationFailure);
      assertEquals(error.code, "provider-auth");
      assertEquals(error.outcome, "rejected");
      assertEquals(error.cause, undefined);
      assertEquals(JSON.stringify(error).includes("ProviderAuthError"), false);
      assertEquals(
        error.facts?.reason,
        "Sign in to Antigravity in Settings > Providers",
      );
    }
    assertEquals(f.states, ["connecting", "connected"]);
  } finally {
    await core.stop();
  }
});

Deno.test("content and tool mapping preserve native text, media and partial status", () => {
  const image = {
    kind: "file",
    source: "upload",
    name: "a",
    mime: "image/png",
    dataBase64: "eA==",
  } as const;
  assertEquals(promptBlocks([{ kind: "text", text: "hello" }, image], true), [
    { type: "text", text: "hello" },
    { type: "image", mimeType: "image/png", data: "eA==" },
  ]);
  assertThrows(() => promptBlocks([image], false));
  const first = toolUpdate({
    toolCallId: "call",
    title: "Read",
    status: "in_progress",
  });
  assertEquals(first?.status, "running");
  const last = toolUpdate({
    toolCallId: "call",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "done" } }],
  }, first);
  assertEquals([last?.title, last?.status, last?.output], [
    "Read",
    "completed",
    "done",
  ]);
});

Deno.test("ACP adapter honors selectionEdits and skips unedited composer fields", async () => {
  const peer = fake(false, { extraModels: ["fixture-next"] });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.core.createSession({ directory });
    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-unedited",
      agent: "stale-agent",
      model: { provider: "antigravity", model: "fixture-next" },
      selectionEdits: [],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(peer.configCalls, []);

    await f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "msg-edited",
      agent: "stale-agent",
      model: { provider: "antigravity", model: "fixture-next" },
      selectionEdits: ["model"],
      parts: [{ kind: "text", text: "No tool" }],
    });
    assertEquals(peer.configCalls, [
      { configId: "selected-model", value: "fixture-next" },
    ]);
  } finally {
    await f.adapter.core.stop();
  }
});
