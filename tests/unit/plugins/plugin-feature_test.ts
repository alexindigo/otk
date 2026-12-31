// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { parseJson } from "@otk/json";
import {
  type ContentSession,
  entityKey,
  type EntityState,
  type IndexMetadata,
  type LedgerState,
  type MessagePage,
  type PluginControlReceipt,
  type ReceiptData,
  type ServerFrame,
} from "@otk/protocol";
import {
  OtkDb,
  pluginPolicyMigrations,
  pluginStorageMigrations,
  promptLedgerMigrations,
  PromptLedgerStore,
  SessionOwners,
  sessionOwnersMigrations,
  type StoreWrite,
} from "@otk/store";
import { InstanceRegistry } from "../../../core/instances.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import {
  pluginControlReceipt,
  PluginFeature,
  pluginIdentity,
  pluginPolicyReceipt,
} from "../../../core/plugins/feature.ts";
import { PluginCatalog } from "../../../core/plugins/catalog.ts";
import type {
  PluginAuthority,
  PluginWorker,
} from "../../../core/plugins/host.ts";
import type { HostMessage } from "../../../core/plugins/rpc.ts";
import { pluginNamespace } from "../../../core/plugins/worker-actions.ts";
import {
  PluginCatalogSource,
  PluginControlSource,
} from "../../../core/plugins/sources.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { PromptLedger } from "../../../core/features/prompt-ledger/ledger.ts";
import type { SessionEntityListener } from "../../../core/features/inbox.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import type { RequestExecution } from "../../../core/requests/types.ts";
import { stub } from "../core/rpc_test.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import { writePlugin } from "./fixtures.ts";
import { fixturePage } from "../../support/message-pages.ts";

