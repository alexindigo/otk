// SPDX-License-Identifier: LGPL-3.0-only
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../support/message-pages.ts";
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  OtkDb,
  Prefs,
  prefsMigrations,
  requestsMigrations,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  Connections,
  IndexStore,
  InstanceRegistry,
  prefsOptions,
  RpcRegistry,
  startCore,
} from "../../../core/mod.ts";
import { requestServices } from "../../support/core-request-services.ts";
import { test } from "../../support/resources.ts";
import { bounded } from "../../support/resources.ts";
import { StoppedError } from "@otk/protocol";
import { cfg, fixture } from "./support.ts";
import { startApplication } from "../../../application.ts";
// @deno-types="npm:@types/ws@8.18.1"
import WebSocket from "ws";
import { ownSocket } from "../../support/ws-client.ts";
import {
  PROTOCOL_VERSION,
  type ServerFrame,
  SIDECAR_VERSION,
} from "@otk/protocol";
import { clientRequestPolicy } from "../../../core/config/schema.ts";
import { MAX_UPLOAD_BYTES } from "../../../core/features/prompt-parts.ts";
import { bind, stopHttpServer } from "../../../core/http/server.ts";

function harness(overrides: Partial<Harness["core"]> = {}): Harness {
  return {
    capabilities: {},
    core: {
      kind: "test",
      version: "1",
      start: () => Promise.resolve(),
      stop: () => Promise.resolve(),
      subscriptions() {},
      getSession: () => Promise.reject(new Error("unused")),
      identities: () => Promise.resolve([]),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
      createSession: () => Promise.reject(new Error("unused")),
      ...overrides,
    },
  };
}

test("current plugin schema reopens in the legacy scope and isolates new same-kind instances", async () => {
  const root = await fixture(), settings = cfg();
  settings.state.path = root;
  settings.server.port = 0;
  settings.auth.type = "none";
  const kind = "opencode-v2-server";
  // Frozen schema and namespace from before instance scoping.
  const previous = new OtkDb(root, [{
    feature: "plugin-storage",
    migrations: [{
      version: 1,
      sql: `CREATE TABLE plugin_storage (
        namespace TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (namespace, key)
      ) WITHOUT ROWID;`,
    }],
  }], settings.storage);
  try {
    previous.connection.prepare("INSERT INTO plugin_storage VALUES(?,?,?)")
      .run(kind, "same/key", "legacy");
  } finally {
    await previous.close();
  }

  for (
    const [id, legacy, expected, write] of [
      ["host", true, "legacy", undefined],
      ["one", false, undefined, "first"],
      ["two", false, undefined, "second"],
      ["one", false, "first", undefined],
      ["host", true, "legacy", undefined],
    ] as const
  ) {
    const backend = harness({ kind });
    backend.storage = (storage) => {
      assertEquals(storage.get("same/key"), expected, id);
      assertEquals(
        storage.scan({ prefix: "", limit: 10 }),
        expected === undefined ? [] : [{ key: "same/key", value: expected }],
      );
      if (write !== undefined) {
        storage.transaction(() => storage.set("same/key", write));
      }
    };
    const app = await startApplication(
      settings,
      new InstanceRegistry({
        id,
        kind,
        ...(legacy ? { pluginNamespace: kind } : {}),
      }, backend),
      root,
    );
    await app.stop();
  }
});

test("normal startup records the harness resource as attempted then started", async () => {
  const root = await fixture(), settings = cfg();
  settings.state.path = root;
  settings.server.port = 0;
  settings.auth.type = "none";
  const instances = InstanceRegistry.standalone(harness({
    start(): Promise<void> {
      assertEquals(instances.default.resourceStatus("harness"), "attempted");
      return Promise.resolve();
    },
  }));
  assertEquals(instances.default.resourceStatus("harness"), undefined);
  const app = await startApplication(settings, instances, root);
  try {
    assertEquals(instances.default.resourceStatus("harness"), "started");
  } finally {
    await app.stop();
  }
});

