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
import { HarnessError } from "@otk/harness";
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
  MAX_RENDER_FILE_BYTES,
  MAX_RENDER_OUTPUT_BYTES,
  panelCallFailure,
  parsePanelCallReceipt,
  pluginControlReceipt,
  PluginFeature,
  pluginIdentity,
  pluginPolicyReceipt,
  resolveFileRenderers,
} from "../../../core/plugins/feature.ts";
import {
  PluginCatalog,
  type PluginEntry,
} from "../../../core/plugins/catalog.ts";
import { validateManifest } from "../../../core/plugins/manifest.ts";
import type {
  PluginAuthority,
  PluginWorker,
} from "../../../core/plugins/host.ts";
import type { HostMessage } from "../../../core/plugins/rpc.ts";
import { pluginNamespace } from "../../../core/plugins/worker-actions.ts";
import {
  PluginCatalogSource,
  PluginControlSource,
  PluginDataSource,
} from "../../../core/plugins/sources.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { ProjectIdentity } from "../../../core/index/project-identity.ts";
import { PromptLedger } from "../../../core/features/prompt-ledger/ledger.ts";
import type { SessionEntityListener } from "../../../core/features/inbox.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import type { RequestExecution } from "../../../core/requests/types.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";
import { stub } from "../core/rpc_test.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import { writePlugin } from "./fixtures.ts";
import { fixturePage } from "../../support/message-pages.ts";

const sessionID = "tstv1-parent";
const counts = { blocked: 0, working: 0, finished: 0, unseen: 0 };

test("tool context resolves session task identity and task project directory from shared owners", async () => {
  await using f = await fixture();
  const task = {
    id: "task-1",
    name: "Tickets",
    directory: "/project",
    order: 0,
    sessions: [sessionID],
  };
  f.index.hierarchy.configure(new ProjectIdentity(), () => [task], () => false);
  f.feature.options.task = (id) => id === task.id ? task : undefined;
  const location = { instanceID: "host", directory: "/project/worktree" };
  assertEquals(f.feature.toolContext(location, sessionID), {
    sessionID,
    taskID: task.id,
    taskName: task.name,
    directory: location.directory,
    projectKey: task.directory,
    instanceID: "host",
  });
  assertEquals(f.feature.toolContext(location), {
    directory: location.directory,
    projectKey: location.directory,
    instanceID: "host",
  });
});