const sessionID = "tstv1-parent";
const counts = { blocked: 0, working: 0, finished: 0, unseen: 0 };
function entity(terminal = 10): EntityState {
  return {
    id: sessionID,
    kind: "session",
    state: "finished",
    previous: "working",
    counts,
    terminal,
    outcome: "succeeded",
    terminalOrigin: "live",
    evidence: {
      work: false,
      permissions: 0,
      nativePendingPermissions: 0,
      questions: 0,
      descendants: { ...counts, activeWork: 0, pendingInputs: 0 },
      settlement: {
        id: terminal,
        outcome: "succeeded",
        live: true,
        unseen: true,
      },
    },
  };
}
function metadata(fields: Partial<IndexMetadata> = {}): IndexMetadata {
  return {
    id: sessionID,
    directory: "/authoritative",
    projectID: "p",
    title: "Test",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 1,
    activityAuthority: "current",
    activity: { terminal: 10 },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...fields,
  };
}
class FakeWorker extends EventTarget implements PluginWorker {
  onmessage: Worker["onmessage"] = null;
  onerror: Worker["onerror"] = null;
  onmessageerror: Worker["onmessageerror"] = null;
  messages: HostMessage[] = [];
  terminated = false;
  send(data: unknown): void {
    this.onmessage?.(new MessageEvent("message", { data }));
  }
  postMessage(message: HostMessage): void {
    this.messages.push(message);
    queueMicrotask(() => {
      if (message.type === "init") this.send({ type: "ready" });
      if (message.type === "event") {
        this.send({ type: "done", id: message.id, ok: true });
      }
      if (message.type === "deactivate") this.send({ type: "deactivated" });
    });
  }
  terminate(): void {
    this.terminated = true;
  }
}
function input(on: boolean) {
  return {
    source: "builtin" as const,
    pluginId: "example",
    controlId: "watch",
    sessionID,
    on,
  };
}
async function fixture(user = false, autoStart = true) {
  const root = await tempDir("plugin-feature-");
  const builtin = join(root, "builtin"), state = join(root, "state");
  await writePlugin(builtin);
  if (user) await writePlugin(join(state, "plugins"));
  const db = new OtkDb(join(root, "db"), [
    pluginPolicyMigrations,
    pluginStorageMigrations,
    promptLedgerMigrations,
    sessionOwnersMigrations,
  ], { busyms: 1000, backgroundCheckpoint: false });
  const native = stub({
    prompt: {
      prompt: () => Promise.resolve(),
      abort: () => Promise.resolve(),
    },
  });
  Object.assign(native.core, { supportsSettlement: true });
  let session: ContentSession = {
    id: sessionID,
    directory: "/authoritative",
    projectID: "p",
    title: "Test",
    archived: false,
    time: { created: 1, updated: 1 },
    selection: {
      agent: "plan",
      model: { provider: "p", model: "m" },
      variant: "high",
    },
  };
  native.core.getSession = () => Promise.resolve(session);
  const index = new IndexStore();
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  index.bindProjectOwners(ownership, "host");
  const rpc = new RpcRegistry(
    native,
    db,
    undefined,
    (id) => index.getMetadata(id),
  );
  rpc.bindSessions(instances, ownership);
  index.upsertMetadata(metadata());
  const ledger = new PromptLedger(rpc, index, () => {});
  const entities = new Map<string, EntityState>([[
    entityKey("session", sessionID),
    entity(),
  ]]);
  let listener: SessionEntityListener | undefined;
  const workers: FakeWorker[] = [];
  const diagnostics: string[] = [];
  const feature = new PluginFeature({
    statePath: state,
    rpc,
    index,
    ledger,
    catalog: new PluginCatalog(state, builtin),
    inbox: {
      states: { get: (key) => entities.get(key) },
      observeEntities(receive) {
        listener = receive;
        return () => {
          listener = undefined;
        };
      },
    },
    host: {
      probe: () =>
        Promise.resolve({ allowed: true, positive: true, denied: true }),
      workerFactory: () => {
        const worker = new FakeWorker();
        workers.push(worker);
        return worker;
      },
    },
    now: () => 123,
    diagnostic: (error) => diagnostics.push(String(error)),
  });
  let authority: PluginAuthority | undefined;
  const reconcile = feature.host.options.reconcile!;
  feature.host.options.reconcile = (current) => {
    authority = current;
    return reconcile(current);
  };
  if (autoStart) {
    await feature.start();
    await feature.bridge.idle();
  }
  async function toggle(
    on: boolean,
    expectedRevision?: number,
  ): Promise<PluginControlReceipt> {
    return await rpc.dispatch("plugins.control.set", {
      ...input(on),
      expectedRevision,
    }) as PluginControlReceipt;
  }
  async function settle(terminal = 11) {
    const value = entity(terminal);
    index.upsertMetadata(metadata({ activity: { terminal } }));
    entities.set(entityKey("session", sessionID), value);
    listener?.([value], []);
    await feature.bridge.idle();
    const message = workers.flatMap((worker) => worker.messages).filter((
      message,
    ) => message.type === "event" && message.hook === "session.settled").at(-1);
    assert(
      message?.type === "event",
      JSON.stringify({
        recent: feature.bridge.recentOccurrences(sessionID),
        metadata: index.getMetadata(sessionID),
        controls: feature.policy.controls(sessionID),
        authority: authority &&
          {
            source: authority.source,
            pluginId: authority.pluginId,
            current: authority.current(),
          },
        diagnostics,
        statuses: feature.host.statuses(),
        events: workers.flatMap((worker) => worker.messages).filter((message) =>
          message.type === "event"
        ),
      }),
    );
    return (message.payload as { occurrenceToken: string }).occurrenceToken;
  }
  return {
    db,
    native,
    index,
    rpc,
    feature,
    workers,
    entities,
    authority: () => {
      assert(authority);
      return authority;
    },
    session(value: ContentSession) {
      session = value;
    },
    getSession: () => session,
    remove(permanent = true) {
      listener?.([], [{ id: sessionID, permanent }]);
    },
    toggle,
    settle,
    state,
    store: new PromptLedgerStore<LedgerState>(db),
    async [Symbol.asyncDispose]() {
      await feature.close();
      ledger.close();
      await db.close();
    },
  };
}