test("service maintenance reclaims once per tick and isolates each owner's failures", async () => {
  const root = await fixture(), settings = cfg();
  settings.state.path = root;
  settings.server.port = 0;
  settings.auth.type = "none";
  settings.requests.livenessms = 10;
  const backend = harness();
  const store = new OtkDb(root, [
    prefsMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 0 });
  const errors = {
    request: new Error("request maintenance failed"),
    connection: new Error("connection maintenance failed"),
    reclaim: new Error("saved-branch reclaim failed"),
  };
  const events: string[] = [];
  const warnings: unknown[][] = [];
  const maintained = Promise.withResolvers<void>();
  let tracking = false, ticks = 0, reclaimed = 0;
  const service = await startCore({
    cfg: settings,
    instances: InstanceRegistry.standalone(backend),
    store,
    prefs: new Prefs(store, prefsOptions),
    rpc: new RpcRegistry(backend, store),
    staticRoot: root,
    savedBranches: {
      reclaimOneRetired() {
        if (!tracking) return false;
        events.push("reclaim");
        reclaimed++;
        if (ticks === 3) throw errors.reclaim;
        if (ticks === 4) maintained.resolve();
        return true;
      },
    },
    diagnostic(level, message, error) {
      if (tracking) warnings.push([level, message, error]);
    },
  });
  try {
    service.requests.maintenance = function maintainRequests() {
      events.push("request");
      ticks++;
      if (ticks === 1) throw errors.request;
      return 0;
    };
    service.connections.maintenance = function maintainConnections() {
      events.push("connection");
      if (ticks === 2) throw errors.connection;
    };
    tracking = true;
    await bounded("four isolated maintenance ticks", maintained.promise);
    assertEquals(ticks, 4);
    assertEquals(reclaimed, 4);
    assertEquals(
      events,
      Array(4).fill(["request", "connection", "reclaim"]).flat(),
    );
    assertEquals(warnings, [
      ["warn", "request maintenance", errors.request],
      ["warn", "connection maintenance", errors.connection],
      ["warn", "saved-branch reclaim", errors.reclaim],
    ]);
  } finally {
    await service.stop();
  }
  const stopped = reclaimed;
  await new Promise((resolve) =>
    setTimeout(resolve, settings.requests.livenessms * 2)
  );
  assertEquals(reclaimed, stopped, "Maintenance survived service shutdown");
});