Deno.test("panel receipts are bounded and plugin public failures retain safe handler wording", () => {
  assertEquals(
    parsePanelCallReceipt({ completed: true, arbitrary: "unused" }),
    { completed: true },
  );
  for (const value of [null, {}, false, { completed: false }]) {
    assertThrows(() => parsePanelCallReceipt(value), TypeError);
  }
  const failure = panelCallFailure(new Error("Board unavailable"));
  assertEquals(failure.facts?.reason, "Board unavailable");
  assertEquals(
    panelCallFailure(new Error("x".repeat(2000))).facts?.reason?.length,
    1000,
  );
  assertEquals(
    panelCallFailure(new Error("token=private /secret/path\nbad")).facts
      ?.reason,
    "[redacted] [path] bad",
  );
});
test("panel RPC routes through the plugin request lane and exposes real errors, but rejects disabled plugins", async () => {
  await using f = await fixture();
  const calls: unknown[][] = [];
  f.feature.host.request = <T>(
    ...args: Parameters<typeof f.feature.host.request>
  ) => {
    calls.push(args);
    return Promise.resolve({ board: 3 } as T);
  };
  const params = {
    source: "builtin",
    pluginId: "example",
    method: "load",
    params: { projectKey: "/p" },
  };
  assertEquals(await f.rpc.dispatch("plugins.panel.call", params), {
    value: { board: 3 },
  });
  assertEquals(calls[0].slice(0, 5), ["builtin", "example", "panel", "load", {
    projectKey: "/p",
  }]);
  assertEquals((calls[0][5] as { timeoutMs: number }).timeoutMs, 30_000);
  f.feature.host.request = () =>
    Promise.reject(new Error("Board refused this change"));
  const failure = await assertRejects(() =>
    f.rpc.dispatch("plugins.panel.call", params)
  );
  assertEquals(
    (failure as ReturnType<typeof panelCallFailure>).facts?.reason,
    "Board refused this change",
  );
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "builtin",
    pluginId: "example",
    enabled: false,
  });
  const disabled = await assertRejects(() =>
    f.rpc.dispatch("plugins.panel.call", params)
  );
  assertEquals(
    (disabled as ReturnType<typeof panelCallFailure>).facts?.reason,
    "Plugin server is unavailable",
  );
});
test("panel receipt recovery tags unavailable results without rerunning the action and preserves unknown outcomes", async () => {
  await using f = await fixture();
  let calls = 0;
  f.feature.host.request = <T>() => {
    calls++;
    return Promise.resolve("unexpected" as T);
  };
  const policy = f.rpc.prepare("plugins.panel.call", {
    source: "builtin",
    pluginId: "example",
    method: "save",
  }).execution!;
  const receipt = policy.receipt({ value: "private result".repeat(10000) })!;
  assertEquals(receipt, {
    kind: "plugin-panel-call",
    value: { completed: true },
  });
  const record = {
    state: "succeeded",
    receipt_kind: receipt.kind,
    receipt_json: JSON.stringify(receipt.value),
  } as Parameters<typeof policy.recover>[1];
  const recovered = await policy.recover(
    f.rpc.context,
    record,
    {} as RequestExecution,
  );
  assertEquals(recovered, {
    state: "complete",
    result: { value: undefined, resultUnavailable: true },
  });
  // JSON omits undefined, but must retain the unavailable-result witness.
  assertEquals(JSON.parse(JSON.stringify(recovered)), {
    state: "complete",
    result: { resultUnavailable: true },
  });
  const unknown = await assertRejects(
    () =>
      policy.recover(f.rpc.context, {
        ...record,
        state: "running",
        receipt_kind: null,
        receipt_json: null,
      }, {} as RequestExecution),
    ExecutionFailure,
  );
  assertEquals(unknown.failure.code, "plugin.panel-call-unknown");
  assertEquals(calls, 0);
});

Deno.test("file renderer resolution is stable user before builtin then plugin ID, excluding inactive entries", () => {
  function entry(
    id: string,
    source: "user" | "builtin",
    changes: Partial<PluginEntry> = {},
  ): PluginEntry {
    return {
      source,
      id,
      directory: "/",
      enabled: true,
      paused: false,
      approvalExpired: false,
      overridesBuiltin: false,
      manifest: validateManifest({
        manifestVersion: 1,
        id,
        name: id,
        version: "1",
        runtime: { server: "service.js" },
        fileRenderers: [{ id: "render", label: id, extensions: [".md"] }],
      }, id),
      ...changes,
    };
  }
  const result = resolveFileRenderers([
    entry("z", "builtin"),
    entry("z", "user"),
    entry("a", "builtin"),
    entry("a", "user"),
    entry("off", "user", { enabled: false }),
    entry("paused", "user", { paused: true }),
    entry("error", "user", { error: "bad" }),
    entry("expired", "user", { approvalExpired: true }),
  ]);
  assertEquals(
    result[".md"].map(({ renderer }) =>
      `${renderer.source}:${renderer.pluginId}`
    ),
    ["user:a", "user:z", "builtin:a", "builtin:z"],
  );
});

