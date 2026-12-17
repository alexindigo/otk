// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type {
  Call,
  InstanceID,
  PipeInput,
  Process,
  Storage,
} from "@otk/contract";
import {
  type ContentOp,
  type HarnessSink,
  hostContractAdapter,
  OperationFailure,
  TranscriptPublication,
} from "../../../tests/support/contract-host.ts";
import { AcpError, AcpPeer } from "../rpc.ts";
import { AntigravityAdapter, registration } from "../adapter.ts";
import {
  configCatalog,
  configCatalogEqual,
  directoryAgentCatalog,
  mergeConfigCatalog,
  parseConfigCatalog,
  serializeConfigCatalog,
} from "../catalogs.ts";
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
  options: { persistOnPrompt?: boolean; extraModels?: string[] } = {},
) {
  let created = false;
  let saved = false;
  let authOut = signedOut;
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
        if (authOut) throw new AcpError(-32000);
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
              sessions: (options.persistOnPrompt ? saved : created)
                ? [{ sessionId, cwd: directory, title: "Fixture" }]
                : [],
            };
          case "session/load":
            if (options.persistOnPrompt && !saved) throw new AcpError(-32002);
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
  return {
    pipe,
    methods,
    replies,
    configCalls,
    pipes() {
      return started;
    },
    setSaved(value: boolean) {
      saved = value;
    },
    setSignedOut(value: boolean) {
      authOut = value;
    },
  };
}

function memoryStorage(initial = new Map<string, unknown>()): {
  storage: Storage;
  entries: Map<string, unknown>;
} {
  const entries = new Map(initial);
  const storage: Storage = {
    get({ key }) {
      return Promise.resolve({ value: entries.get(key) });
    },
    put({ key, value }) {
      entries.set(key, structuredClone(value));
      return Promise.resolve({});
    },
    delete({ key }) {
      entries.delete(key);
      return Promise.resolve({});
    },
    scan({ prefix }) {
      const items = [...entries.entries()]
        .filter(([key]) => !prefix || key.startsWith(prefix))
        .map(([key, value]) => ({ key, value }));
      return Promise.resolve({ items });
    },
    batch({ writes }) {
      for (const write of writes) {
        if (write.kind === "put") {
          entries.set(write.key, structuredClone(write.value));
        } else entries.delete(write.key);
      }
      return Promise.resolve({});
    },
  };
  return { storage, entries };
}