test("single harness application RPC methods and welcome wire", async () => {
  const root = await fixture(), settings = cfg();
  settings.state.path = root;
  settings.server.port = 0;
  settings.auth.type = "none";
  const backend: Harness = {
    ...harness(),
    capabilities: {
      models: { listModels: () => Promise.reject(new Error("unused")) },
    },
  };
  const app = await startApplication(
    settings,
    InstanceRegistry.standalone(backend),
    root,
  );
  try {
    const host = `127.0.0.1:${app.server.addr.port}`;
    const ws = new WebSocket(`ws://${host}/api/ws`, {
      headers: { Origin: `http://${host}` },
    });
    ownSocket(ws);
    const first = Promise.withResolvers<ServerFrame>();
    const firstStatus = Promise.withResolvers<ServerFrame>();
    ws.on("message", (body) => {
      const status = JSON.parse(body.toString());
      if (status.t === "harness") firstStatus.resolve(status);
    });
    ws.once("error", first.reject);
    ws.once("open", () => {
      ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION }));
    });
    ws.once("message", (body) => first.resolve(JSON.parse(body.toString())));
    const frame = await bounded("welcome", first.promise);
    assert(frame.t === "welcome");
    // The shipped method surface includes execution and signing policy.
    assertEquals(app.connections.rpc.methods().sort(), [
      "execution.get",
      "execution.set",
      "file.images",
      "file.preview",
      "file.roots.grant",
      "file.stat",
      "frecency.bump",
      "frecency.list",
      "history.messages",
      "images.list",
      "inbox.get",
      "layout.location",
      "layout.patch",
      "layout.project",
      "layout.tree",
      "models.list",
      "navigation.default",
      "plugins.control.set",
      "plugins.list",
      "plugins.setEnabled",
      "prefs.get",
      "prefs.set",
      "programs.assign",
      "programs.auto",
      "programs.create",
      "programs.delete",
      "programs.move",
      "programs.rename",
      "projects.add",
      "projects.inactive",
      "projects.list",
      "projects.move",
      "projects.scan",
      "projects.templates",
      "projects.visit",
      "rag.ask",
      "rag.read",
      "rag.search",
      "rag.status",
      "session.children",
      "session.create",
      "session.get",
      "session.messages",
      "session.part",
      "sessions.acknowledge",
      "sessions.acknowledgeMissing",
      "sessions.finishes",
      "sessions.identities",
      "sessions.list",
      "sessions.opened",
      "sessions.seen",
      "signing.peers.accept",
      "signing.peers.add",
      "signing.peers.remove",
      "signing.set",
      "signing.sshHosts.remove",
      "signing.sshHosts.upsert",
      "signing.state",
      "signing.volunteer",
      "storage.reconcile",
      "storage.usage",
      "targets.discover",
      "targets.fork.destroy",
      "targets.grant",
      "targets.list",
      "targets.remove",
      "targets.revoke",
      "targets.upsert",
      "tasks.addSession",
      "tasks.close",
      "tasks.create",
      "tasks.createSession",
      "tasks.destination",
      "tasks.list",
      "tasks.moveSession",
      "tasks.open",
      "tasks.promote",
      "tasks.removeSession",
      "tasks.rename",
      "tasks.reorder",
      "tasks.select",
      "tasks.sessions",
      "tasks.sessionsList",
      "terminal.close",
      "terminal.create",
      "terminal.list",
    ]);
    const { roster, ...legacy } = frame as typeof frame & {
      roster?: unknown;
    };
    assertEquals(legacy, {
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      viewAcknowledgements: true,
      transcriptReadOutcomes: true,
      transcriptBodyDigests: true,
      messages: settings.messages,
      hydrationSettings: settings.hydration,
      attachments: { ...settings.attachments, uploadbytes: MAX_UPLOAD_BYTES },
      requests: {
        policy: clientRequestPolicy(settings),
        principal:
          "f5d827006b657bc309fbf8e10f30b45c9ecb51701eb77545e051dca78b72f6cf",
        window: {
          id: frame.requests.window.id,
          expiresAt: frame.requests.window.expiresAt,
        },
      },
      sidecar: {
        version: SIDECAR_VERSION,
        build: "unbundled",
        instance: frame.sidecar.instance,
        harness: {
          kind: "test",
          version: "1",
          url: "http://127.0.0.1:4097",
          capabilities: ["models", "plugins"],
        },
      },
    });
    const standalone = {
      id: "standalone",
      kind: "test",
      version: "1",
      label: "Agent service",
      status: "connecting",
      capabilities: ["models", "plugins"],
    } as const;
    assertEquals(roster, {
      default: standalone.id,
      instances: [standalone],
    });
    assertEquals<unknown>(
      await bounded("harness status", firstStatus.promise),
      {
        t: "harness",
        state: "connecting",
        target: standalone,
      },
    );
    assert(/^[0-9a-f-]{36}$/.test(frame.sidecar.instance));
    assert(frame.requests.window.id.length > 0);
    assert(Number.isSafeInteger(frame.requests.window.expiresAt));
  } finally {
    await app.stop();
  }
});