test("startup publishes discovered catalog before the sandbox probe completes", async () => {
  await using f = await fixture(false, false);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<{
    allowed: boolean;
    positive: boolean;
    denied: boolean;
  }>();
  f.feature.options.host!.probe = function heldProbe() {
    entered.resolve();
    return release.promise;
  };
  const frames: ServerFrame[] = [];
  const detach = f.feature.catalogSource.listen((frame) => frames.push(frame));
  const starting = f.feature.start();
  try {
    await bounded("sandbox probe entered", entered.promise);
    const snapshot = f.feature.snapshotCatalog();
    assertEquals(
      snapshot.plugins.map((
        plugin,
      ) => [plugin.pluginId, plugin.name, plugin.status]),
      [
        ["example", "Example", "starting"],
      ],
    );
    assertEquals(snapshot.userPluginsAllowed, false);
    assert(
      frames.some((frame) =>
        frame.t === "plugins.snapshot" &&
        frame.plugins[0]?.pluginId === "example"
      ),
    );
    assertEquals(f.workers.length, 0);
    const list = await f.rpc.dispatch("plugins.list", {}) as typeof snapshot;
    assertEquals(list.plugins[0].name, "Example");
  } finally {
    release.resolve({ allowed: true, positive: true, denied: true });
    await starting;
    detach();
  }
  assertEquals(f.feature.snapshotCatalog().plugins[0].status, "ready");
});