test("file renderer port validates size/output, supports abstention and fences in-flight disable", async () => {
  await using f = await fixture(false, false);
  const fileRenderers = [{
    id: "markdown",
    label: "Markdown",
    extensions: [".md"],
    supportsLineHighlight: true,
  }];
  const directory = join(f.feature.catalog.builtinRoot, "example");
  const raw = parseJson<Record<string, unknown>>(
    await Deno.readTextFile(join(directory, "manifest.json")),
  );
  await Deno.writeTextFile(
    join(directory, "manifest.json"),
    JSON.stringify({ ...raw, fileRenderers }),
  );
  await f.feature.start();
  const port = f.feature.fileRendererPort(),
    signal = new AbortController().signal;
  assertEquals(port.match("PLAN.MD")?.rendererId, "markdown");
  const input = { name: "test.md", text: "# Test", sha256: "hash" };
  const result = Promise.withResolvers<unknown>();
  const called = Promise.withResolvers<void>();
  let output: unknown = { html: "<h1>Test</h1>" };
  f.feature.host.request = <T>() => Promise.resolve(output as T);
  assertEquals((await port.render(input, signal)).kind, "rendered");
  output = null;
  assertEquals((await port.render(input, signal)).kind, "abstain");
  output = { html: "x".repeat(MAX_RENDER_OUTPUT_BYTES + 1) };
  assertEquals((await port.render(input, signal)).kind, "error");
  output = { html: "ok", title: 42 };
  assertEquals((await port.render(input, signal)).kind, "error");
  assertEquals(
    await port.render({
      ...input,
      text: "\u00e9".repeat(MAX_RENDER_FILE_BYTES / 2 + 1),
    }, signal),
    { kind: "too-large", maxBytes: MAX_RENDER_FILE_BYTES },
  );
  f.feature.host.request = <T>() => {
    called.resolve();
    return result.promise as Promise<T>;
  };
  const pending = port.render(input, signal);
  await called.promise;
  const disabling = f.rpc.dispatch("plugins.setEnabled", {
    source: "builtin",
    pluginId: "example",
    enabled: false,
  });
  await disabling;
  assertEquals(port.match("test.md"), undefined);
  assertEquals(f.feature.snapshotCatalog().fileRenderers, {});
  result.resolve({ html: "<h1>Late</h1>" });
  assertEquals((await pending).kind, "abstain");
});