for (
  const failure of [
    "auth",
    "backend",
    "listen",
    "stop",
    "source",
    "signal",
  ] as const
) {
  test(`service lifetime attempts all cleanup after ${failure} failure`, async () => {
    const root = await fixture(), settings = cfg();
    settings.state.path = root;
    settings.server.port = 0;
    settings.auth.type = "none";
    if (failure === "auth") settings.auth.type = "invalid" as never;
    const stops: string[] = [];
    let starts = 0;
    const lifetime = new AbortController();
    const opening = Promise.withResolvers<void>();
    const backend = harness({
      start: () => {
        starts++;
        if (failure === "signal") {
          queueMicrotask(() => lifetime.abort());
          return opening.promise;
        }
        return failure === "backend"
          ? Promise.reject(new Error("start failed"))
          : Promise.resolve();
      },
      stop() {
        stops.push("backend");
        if (failure === "signal") {
          opening.reject(new StoppedError("Startup stopped"));
        }
        return failure === "stop"
          ? Promise.reject(new Error("stop failed"))
          : Promise.resolve();
      },
    });
    const instances = InstanceRegistry.standalone(backend);
    const store = new OtkDb(root, [
        prefsMigrations,
        requestsMigrations,
        sessionOwnersMigrations,
      ], {
        busyms: 5000,
      }),
      prefs = new Prefs(store, prefsOptions),
      index = new IndexStore();
    let listeners = 0;
    const listen = index.listen.bind(index);
    index.listen = (listener) => {
      listeners++;
      const release = listen(listener);
      return () => {
        listeners--;
        release();
      };
    };
    const source = {
      snapshot: () => ({ t: "bootstrap.complete" } as const),
      listen: () => () => {
        stops.push("listener");
      },
      close: () => {
        stops.push("source");
        if (failure === "source") throw new Error("source cleanup failed");
      },
    };
    const occupied = failure === "listen"
      ? Deno.listen({ hostname: "127.0.0.1", port: 0 })
      : undefined;
    if (occupied) settings.server.port = (occupied.addr as Deno.NetAddr).port;
    let service: Awaited<ReturnType<typeof startCore>> | undefined;
    try {
      const starting = startCore({
        cfg: settings,
        instances,
        store,
        prefs,
        rpc: new RpcRegistry(backend, store),
        staticRoot: root,
        index,
        sources: [source],
        signal: lifetime.signal,
      });
      if (failure !== "stop" && failure !== "source") {
        await bounded("startup rollback", assertRejects(() => starting));
      } else {
        service = await starting;
        const first = service.stop(), second = service.stop();
        await Promise.all([
          assertRejects(() => first, AggregateError),
          assertRejects(() => second, AggregateError),
        ]);
        assertEquals(stops.filter((value) => value === "backend").length, 1);
        const response = await fetch(
          `http://127.0.0.1:${service.server.addr.port}/api/health`,
        ).catch(() => undefined);
        if (response) await response.body?.cancel();
        assertEquals(
          response,
          undefined,
          "HTTP listener survived backend stop failure",
        );
      }
      assert(stops.includes("source"), "Feature lifetime was not released");
      const attempted = failure !== "auth" && failure !== "listen";
      assertEquals(starts, attempted ? 1 : 0);
      assertEquals(
        stops.filter((value) => value === "backend").length,
        attempted ? 1 : 0,
      );
      assertEquals(instances.default.status, "stopped");
      assertEquals(listeners, 0, "Index subscription survived teardown");
      assertThrows(() => prefs.get(), Error);
    } finally {
      occupied?.close();
      await service?.server.shutdown();
      service?.connections.close();
      if (store.connection.isOpen) await store.close();
    }
  });
}

test("2.392: stopHttpServer aborts open streaming responses and startCore.stop awaits async source cleanup", async () => {
  // 1. Direct unit test of stopHttpServer with an open streaming HTTP response.
  const settings = cfg();
  settings.server.port = 0;
  const serverAbort = new AbortController();
  const streamOpened = Promise.withResolvers<void>();
  const server = Deno.serve({
    hostname: "127.0.0.1",
    port: 0,
    signal: serverAbort.signal,
    onListen() {},
  }, () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("chunk\n"));
        streamOpened.resolve();
      },
    });
    return new Response(body, {
      headers: { "content-type": "application/x-ndjson" },
    });
  });
  const response = await fetch(
    `http://127.0.0.1:${(server.addr as Deno.NetAddr).port}/stream`,
  );
  const reader = response.body!.getReader();
  await reader.read();
  await streamOpened.promise;
  await bounded(
    "stopHttpServer with open stream",
    stopHttpServer(server, serverAbort),
  );
  await reader.cancel().catch(() => {});

  // 2. startCore.stop() awaits async FrameSource.close() before completing and closing the store.
  const root = await fixture();
  const coreSettings = cfg();
  coreSettings.state.path = root;
  coreSettings.server.port = 0;
  coreSettings.auth.type = "none";

  const order: string[] = [];
  const asyncSourceStarted = Promise.withResolvers<void>();
  const releaseAsyncSource = Promise.withResolvers<void>();
  const backend = harness({
    stop() {
      order.push("backend.stop");
      return Promise.resolve();
    },
  });
  const instances = InstanceRegistry.standalone(backend);
  const store = new OtkDb(root, [
    prefsMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const prefs = new Prefs(store, prefsOptions);
  const service = await startCore({
    cfg: coreSettings,
    instances,
    store,
    prefs,
    rpc: new RpcRegistry(backend, store),
    staticRoot: root,
    sources: [{
      listen: () => () => {},
      async close() {
        order.push("source.close:start");
        asyncSourceStarted.resolve();
        await releaseAsyncSource.promise;
        order.push("source.close:done");
      },
    }],
  });

  try {
    let stopSettled = false;
    const stopping = service.stop().finally(() => {
      stopSettled = true;
    });
    await asyncSourceStarted.promise;
    // Hold the async source close gate open across multiple ticks so a
    // non-awaited synchronous connections.close() would advance into backend.stop.
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assertEquals(stopSettled, false);
    assertEquals(order, ["source.close:start"]);
    releaseAsyncSource.resolve();
    await bounded("service.stop with async source", stopping);
    assertEquals(order, [
      "source.close:start",
      "source.close:done",
      "backend.stop",
    ]);
  } finally {
    releaseAsyncSource.resolve();
    if (store.connection.isOpen) await store.close();
  }

  // Verify bind() accepts an AbortSignal usable by stopHttpServer.
  const boundAbort = new AbortController();
  const listener = bind(settings, boundAbort.signal);
  await bounded(
    "stopHttpServer on bind()",
    stopHttpServer(listener.server, boundAbort),
  );
});