test("PluginFeature owns global catalog and per-socket synchronous exact-view controls", async () => {
  await using f = await fixture();
  assert(f.rpc.capabilities.has("plugins"));
  const list = await f.rpc.dispatch("plugins.list", {}) as ReturnType<
    PluginFeature["snapshotCatalog"]
  >;
  assertEquals(list.plugins[0].name, "Example");
  assertEquals(list.plugins[0].enabled, true);
  assertEquals(list.plugins[0].status, "ready");
  let selected: string | undefined = sessionID;
  const lease = f.feature.controlSource.open(() => ({
    epoch: 1,
    selected,
    rows: [],
    crumbs: [],
  }));
  const frames: ServerFrame[] = [];
  lease.listen((frame) => frames.push(frame));
  assert(!(lease.snapshot!() instanceof Promise));
  await f.toggle(true);
  assert(
    frames.some((frame) =>
      frame.t === "plugins.controls" && frame.controls[0]?.on
    ),
  );
  selected = "tstv1-child";
  lease.viewChanged?.();
  assertEquals((frames.at(-1) as { sessionID: string }).sessionID, selected);
  selected = undefined;
  lease.viewChanged?.();
  assertEquals(frames.at(-1), {
    t: "plugins.controls",
    sessionID: null,
    catalogRevision: f.feature.snapshotCatalog().revision,
    controls: [],
  });
  await lease.close?.();
  const length = frames.length;
  f.feature.controlSource.publish();
  assertEquals(frames.length, length);
});
test("control set atomically captures baseline and increments revision; stale CAS and unsupported roots refuse", async () => {
  await using f = await fixture();
  const first = await f.toggle(true, 0);
  assertEquals(first.revision, 1);
  assertEquals(f.feature.policy.controls(sessionID)[0].baselineTerminal, 10);
  assertEquals(f.feature.retained(), [sessionID]);
  await assertRejects(() => f.toggle(false, 0));
  assertEquals(f.feature.policy.controls(sessionID)[0].enabled, true);
  assertEquals((await f.toggle(false, 1)).revision, 2);
  assertEquals(f.feature.retained(), []);
  f.index.upsertMetadata(metadata({ parentID: "tstv1-other" }));
  await assertRejects(() => f.toggle(true));
  f.index.upsertMetadata(metadata());
  Object.assign(f.native.core, { supportsSettlement: false });
  await assertRejects(() => f.toggle(true));
  assertEquals(f.feature.controls(sessionID).controls[0].visible, false);
});
test("control and policy receipts share the exact transaction with metadata, and target ordering", async () => {
  await using f = await fixture();
  const prepared = f.rpc.prepare("plugins.control.set", input(true));
  assertEquals(prepared.execution?.ordering, "target");
  let receipt: ReceiptData | undefined;
  const execution = {
    key: { clientID: "client", key: "key", window: "window" },
    signal: new AbortController().signal,
    progress() {},
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
    local<T>(
      write: (tx: StoreWrite) => T,
      encode: (result: T) => ReceiptData,
    ): T {
      return f.db.write((tx) => {
        const result = write(tx);
        assertEquals(f.feature.policy.controls(sessionID)[0].enabled, true);
        receipt = encode(result);
        return result;
      });
    },
  } as RequestExecution;
  await prepared.run(execution);
  assertEquals(receipt?.kind, "plugin-control");
  assertEquals(receipt?.value, { ...input(true), revision: 1 });
  assertEquals(pluginControlReceipt(receipt!.value), receipt!.value);
  assertThrows(() => pluginControlReceipt({ ...input(true), revision: -1 }));
  assertThrows(() =>
    pluginPolicyReceipt({
      source: "user",
      pluginId: "example",
      enabled: "yes",
      revision: 1,
    })
  );
  assertThrows(() =>
    pluginIdentity({ source: "arbitrary", pluginId: "example" })
  );
});
test("commitStopDecision joins record CAS, host-minted effect and preserved-selection ledger admission", async () => {
  await using f = await fixture();
  await f.toggle(true);
  const token = await f.settle();
  const input = {
    sessionID,
    occurrenceToken: token,
    statePatch: { handled: 11 },
    expectedRevision: 0,
    prompt: { text: "Why did you stop?" },
  };
  const result = await f.feature.actions.commit(input, f.authority());
  assert(result.ok && result.messageID);
  assertMatch(result.messageID, /^msg_[a-zA-Z0-9]{20,40}$/);
  const effect = f.feature.policy.effect(
    "builtin",
    "example",
    sessionID,
    "watch:11",
  );
  assertEquals(effect?.messageID, result.messageID);
  const row = f.store.get(sessionID, result.messageID)!;
  assertEquals(row.origin?.pluginId, "example");
  const payload = parseJson<Record<string, unknown>>(f.store.readPayload(row));
  assertEquals(payload.selectionEdits, []);
  assertEquals(payload.agent, "plan");
  assertEquals(payload.variant, "high");
  assertEquals(f.feature.actions.record(f.authority(), sessionID), {
    value: { handled: 11 },
    revision: 1,
  });
  const duplicate = await f.feature.actions.commit(input, f.authority());
  assertEquals(duplicate, result);
  assertEquals(f.store.live(sessionID).length, 1);
  await f.toggle(false);
  assertEquals(
    f.store.get(sessionID, result.messageID)!.state.phase,
    "withdrawn",
  );
  assertEquals(f.store.get(sessionID, result.messageID)!.payloadRef, null);
  assertEquals(
    f.feature.policy.effect("builtin", "example", sessionID, "watch:11")?.state,
    "withdrawn",
  );
});
test("partial native selections fill only missing fields and keep variants with their model", async () => {
  const latest = {
    agent: "previous",
    model: { provider: "old", model: "old" },
    variant: "old-variant",
  };
  for (
    const selection of [
      { agent: "current" },
      { model: { provider: "new", model: "new" }, variant: "current-variant" },
      { model: { provider: "new", model: "new" } },
      {},
    ]
  ) {
    await using f = await fixture();
    f.session({ ...f.getSession(), selection });
    f.native.core.listMessages = () =>
      Promise.resolve(fixturePage(sessionID, [{
        id: "human",
        sessionID,
        role: "user",
        parts: [],
        time: { created: 1 },
        ...latest,
      }]));
    await f.toggle(true);
    const occurrenceToken = await f.settle();
    const result = await f.feature.actions.commit({
      sessionID,
      occurrenceToken,
      statePatch: {},
      expectedRevision: 0,
      prompt: { text: "Continue" },
    }, f.authority());
    assert(result.ok && result.messageID);
    const row = f.store.get(sessionID, result.messageID)!;
    const payload = parseJson<Record<string, unknown>>(
      f.store.readPayload(row),
    );
    assertEquals(payload.agent, selection.agent ?? latest.agent);
    assertEquals(payload.model, selection.model ?? latest.model);
    assertEquals(
      payload.variant,
      selection.model ? selection.variant : latest.variant,
    );
  }
});
test("failed admission rolls back state CAS and effect; control Off fences tokens", async () => {
  await using f = await fixture();
  await f.toggle(true);
  const token = await f.settle();
  f.session({
    ...f.getSession(),
    revert: { boundaryID: "msg_prior", messageIDs: [], files: [] },
  });
  const input = {
    sessionID,
    occurrenceToken: token,
    statePatch: { handled: 11 },
    expectedRevision: 0,
    prompt: { text: "Why?" },
  };
  const refused = await f.feature.actions.commit(input, f.authority());
  assertEquals(refused.ok, false);
  assertEquals(f.feature.actions.record(f.authority(), sessionID), null);
  assertEquals(
    f.feature.policy.latestEffect("builtin", "example", sessionID),
    undefined,
  );
  await f.toggle(false);
  const stale = await f.feature.actions.commit(
    { ...input, prompt: undefined },
    f.authority(),
  );
  assertEquals(stale.ok ? undefined : stale.code, "stale");
});