test("file renderer abstention falls through in server-owned candidate order", async () => {
  await using f = await fixture(false, false);
  for (const id of ["example", "z-fallback"]) {
    const directory = id === "example"
      ? join(f.feature.catalog.builtinRoot, id)
      : await writePlugin(f.feature.catalog.builtinRoot, id);
    const path = join(directory, "manifest.json");
    const raw = parseJson<Record<string, unknown>>(
      await Deno.readTextFile(path),
    );
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        ...raw,
        fileRenderers: [{ id: "document", label: id, extensions: [".md"] }],
      }),
    );
  }
  await f.feature.start();
  const calls: string[] = [];
  f.feature.host.request = <T>(_source: unknown, id: string) => {
    calls.push(id);
    return Promise.resolve(
      (id === "example" ? null : { html: "<p>Fallback</p>" }) as T,
    );
  };
  const result = await f.feature.fileRendererPort().render(
    { name: "test.md", text: "source", sha256: "hash" },
    new AbortController().signal,
  );
  assertEquals(calls, ["example", "z-fallback"]);
  assertEquals(result.kind, "rendered");
  if (result.kind === "rendered") {
    assertEquals(result.renderer.pluginId, "z-fallback");
  }
});
test("unchanged renderer survives an unrelated catalog refresh during an in-flight render", async () => {
  await using f = await fixture(false, false);
  const path = join(f.feature.catalog.builtinRoot, "example", "manifest.json");
  const raw = parseJson<Record<string, unknown>>(await Deno.readTextFile(path));
  await Deno.writeTextFile(
    path,
    JSON.stringify({
      ...raw,
      fileRenderers: [{
        id: "markdown",
        label: "Markdown",
        extensions: [".md"],
      }],
    }),
  );
  await writePlugin(f.feature.catalog.builtinRoot, "unrelated");
  await f.feature.start();
  const called = Promise.withResolvers<void>(),
    reply = Promise.withResolvers<unknown>();
  f.feature.host.request = <T>() => {
    called.resolve();
    return reply.promise as Promise<T>;
  };
  const result = f.feature.fileRendererPort().render(
    { name: "test.md", text: "# Test", sha256: "hash" },
    new AbortController().signal,
  );
  await called.promise;
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "builtin",
    pluginId: "unrelated",
    enabled: false,
  });
  reply.resolve({ html: "<h1>Test</h1>" });
  const rendered = await result;
  assertEquals(rendered.kind, "rendered");
  if (rendered.kind === "rendered") {
    assertEquals(rendered.html, "<h1>Test</h1>");
  }
});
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
  let automationSnapshot:
    | Parameters<
      PromptLedger["bindAutomation"]
    >[0]["snapshot"]
    | undefined;
  const bindAutomation = ledger.bindAutomation.bind(ledger);
  ledger.bindAutomation = function captureAutomation(hooks) {
    automationSnapshot = hooks.snapshot;
    return bindAutomation(hooks);
  };
  const entities = new Map<string, EntityState>([[
    entityKey("session", sessionID),
    entity(),
  ]]);
  const listeners = new Set<SessionEntityListener>();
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
        listeners.add(receive);
        return () => {
          listeners.delete(receive);
        };
      },
    },
    host: {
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
    for (const listener of listeners) listener([value], []);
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
    diagnostics,
    ledger,
    snapshot: (id = sessionID) => automationSnapshot?.(id),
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
      for (const listener of listeners) {
        listener([], [{ id: sessionID, permanent }]);
      }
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

test("startup publishes discovered catalog and always permits digest-approved user plugins", async () => {
  await using f = await fixture(false, false);
  const frames: ServerFrame[] = [];
  const detach = f.feature.catalogSource.listen((frame) => frames.push(frame));
  try {
    await f.feature.start();
    const snapshot = f.feature.snapshotCatalog();
    assertEquals(
      snapshot.plugins.map((
        plugin,
      ) => [plugin.pluginId, plugin.name, plugin.status]),
      [
        ["example", "Example", "ready"],
      ],
    );
    assertEquals(snapshot.userPluginsAllowed, true);
    assertEquals(snapshot.userPluginsNotice, undefined);
    assert(
      frames.some((frame) =>
        frame.t === "plugins.snapshot" &&
        frame.plugins[0]?.pluginId === "example"
      ),
    );
    assertEquals(f.workers.length, 1);
    const list = await f.rpc.dispatch("plugins.list", {}) as typeof snapshot;
    assertEquals(list.plugins[0].name, "Example");
  } finally {
    detach();
  }
  assertEquals(f.feature.snapshotCatalog().plugins[0].status, "ready");
});

test("Worker ctx.data global/project/CAS/batch publish committed scoped invalidations exactly once per mutation", async () => {
  await using f = await fixture(false, false);
  await Deno.writeTextFile(
    join(f.feature.catalog.builtinRoot, "example", "service.js"),
    `
    export function activate(ctx) {
      ctx.panel.handle("exercise", async () => {
        const global = ctx.data.global, project = ctx.data.project("/project:a");
        const absent = await global.get("same");
        const set = await global.set("same", { global: true }, { expectedRevision: 0 });
        const conflict = await global.set("same", "bad", { expectedRevision: 0 });
        const batch = await project.batch([
          { op: "set", key: "same", value: { project: true }, expectedRevision: 0 },
          { op: "set", key: "other", value: 2 },
        ]);
        const failed = await project.batch([
          { op: "set", key: "new", value: "bad" },
          { op: "delete", key: "same", expectedRevision: 9 },
        ]);
        const values = await project.list();
        const missingDelete = await global.delete("missing", { expectedRevision: 0 });
        const deleted = await global.delete("same", { expectedRevision: 1 });
        const recreated = await global.set("same", "recreated", { expectedRevision: 0 });
        await project.batch([{ op: "delete", key: "missing" }]);
        await ctx.data.task("task-1").set("same", "task");
        await ctx.data.task("task-2").set("same", "other task");
        await ctx.data.task("task-1").set("same", "updated task");
        return { absent, set, conflict, batch, failed, values, missingDelete, deleted, recreated,
          global: await global.get("same"), project: await project.get("same") };
      });
    }
  `,
  );
  f.feature.host.options.workerFactory = (url, options) =>
    new Worker(url, options);
  const ready = Promise.withResolvers<void>(),
    changed = f.feature.host.options.changed!;
  f.feature.host.options.changed = (status) => {
    changed(status);
    if (status.status === "ready") ready.resolve();
    if (status.status === "failed" || status.status === "degraded") {
      ready.reject(new Error(status.lastError));
    }
  };
  const frames: ServerFrame[] = [];
  const detach = f.feature.dataSource.listen((frame) => {
    assertEquals(f.db.inWrite, false);
    frames.push(frame);
  });
  try {
    await f.feature.start();
    await bounded("data Worker ready", ready.promise);
    const result = await bounded(
      "data Worker exercise",
      f.feature.host.request("builtin", "example", "panel", "exercise", null),
    );
    assertEquals(result, {
      absent: null,
      set: { ok: true, revision: 1 },
      conflict: { ok: false, code: "conflict" },
      batch: {
        ok: true,
        results: [{ key: "same", op: "set", revision: 1 }, {
          key: "other",
          op: "set",
          revision: 1,
        }],
      },
      failed: { ok: false, code: "conflict", key: "same" },
      values: [{ key: "other", value: 2, revision: 1 }, {
        key: "same",
        value: { project: true },
        revision: 1,
      }],
      missingDelete: { ok: true, deleted: false },
      deleted: { ok: true, deleted: true },
      recreated: { ok: true, revision: 1 },
      global: { value: "recreated", revision: 1 },
      project: { value: { project: true }, revision: 1 },
    });
    assertEquals(frames, [
      {
        t: "plugins.data",
        source: "builtin",
        pluginId: "example",
        scope: { kind: "global" },
        revision: 1,
      },
      {
        t: "plugins.data",
        source: "builtin",
        pluginId: "example",
        scope: { kind: "project", projectKey: "/project:a" },
        revision: 1,
      },
      {
        t: "plugins.data",
        source: "builtin",
        pluginId: "example",
        scope: { kind: "global" },
        revision: 2,
      },
      {
        t: "plugins.data",
        source: "builtin",
        pluginId: "example",
        scope: { kind: "global" },
        revision: 3,
      },
      ...([["task-1", 1], ["task-2", 1], ["task-1", 2]] as const).map((
        [taskID, revision],
      ) => ({
        t: "plugins.data" as const,
        source: "builtin" as const,
        pluginId: "example",
        scope: { kind: "task" as const, taskID },
        revision,
      })),
    ]);
  } finally {
    detach();
  }
});

test("data invalidation is discarded on rollback and sources are event-only with detachable listeners", async () => {
  await using f = await fixture();
  const frames: ServerFrame[] = [];
  const detach = f.feature.dataSource.listen((frame) => frames.push(frame));
  const afterCommit = f.db.afterCommit.bind(f.db);
  f.db.afterCommit = (tx, publish) => {
    afterCommit(tx, publish);
    throw new Error("force rollback");
  };
  await assertRejects(
    () =>
      f.feature.actions.call("data.set", [
        { kind: "global" },
        "k",
        1,
        undefined,
      ], f.authority()),
    Error,
    "force rollback",
  );
  f.db.afterCommit = afterCommit;
  assertEquals(frames, []);
  assertEquals(
    await f.feature.actions.call(
      "data.get",
      [{ kind: "global" }, "k"],
      f.authority(),
    ),
    null,
  );
  await f.feature.actions.call("data.set", [
    { kind: "global" },
    "k",
    2,
    undefined,
  ], f.authority());
  assertEquals(
    frames.map((frame) => frame.t === "plugins.data" && frame.revision),
    [1],
  );
  detach();
  await f.feature.actions.call("data.set", [
    { kind: "global" },
    "k",
    3,
    undefined,
  ], f.authority());
  assertEquals(frames.length, 1);
  const source = new PluginDataSource();
  assertEquals("snapshot" in source, false);
  const events: ServerFrame[] = [],
    stop = source.listen((frame) => events.push(frame));
  const frame = {
    t: "plugins.data" as const,
    source: "user" as const,
    pluginId: "example",
    scope: { kind: "global" as const },
    revision: 1,
  };
  source.publish(frame);
  stop();
  source.publish(frame);
  assertEquals(events, [frame]);
});

test("enabled installations without a server are ready without a Worker", async () => {
  await using f = await fixture(false, false);
  const path = join(f.feature.catalog.builtinRoot, "example", "manifest.json");
  const manifest = parseJson<Record<string, unknown>>(
    await Deno.readTextFile(path),
  );
  delete manifest.runtime;
  await Deno.writeTextFile(path, JSON.stringify(manifest));
  await f.feature.start();
  assertEquals(f.feature.snapshotCatalog().plugins[0].status, "ready");
  assertEquals(f.feature.host.statuses(), []);
  assertEquals(f.workers.length, 0);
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
test("control set returns params for an unavailable session target", async () => {
  await using f = await fixture();
  f.rpc.context.sessionTarget = function missingTarget() {
    throw new Error("Target disappeared");
  };
  const error = await assertRejects(() => f.toggle(true), HarnessError);
  assertEquals(error.code, "params");
  assertEquals(f.feature.policy.controls(sessionID), []);
});

test("control baseline uses the greatest entity or metadata terminal", async () => {
  await using f = await fixture();
  for (const [live, stored] of [[5, 20], [30, 10], [undefined, 40]]) {
    f.index.upsertMetadata(metadata({ activity: { terminal: stored } }));
    if (live === undefined) f.entities.delete(entityKey("session", sessionID));
    else f.entities.set(entityKey("session", sessionID), entity(live));
    await f.toggle(true);
    assertEquals(
      f.feature.policy.controls(sessionID)[0].baselineTerminal,
      Math.max(live ?? 0, stored ?? 0),
    );
    await f.toggle(false);
  }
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
  assertEquals(row.origin?.kind === "plugin" && row.origin.pluginId, "example");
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
test("selection fallback skips synthetic users and scans real prompts newest first", async () => {
  await using f = await fixture();
  f.session({ ...f.getSession(), selection: {} });
  f.native.core.listMessages = () =>
    Promise.resolve({
      ...fixturePage(sessionID, [
        {
          id: "real-model",
          sessionID,
          role: "user",
          parts: [],
          time: { created: 1 },
          agent: "older-agent",
          model: { provider: "real", model: "real" },
          variant: "real-variant",
        },
        {
          id: "real-agent",
          sessionID,
          role: "user",
          parts: [],
          time: { created: 2 },
          agent: "newest-agent",
        },
        ...(["synthetic", "compaction", "shell", "system"] as const).map((
          origin,
        ) => ({
          id: origin,
          sessionID,
          role: "user" as const,
          origin,
          parts: [],
          time: { created: 3 },
          agent: "wrong-agent",
          model: { provider: "wrong", model: "wrong" },
          variant: "wrong-variant",
        })),
      ]),
      prompt: undefined,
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
  assertEquals(payload.agent, "newest-agent");
  assertEquals(payload.model, { provider: "real", model: "real" });
  assertEquals(payload.variant, "real-variant");
});

test("feature diagnostics receive redacted host Worker and direct action warnings", async () => {
  await using f = await fixture();
  f.workers[0].send({
    type: "rpc",
    id: 100,
    operation: "diagnostics.warn",
    args: ["host token=secret /private/file\nnext"],
  });
  assertEquals(f.diagnostics, [
    "[builtin:example] host [redacted] [path] next",
  ]);
  await f.feature.actions.call(
    "diagnostics.warn",
    ["action password=secret /private/file\nnext"],
    f.authority(),
  );
  assertEquals(f.diagnostics, [
    "[builtin:example] host [redacted] [path] next",
    "[builtin:example] action [redacted] [path] next",
  ]);
});

for (const state of ["withdrawn", "failed"] as const) {
  test(`existing ${state} prompt effects refuse a new state patch`, async () => {
    await using f = await fixture();
    await f.toggle(true);
    const occurrenceToken = await f.settle();
    const decision = {
      sessionID,
      occurrenceToken,
      statePatch: { handled: 11 },
      expectedRevision: 0,
      prompt: { text: "Continue" },
    };
    const first = await f.feature.actions.commit(decision, f.authority());
    assert(first.ok && first.messageID);
    f.db.write((tx) =>
      f.feature.policy.settleEffect(first.messageID!, state, 124, tx)
    );
    const refused = await f.feature.actions.commit({
      ...decision,
      expectedRevision: 1,
      statePatch: { mustNotPersist: true },
    }, f.authority());
    assertEquals(refused.ok ? undefined : refused.code, "rejected");
    assertEquals(f.feature.actions.record(f.authority(), sessionID), {
      value: { handled: 11 },
      revision: 1,
    });
    assertEquals(f.store.live(sessionID).length, 1);
  });
}

for (const state of ["admitted", "delivered", "unknown"] as const) {
  test(`existing ${state} effects apply matching CAS once and replay without duplicate prompts`, async () => {
    await using f = await fixture();
    await f.toggle(true);
    const occurrenceToken = await f.settle();
    const decision = {
      sessionID,
      occurrenceToken,
      statePatch: { handled: 11 },
      expectedRevision: 0,
      prompt: { text: "Continue" },
    };
    const first = await f.feature.actions.commit(decision, f.authority());
    assert(first.ok && first.messageID);
    if (state !== "admitted") {
      f.db.write((tx) =>
        f.feature.policy.settleEffect(first.messageID!, state, 124, tx)
      );
    }
    const update = {
      ...decision,
      expectedRevision: 1,
      statePatch: { handled: 11, reconciled: true },
    };
    const expected = {
      ok: true as const,
      revision: 2,
      messageID: first.messageID,
    };
    assertEquals(
      await f.feature.actions.commit(update, f.authority()),
      expected,
    );
    assertEquals(f.feature.actions.record(f.authority(), sessionID), {
      value: update.statePatch,
      revision: 2,
    });
    assertEquals(
      await f.feature.actions.commit(
        { ...update, statePatch: { mustNotOverwrite: true } },
        f.authority(),
      ),
      expected,
    );
    assertEquals(f.feature.actions.record(f.authority(), sessionID), {
      value: update.statePatch,
      revision: 2,
    });
    assertEquals(f.store.live(sessionID).length, 1);
    assertEquals(
      f.feature.policy.latestEffect("builtin", "example", sessionID)?.messageID,
      first.messageID,
    );
  });
}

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

test("partial session selection deltas preserve other fields and reset variants with models", async () => {
  await using f = await fixture();
  const cached = structuredClone(f.getSession());
  f.feature.actions.options.session(sessionID, cached);
  f.feature.content(sessionID, {
    op: "session.selection",
    selection: { agent: "new-agent" },
  });
  assertEquals(cached.selection, {
    agent: "new-agent",
    model: { provider: "p", model: "m" },
    variant: "high",
  });
  f.feature.content(sessionID, {
    op: "session.selection",
    selection: { model: { provider: "new", model: "new" } },
  });
  assertEquals(cached.selection, {
    agent: "new-agent",
    model: { provider: "new", model: "new" },
    variant: undefined,
  });
  f.feature.content(sessionID, {
    op: "session.selection",
    selection: { variant: "low" },
  });
  assertEquals(cached.selection?.variant, "low");
  assertEquals(cached.selection?.agent, "new-agent");
});

test("an uncached session revert revokes its settled occurrence", async () => {
  await using f = await fixture();
  await f.toggle(true);
  const token = await f.settle();
  assertEquals(f.snapshot(), undefined);
  assert(f.feature.bridge.occurrence(token, f.authority()));
  f.feature.content(sessionID, {
    op: "session.revert",
    boundaryID: "msg_prior",
    messageIDs: [],
    files: [],
  });
  assertEquals(f.feature.bridge.occurrence(token, f.authority()), undefined);
});

for (const source of ["inbox", "index"] as const) {
  test(`permanent ${source} deletion clears only that session's cache and tooltip metadata`, async () => {
    await using f = await fixture();
    const sibling = "tstv1-keep";
    f.index.upsertMetadata(metadata({ id: sibling }));
    f.entities.set(entityKey("session", sibling), { ...entity(), id: sibling });
    f.feature.actions.options.session(sessionID, f.getSession());
    f.feature.actions.options.session(sibling, {
      ...f.getSession(),
      id: sibling,
    });
    for (const id of [sessionID, sibling]) {
      f.feature.actions.options.tooltip(f.authority(), "watch", id, {
        lastPingAt: 123,
      });
    }
    assert(f.snapshot());
    assert(f.snapshot(sibling));
    assertEquals(f.feature.controls(sessionID).controls[0].lastPingAt, 123);
    f.remove(false);
    assert(f.snapshot());
    assertEquals(f.feature.controls(sessionID).controls[0].lastPingAt, 123);
    if (source === "inbox") f.remove();
    else {
      f.index.applyDigest({
        id: sessionID,
        revision: 1,
        summary: { state: "ready", revision: 1 },
        turns: { upsert: {}, remove: [] },
        deleted: { at: 2, how: "provider" },
      });
      // Expose the projection again without resurrecting deleted durable state.
      const readMetadata = f.index.getMetadata.bind(f.index);
      f.index.getMetadata = (id) =>
        id === sessionID ? metadata() : readMetadata(id);
    }
    assertEquals(f.snapshot(), undefined);
    assertEquals(
      f.feature.controls(sessionID).controls[0].lastPingAt,
      undefined,
    );
    assert(f.snapshot(sibling));
    assertEquals(f.feature.controls(sibling).controls[0].lastPingAt, 123);
  });
}

test("automation handoff preserves another plugin's token but human prompts and abort revoke it", async () => {
  await using f = await fixture(false, false);
  await writePlugin(f.feature.catalog.builtinRoot, "other");
  const authorities = new Map<string, PluginAuthority>();
  const reconcile = f.feature.host.options.reconcile!;
  f.feature.host.options.reconcile = (authority) => {
    authorities.set(authority.pluginId, authority);
    return reconcile(authority);
  };
  await f.feature.start();
  await f.toggle(true);
  await f.rpc.dispatch("plugins.control.set", {
    ...input(true),
    pluginId: "other",
  });
  const tokens = new Map<string, string>();
  const dispatch = f.feature.bridge.options.dispatch;
  f.feature.bridge.options.dispatch = (authority, hook, payload, id) => {
    if (hook === "session.settled") {
      tokens.set(
        authority.pluginId,
        (payload as { occurrenceToken: string }).occurrenceToken,
      );
    }
    return dispatch(authority, hook, payload, id);
  };
  await f.settle();
  const primary = authorities.get("example")!,
    other = authorities.get("other")!;
  const otherToken = tokens.get("other")!;
  assert(f.feature.bridge.occurrence(otherToken, other));
  const result = await f.feature.actions.commit({
    sessionID,
    occurrenceToken: tokens.get("example")!,
    statePatch: {},
    expectedRevision: 0,
    prompt: { text: "Continue" },
  }, primary);
  assert(result.ok && result.messageID);
  assertEquals(f.ledger.isAutomationPrompt(sessionID, result.messageID), true);
  assertEquals(
    f.ledger.isAutomationPrompt("tstv1-other", result.messageID),
    false,
  );
  assertEquals(f.ledger.isAutomationPrompt(sessionID, "msg_human"), false);
  f.rpc.notifySessionActivity(
    "session.outbox.enqueue",
    sessionID,
    result.messageID,
  );
  assert(f.feature.bridge.occurrence(otherToken, other));
  f.rpc.notifySessionActivity("session.prompt", sessionID, "msg_human");
  assertEquals(f.feature.bridge.occurrence(otherToken, other), undefined);
  await f.settle(12);
  assert(f.feature.bridge.occurrence(tokens.get("other")!, other));
  f.rpc.notifySessionActivity("session.abort", sessionID, result.messageID);
  assertEquals(
    f.feature.bridge.occurrence(tokens.get("other")!, other),
    undefined,
  );
  await f.settle(13);
  assert(f.feature.bridge.occurrence(tokens.get("other")!, other));
  f.rpc.notifySessionActivity("session.outbox.enqueue", sessionID, "msg_human");
  assertEquals(
    f.feature.bridge.occurrence(tokens.get("other")!, other),
    undefined,
  );
});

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
    ) => [row.source, row.enabled, row.paused, row.status]),
    [["builtin", true, false, "ready"], ["user", false, false, "stopped"]],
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
  assertEquals(f.feature.snapshotCatalog().plugins[0].status, "stopped");
  assertEquals(f.feature.snapshotCatalog().plugins[1].status, "ready");
  assert(f.workers[0].terminated);
  assertEquals(f.feature.host.statuses().map((row) => row.source), ["user"]);
  await f.rpc.dispatch("plugins.setEnabled", {
    source: "user",
    pluginId: "example",
    enabled: false,
  });
  assertEquals(f.feature.host.statuses().map((row) => row.source), ["builtin"]);
  assertEquals(f.feature.snapshotCatalog().plugins[0].paused, false);
  assertEquals(f.feature.snapshotCatalog().plugins[0].status, "ready");
  assertEquals(f.feature.snapshotCatalog().plugins[1].status, "stopped");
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
  assertEquals(f.feature.snapshotCatalog().plugins[0].status, "stopped");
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