test("2.392: Connections.closeAsync awaits async per-connection lease close and reports rejections", async () => {
  const dir = await fixture();
  const db = new OtkDb(dir, [prefsMigrations, requestsMigrations], {
    busyms: 5000,
  });
  const backend = harness();
  const rpc = new RpcRegistry(backend, db);
  const requests = await requestServices(rpc, db);

  const openLeaseStarted = Promise.withResolvers<void>();
  const releaseOpenLease = Promise.withResolvers<void>();
  const detachedLeaseStarted = Promise.withResolvers<void>();
  const releaseDetachedLease = Promise.withResolvers<void>();
  const events: string[] = [];
  let leaseCount = 0;

  const connections = new Connections(
    backend,
    new IndexStore(),
    "test",
    new Prefs(db, prefsOptions),
    rpc,
    fixtureMessagePolicy,
    { ...requests, server: { build: "test", instance: "test" } },
    [{
      listen: () => () => {},
      open() {
        const index = ++leaseCount;
        return {
          listen: () => () => {},
          async close() {
            if (index === 1) {
              events.push("detached:start");
              detachedLeaseStarted.resolve();
              await releaseDetachedLease.promise;
              events.push("detached:reject");
              throw new Error("detached-lease-failed");
            }
            events.push("open:start");
            openLeaseStarted.resolve();
            await releaseOpenLease.promise;
            events.push("open:done");
          },
        };
      },
    }],
  );

  const makeSocket = () => ({
    readyState: WebSocket.OPEN,
    bufferedAmount: 0,
    close() {},
    send() {},
    onmessage: null,
    onclose: null as (() => void) | null,
  });

  try {
    // Socket 1 disconnects before shutdown while its async lease close is still pending.
    const socket1 = makeSocket();
    connections.accept(socket1 as unknown as globalThis.WebSocket);
    socket1.onclose!();
    await detachedLeaseStarted.promise;

    // Socket 2 remains open until Connections.closeAsync() triggers dispose().
    const socket2 = makeSocket();
    connections.accept(socket2 as unknown as globalThis.WebSocket);

    let closeSettled = false;
    const closing = connections.closeAsync().finally(() => {
      closeSettled = true;
    });
    await openLeaseStarted.promise;

    // Hold both lease close gates across ticks; closeAsync() must stay pending.
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assertEquals(closeSettled, false);
    assertEquals(events, ["detached:start", "open:start"]);

    // Release the open-socket lease first; closeAsync() must still wait for the detached lease.
    releaseOpenLease.resolve();
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assertEquals(closeSettled, false);
    assertEquals(events, ["detached:start", "open:start", "open:done"]);

    // Release the detached lease (which rejects); closeAsync() must surface it in AggregateError.
    releaseDetachedLease.resolve();
    const err = await assertRejects(() => closing, AggregateError);
    assertEquals(events, [
      "detached:start",
      "open:start",
      "open:done",
      "detached:reject",
    ]);
    assert(
      err.errors.some((cause) =>
        cause instanceof Error && cause.message === "detached-lease-failed"
      ),
    );
  } finally {
    releaseOpenLease.resolve();
    releaseDetachedLease.resolve();
    await requests.coordinator.stop();
    await db.close();
  }
});