function fixture(peer: ReturnType<typeof fake>, storage?: Storage) {
  const ingress = new TranscriptPublication({
    replayops: 128,
    replaybytes: 64 * 1024,
  });
  const states: string[] = [], events: ContentOp[] = [], upserts: string[] = [];
  const problems: Array<{ code: string; text: string } | undefined> = [];
  const errors: Array<{ code: string; message: string }> = [];
  let arrival = Promise.withResolvers<void>();
  const sink: HarnessSink = {
    connection(state, problem) {
      states.push(state);
      problems.push(problem);
    },
    error(value) {
      errors.push(value);
    },
    content(_id, op) {
      events.push(op);
      arrival.resolve();
    },
    indexReset() {},
    indexUpsert(meta) {
      upserts.push(meta.id);
      arrival.resolve();
    },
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
        ...(storage ? { storage } : {}),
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
  async function waitFor(predicate: () => boolean) {
    while (!predicate()) {
      await arrival.promise;
      arrival = Promise.withResolvers<void>();
    }
  }
  return {
    adapter,
    sink,
    events,
    upserts,
    states,
    problems,
    errors,
    observe,
    waitFor,
  };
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

Deno.test("ACP signed-out adapter reports unavailable quietly instead of failing session lists and recovers on sign-in", async () => {
  const peer = fake(true), f = fixture(peer), { core } = f.adapter;
  await core.start(f.sink);
  try {
    assertEquals(f.states, ["connecting", "unavailable"]);
    assertEquals(f.problems, [undefined, {
      code: "provider-auth",
      text: "Sign in to Antigravity in Settings > Providers",
    }]);
    assertEquals(f.errors, []);

    const listed = await core.listSessions({ directory });
    assertEquals(listed.items, []);
    assertEquals(listed.older, null);
    assertEquals(await core.identities([id]), []);
    assertEquals(f.states, ["connecting", "unavailable"]);
    assertEquals(f.errors, []);

    const error = await assertRejects(
      () => core.createSession({ directory }),
      OperationFailure,
    );
    assertEquals(error.code, "provider-auth");
    assertEquals(error.outcome, "rejected");
    assertEquals(error.cause, undefined);
    assertEquals(JSON.stringify(error).includes("ProviderAuthError"), false);
    assertEquals(
      error.facts?.reason,
      "Sign in to Antigravity in Settings > Providers",
    );
    assertEquals(f.states, ["connecting", "unavailable"]);

    // Once signed in, the next session list transitions cleanly back to connected.
    peer.setSignedOut(false);
    assertEquals((await core.listSessions({ directory })).items, []);
    assertEquals(f.states, ["connecting", "unavailable", "connected"]);
    assertEquals(f.problems.at(-1), undefined);
    const created = await core.createSession({ directory });
    assertEquals(created.id, id);
    assertEquals(
      (await core.listSessions({ directory })).items.map((row) => row.id),
      [id],
    );

    // Mid-session auth expiry transitions quietly back to unavailable on listing.
    peer.setSignedOut(true);
    assertEquals((await core.listSessions({ directory })).items, []);
    assertEquals(f.states, [
      "connecting",
      "unavailable",
      "connected",
      "unavailable",
    ]);
    assertEquals(f.problems.at(-1), {
      code: "provider-auth",
      text: "Sign in to Antigravity in Settings > Providers",
    });
    assertEquals(f.errors, []);
  } finally {
    await core.stop();
  }
});

Deno.test("ACP adapter serves identity, list entry, and empty history for fresh unpersisted sessions until first turn persists", async () => {
  const peer = fake(false, { persistOnPrompt: true }),
    f = fixture(peer),
    { core } = f.adapter;
  await core.start(f.sink);
  try {
    const created = await core.createSession({ directory });
    assertEquals(created.id, id);

    // Before first turn persists, session/list omits the session and session/load returns -32002.
    assertEquals(await core.identities([id, "opcv2-other"]), [{
      id,
      directory,
    }]);
    assertEquals(
      (await core.listSessions({ directory })).items.map((row) => row.id),
      [id],
    );
    assertEquals(
      (await core.listSessions({ directory: "/guest/other" })).items,
      [],
    );

    // Fresh empty session must return empty history without spawning a second ACP peer or session/load.
    const emptyPage = await core.listMessages(id, {});
    assertEquals(emptyPage.items, []);
    assertEquals(peer.methods.includes("session/load"), false);
    assertEquals(peer.pipes(), 1);

    // Holding a fresh session must snapshot empty history without spawning a second ACP peer.
    const upsertsBeforeHold = f.upserts.length;
    core.subscriptions(id, 1);
    await f.waitFor(() => f.upserts.length > upsertsBeforeHold);
    assertEquals(f.errors, []);
    assertEquals(peer.methods.includes("session/load"), false);
    assertEquals(peer.pipes(), 1);

    // Starting a prompt clears fresh; while the first turn is still unpersisted (-32002),
    // listMessages returns [] instead of failing the live session.
    const call = f.adapter.capabilities.prompt!.prompt({
      sessionID: id,
      mode: "normal",
      messageID: "first-turn",
      parts: [{ kind: "text", text: "Use the fixture tool" }],
    });
    await f.observe((op) => op.op === "permission.upsert");
    const midTurnPage = await core.listMessages(id, {});
    assertEquals(midTurnPage.items, []);
    assertEquals(peer.methods.includes("session/load"), true);

    const [request] = await f.adapter.capabilities.permissions!.listPermissions(
      id,
    );
    await f.adapter.capabilities.permissions!.replyPermission({
      sessionID: id,
      requestID: request.id,
      optionId: "one",
    });
    assertEquals(await call, { messageID: "first-turn", state: "started" });

    // Once the turn persists, session/list returns it once (no duplicate) and session/load replays history.
    assertEquals(
      (await core.listSessions({ directory })).items.map((row) => row.id),
      [id],
    );
    const persistedPage = await core.listMessages(id, {});
    assertEquals(
      persistedPage.items.map((item) => item.role),
      ["user", "assistant"],
    );

    // After persistence was confirmed, a later -32002 indicates a genuinely missing session and must reject.
    peer.setSaved(false);
    await assertRejects(
      () => core.listMessages(id, {}),
      OperationFailure,
    );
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

Deno.test("ACP directory catalog helpers merge, serialize, parse, compare, and mark primary modes", () => {
  const full = configCatalog({ configOptions: nativeConfig });
  assertEquals(directoryAgentCatalog(full), [{
    id: "ode",
    name: "Ode",
    description: undefined,
    primary: true,
    mention: false,
  }]);
  const modelOnly = configCatalog({ configOptions: [nativeConfig[0]] });
  const modeOnly = configCatalog({ configOptions: [nativeConfig[1]] });
  const merged = mergeConfigCatalog(modelOnly, modeOnly);
  assert(configCatalogEqual(merged, full));
  const roundTripped = parseConfigCatalog(serializeConfigCatalog(merged));
  assert(configCatalogEqual(roundTripped, full));
  assertEquals(parseConfigCatalog(null), undefined);
  assertEquals(
    parseConfigCatalog({ model: { configId: "x", values: [] } }),
    undefined,
  );
});

Deno.test("ACP catalogs.directory serves cached configOptions from storage without session/new probes and retains capability across updates", async () => {
  const store = memoryStorage();
  const peer = fake();
  const first = fixture(peer, store.storage);
  await first.adapter.core.start(first.sink);
  const controller = new AbortController();
  const updates: unknown[] = [];
  try {
    const catalogs = first.adapter.capabilities.catalogs;
    assert(catalogs, "Expected hosted directory catalogs capability");
    const initial = await catalogs.watch(
      directory,
      (value) => updates.push(value),
      controller.signal,
    );
    await catalogs.demand(
      directory,
      { kinds: ["models", "agents"], intent: "consumer" },
      controller.signal,
    );
    await catalogs.refresh(directory, controller.signal, ["models"]);
    assertEquals(peer.methods.includes("session/new"), false);
    assertEquals(initial.values.models?.state, "ready");
    assertEquals(initial.values.models?.value?.providers, []);
    assertEquals(initial.values.agents?.state, "ready");
    assertEquals(initial.values.agents?.value, []);

    // Creating a real session observes configOptions, updates watched catalogs, persists to storage, and retains catalogs.directory.
    await first.adapter.core.createSession({ directory });
    assertEquals(
      peer.methods.filter((method) => method === "session/new").length,
      1,
    );
    assert(
      first.adapter.capabilities.catalogs,
      "catalogs.directory retained after status.capabilities update",
    );
    await first.adapter.capabilities.catalogs.refresh(
      directory,
      controller.signal,
      ["models", "agents"],
    );
    const afterCreate = await first.adapter.capabilities.catalogs.watch(
      directory,
      () => {},
      controller.signal,
    );
    assertEquals(afterCreate.values.models?.state, "ready");
    assertEquals(
      afterCreate.values.models?.value?.providers[0]?.models.map((m) => m.id),
      ["fixture-base"],
    );
    assertEquals(afterCreate.values.agents?.state, "ready");
    assertEquals(
      afterCreate.values.agents?.value?.map((a) => ({
        id: a.id,
        primary: a.primary,
      })),
      [{ id: "ode", primary: true }],
    );
    assert(store.entries.size > 0, "Expected catalog saved to Context.storage");
  } finally {
    controller.abort();
    await first.adapter.core.stop();
  }

  // Fresh adapter instance hydrates persisted catalog from Context.storage with zero session/new calls.
  const secondPeer = fake();
  const second = fixture(secondPeer, store.storage);
  await second.adapter.core.start(second.sink);
  const secondController = new AbortController();
  try {
    const hydrated = await second.adapter.capabilities.catalogs!.watch(
      directory,
      () => {},
      secondController.signal,
    );
    assertEquals(secondPeer.methods.includes("session/new"), false);
    assertEquals(hydrated.values.models?.state, "ready");
    assertEquals(
      hydrated.values.models?.value?.providers[0]?.models.map((m) => m.id),
      ["fixture-base"],
    );
    assertEquals(hydrated.values.agents?.value?.[0]?.primary, true);
  } finally {
    secondController.abort();
    await second.adapter.core.stop();
  }
});

Deno.test("ACP catalogs.directory reports quiet unavailable when signed out and transitions to ready on sign-in", async () => {
  const peer = fake(true);
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  const controller = new AbortController();
  try {
    const signedOut = await f.adapter.capabilities.catalogs!.watch(
      directory,
      () => {},
      controller.signal,
    );
    assertEquals(signedOut.values.models?.state, "unavailable");
    assertEquals(signedOut.values.models?.failure, undefined);
    assertEquals(signedOut.values.agents?.state, "unavailable");
    assertEquals(signedOut.values.agents?.failure, undefined);
    assertEquals(f.errors, []);
    assertEquals(peer.methods.includes("session/new"), false);

    peer.setSignedOut(false);
    await f.adapter.core.listSessions({ directory });
    const signedIn = await f.adapter.capabilities.catalogs!.watch(
      directory,
      () => {},
      controller.signal,
    );
    assertEquals(signedIn.values.models?.state, "ready");
    assertEquals(signedIn.values.agents?.state, "ready");
    assertEquals(f.errors, []);
  } finally {
    controller.abort();
    await f.adapter.core.stop();
  }
});

Deno.test("ACP adapter honors selectionEdits and skips unedited composer fields", async () => {
  const peer = fake(false, { extraModels: ["fixture-next"] });
  const f = fixture(peer);
  await f.adapter.core.start(f.sink);
  try {
    await f.adapter.core.createSession({ directory });
    // Full composer payload with selectionEdits: [] never calls session/set_config_option,
    // even when stale/different values are carried in selection.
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

    // Explicit model edit calls session/set_config_option for model only.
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