test("partial selections prefer out-of-page prompt context before item history", async () => {
  for (
    const selection of [{}, { agent: "current" }, {
      model: { provider: "current", model: "current" },
      variant: "current-variant",
    }]
  ) {
    await using f = await fixture();
    const prompt = {
      id: "outside-page",
      agent: "prompt-agent",
      model: { provider: "prompt", model: "prompt" },
      variant: "prompt-variant",
    };
    f.session({ ...f.getSession(), selection });
    f.native.core.listMessages = () =>
      Promise.resolve({
        ...fixturePage(sessionID, [{
          id: "older",
          sessionID,
          role: "user",
          parts: [],
          time: { created: 1 },
          agent: "old-agent",
          model: { provider: "old", model: "old" },
          variant: "old-variant",
        }]),
        prompt,
      });
    await f.toggle(true);
    const occurrenceToken = await f.settle();
    const result = await f.feature.actions.commit({
      sessionID,
      occurrenceToken,
      statePatch: {},
      expectedRevision: 0,
      prompt: { text: "Continue" },
    }, f.authority());
    assert(result.ok && result.messageID);
    const payload = parseJson<Record<string, unknown>>(
      f.store.readPayload(f.store.get(sessionID, result.messageID)!),
    );
    assertEquals(payload.agent, selection.agent ?? prompt.agent);
    assertEquals(payload.model, selection.model ?? prompt.model);
    assertEquals(
      payload.variant,
      selection.model ? selection.variant : prompt.variant,
    );
  }
});

for (
  const stage of ["uncached-session", "cached-session", "messages"] as const
) {
  test(`selection arriving during ${stage} read refuses the stale decision without replacing the cache`, async () => {
    await using f = await fixture();
    await f.toggle(true);
    const occurrenceToken = await f.settle();
    if (stage !== "uncached-session") {
      f.feature.actions.options.session(sessionID, { ...f.getSession() });
    }
    let replaced = false;
    const cache = f.feature.actions.options.session;
    f.feature.actions.options.session = (id, session) => {
      replaced = true;
      cache(id, session);
    };
    const entered = Promise.withResolvers<void>();
    const sessionRead = Promise.withResolvers<ContentSession>();
    const pageRead = Promise.withResolvers<MessagePage>();
    if (stage === "messages") {
      f.session({ ...f.getSession(), selection: {} });
      f.native.core.listMessages = () => {
        entered.resolve();
        return pageRead.promise;
      };
    } else {
      f.native.core.getSession = () => {
        entered.resolve();
        return sessionRead.promise;
      };
    }
    const committing = f.feature.actions.commit({
      sessionID,
      occurrenceToken,
      statePatch: {},
      expectedRevision: 0,
      prompt: { text: "Continue" },
    }, f.authority());
    try {
      await bounded("selection read entered", entered.promise);
      f.feature.content(sessionID, {
        op: "session.selection",
        selection: {
          agent: "newer",
          model: { provider: "newer", model: "newer" },
        },
      });
    } finally {
      sessionRead.resolve(f.getSession());
      pageRead.resolve(fixturePage(sessionID, []));
    }
    const result = await committing;
    assertEquals(result.ok ? undefined : result.code, "stale");
    assertEquals(f.feature.actions.record(f.authority(), sessionID), null);
    assertEquals(f.store.live(sessionID), []);
    assertEquals(replaced, false);
  });
}

test("in-flight reconciliation cannot recreate session data after permanent removal", async () => {
  await using f = await fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const authority = f.authority();
  const dispatch = f.feature.bridge.options.dispatch;
  let write: unknown;
  f.feature.bridge.options.dispatch = async (owner, hook, payload, id) => {
    if (hook === "session.reconcile") {
      entered.resolve();
      await release.promise;
      assertEquals(
        await f.feature.actions.call("sessionData.get", [id], owner),
        null,
      );
      write = await f.feature.actions.call(
        "sessionData.set",
        [id, { recreated: true }, { expectedRevision: 0 }],
        owner,
      );
    } else await dispatch(owner, hook, payload, id);
  };
  await f.feature.actions.call(
    "sessionData.set",
    [sessionID, { before: true }, { expectedRevision: 0 }],
    authority,
  );
  f.remove(false);
  assertEquals(
    await f.feature.actions.call(
      "sessionData.set",
      [sessionID, { evicted: true }, { expectedRevision: 1 }],
      authority,
    ),
    { ok: true, revision: 2 },
  );
  try {
    await f.toggle(true);
    await bounded("reconciliation entered", entered.promise);
    f.remove();
  } finally {
    release.resolve();
  }
  await f.feature.bridge.idle();
  assertEquals(write, { ok: false, code: "conflict" });
  assertEquals(f.feature.actions.record(authority, sessionID), null);
  assertEquals(f.feature.policy.controls(sessionID), []);
  assertEquals(
    await f.feature.actions.call(
      "sessionData.set",
      [sessionID, {}, { expectedRevision: 0 }],
      authority,
    ),
    { ok: false, code: "conflict" },
  );
});
test("record-only decisions and worker sessionData stay in source-specific namespace with CAS", async () => {
  await using f = await fixture();
  await f.toggle(true);
  const token = await f.settle();
  const authority = f.authority();
  const result = await f.feature.actions.commit({
    sessionID,
    occurrenceToken: token,
    statePatch: { handled: 11 },
    expectedRevision: 0,
  }, authority);
  assertEquals(result, { ok: true, revision: 1 });
  const conflict = await f.feature.actions.commit({
    sessionID,
    occurrenceToken: token,
    statePatch: { handled: 12 },
    expectedRevision: 0,
  }, authority);
  assertEquals(conflict.ok ? undefined : conflict.code, "conflict");
  assertEquals(
    await f.feature.actions.call("sessionData.get", [sessionID], authority),
    { value: { handled: 11 }, revision: 1 },
  );
  assertEquals(
    await f.feature.actions.call("sessionData.set", [
      sessionID,
      { handled: 12 },
      { expectedRevision: 1 },
    ], authority),
    { ok: true, revision: 2 },
  );
  assertEquals(pluginNamespace(authority), "otk-plugin:builtin:example");
  assertEquals(
    f.feature.policy.latestEffect("builtin", "example", sessionID),
    undefined,
  );
});
test("user override remains inert until digest-approved, pauses builtin, and disabling restores it", async () => {
  await using f = await fixture(true);
  assertEquals(
    f.feature.snapshotCatalog().plugins.map((
      row,
    ) => [row.source, row.enabled, row.paused]),
    [["builtin", true, false], ["user", false, false]],
  );
  const policy = await f.rpc.dispatch("plugins.setEnabled", {
    source: "user",
    pluginId: "example",
    enabled: true,
  });
  assertEquals(pluginPolicyReceipt(policy).revision, 1);
  assertMatch(
    f.feature.policy.policy("user", "example")!.approvedDigest!,
    /^[a-f0-9]{64}$/,
  );
  assertEquals(f.feature.snapshotCatalog().plugins[0].paused, true);
  assert(f.workers[0].terminated);
  assertEquals(f.feature.host.statuses().map((row) => row.source), ["user"]);
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "user",
    pluginId: "example",
    enabled: false,
  });
  assertEquals(f.feature.host.statuses().map((row) => row.source), ["builtin"]);
  assertEquals(f.feature.snapshotCatalog().plugins[0].paused, false);
});
test("reapproval replaces an enabled user's Worker with the newly approved immutable bytes", async () => {
  await using f = await fixture(true);
  const change = { source: "user", pluginId: "example", enabled: true };
  await f.rpc.dispatch("plugins.setEnabled", change);
  const before = f.feature.policy.policy("user", "example")!.approvedDigest;
  const worker = f.workers.at(-1)!;
  await Deno.writeTextFile(
    join(f.state, "plugins", "example", "service.js"),
    "export function activate() { /* changed */ }",
  );
  await f.rpc.dispatch("plugins.setEnabled", change);
  assert(worker.terminated);
  assert(f.workers.at(-1) !== worker);
  assert(f.feature.policy.policy("user", "example")!.approvedDigest !== before);
  assertEquals(f.feature.host.statuses().map((row) => row.source), ["user"]);
});
test("expired override cannot veto the restored builtin's host-authorized ledger admission", async () => {
  await using f = await fixture(true);
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "user",
    pluginId: "example",
    enabled: true,
  });
  await Deno.writeTextFile(
    join(f.state, "plugins", "example", "service.js"),
    "export function activate() { /* changed */ }",
  );
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "builtin",
    pluginId: "example",
    enabled: true,
  });
  assertEquals(f.feature.host.statuses().map((row) => row.source), ["builtin"]);
  assertEquals(f.feature.snapshotCatalog().plugins[1].approvalExpired, true);
  await f.toggle(true);
  const token = await f.settle();
  const result = await f.feature.actions.commit({
    sessionID,
    occurrenceToken: token,
    statePatch: {},
    expectedRevision: 0,
    prompt: { text: "Why?" },
  }, f.authority());
  assert(result.ok);
});
test("Off during the native selection read re-fences the decision before all writes", async () => {
  await using f = await fixture();
  await f.toggle(true);
  const token = await f.settle();
  const reading = Promise.withResolvers<ContentSession>();
  f.native.core.getSession = () => reading.promise;
  const committing = f.feature.actions.commit({
    sessionID,
    occurrenceToken: token,
    statePatch: { handled: 11 },
    expectedRevision: 0,
    prompt: { text: "Why?" },
  }, f.authority());
  await f.toggle(false);
  reading.resolve(f.getSession());
  const result = await committing;
  assertEquals(result.ok ? undefined : result.code, "stale");
  assertEquals(f.feature.actions.record(f.authority(), sessionID), null);
  assertEquals(
    f.feature.policy.latestEffect("builtin", "example", sessionID),
    undefined,
  );
});
test("disabled builtin stays disabled after its user override is turned Off", async () => {
  await using f = await fixture(true);
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "builtin",
    pluginId: "example",
    enabled: false,
  });
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "user",
    pluginId: "example",
    enabled: true,
  });
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "user",
    pluginId: "example",
    enabled: false,
  });
  assertEquals(f.feature.host.statuses(), []);
  assertEquals(f.feature.snapshotCatalog().plugins[0].enabled, false);
});
test("degraded plugin controls retain saved On state and status without awaiting Worker recovery", async () => {
  await using f = await fixture();
  await f.toggle(true);
  f.workers[0].onerror?.(new ErrorEvent("error", { cancelable: true }));
  const control = f.feature.controls(sessionID).controls[0];
  assertEquals(control.on, true);
  assertEquals(control.visible, true);
  assertEquals(control.status, "degraded");
  assertEquals(f.feature.policy.controls(sessionID)[0].enabled, true);
});
test("saved controls seed retention synchronously on feature restart without an immediate historical ping", async () => {
  await using f = await fixture();
  await f.toggle(true);
  await f.feature.close();
  const rpc = new RpcRegistry(f.native, f.db);
  const ledger = new PromptLedger(rpc, f.index, () => {});
  const replacement = new PluginFeature({ ...f.feature.options, rpc, ledger });
  try {
    assertEquals(replacement.retained(), [sessionID]);
    assertEquals(
      replacement.policy.controls(sessionID)[0].baselineTerminal,
      10,
    );
    const before = f.workers.flatMap((worker) => worker.messages).length;
    await replacement.start();
    await replacement.bridge.idle();
    assertEquals(
      f.workers.flatMap((worker) => worker.messages).slice(before).filter((
        message,
      ) => message.type === "event" && message.hook === "session.settled"),
      [],
    );
    assertEquals(
      f.feature.policy.latestEffect("builtin", "example", sessionID),
      undefined,
    );
  } finally {
    await replacement.close();
    ledger.close();
  }
});
test("catalog and control sources never await workers or publish after disconnect", () => {
  const snapshot = { revision: 1, userPluginsAllowed: false, plugins: [] };
  const catalog = new PluginCatalogSource(() => snapshot);
  assertEquals(catalog.snapshot(), { t: "plugins.snapshot", ...snapshot });
  let published = 0;
  const stop = catalog.listen(() => published++);
  catalog.publish();
  stop();
  catalog.publish();
  assertEquals(published, 1);
  const controls = new PluginControlSource((id) => ({
    t: "plugins.controls",
    sessionID: id,
    catalogRevision: 1,
    controls: [],
  }));
  const lease = controls.open(() => ({
    epoch: 1,
    selected: "temporary-draft",
    rows: [],
    crumbs: [],
  }));
  assertEquals(lease.snapshot!(), {
    t: "plugins.controls",
    sessionID: null,
    catalogRevision: 1,
    controls: [],
  });
  lease.close?.();
});
