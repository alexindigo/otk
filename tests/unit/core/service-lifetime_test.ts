// SPDX-License-Identifier: LGPL-3.0-only
import { fixturePage } from "../../support/message-pages.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import type { DigestPort, Harness } from "@otk/harness";
import {
  OtkDb,
  Prefs,
  prefsMigrations,
  requestsMigrations,
  seenMigrations,
  sessionOwnersMigrations,
  type StoreQueries,
} from "@otk/store";
import {
  IndexStore,
  InstanceRegistry,
  prefsOptions,
  RpcRegistry,
  startCore,
} from "../../../core/mod.ts";
import { test } from "../../support/resources.ts";
import { bounded } from "../../support/resources.ts";
import { StoppedError } from "@otk/protocol";
import { cfg, fixture } from "./support.ts";
import { startApplication } from "../../../application.ts";
import type { InstanceRuntime } from "../../../core/instances.ts";
import { createOpencodeV2Upgrade } from "../../../core/features/opencode-v2-upgrade.ts";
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
    previous.close();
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
    backend.durableStorage = async (storage) => {
      assertEquals(storage.get("same/key"), expected, id);
      assertEquals(
        storage.scan({ prefix: "", limit: 10 }),
        expected === undefined ? [] : [{ key: "same/key", value: expected }],
      );
      if (write !== undefined) {
        await storage.batch([{ op: "put", key: "same/key", value: write }]);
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

test("application awaits upgrades in order only for the registered transition owner and kind", async () => {
  const root = await fixture(), settings = cfg();
  settings.state.path = root;
  settings.server.port = 0;
  settings.auth.type = "none";
  const kind = "opencode-v1";
  const events: string[] = [];
  const backend = harness({
    kind,
    start() {
      events.push("start");
      return Promise.resolve();
    },
  });
  backend.durableStorage = () => {
    events.push("storage");
    return Promise.resolve();
  };
  const instances = new InstanceRegistry({
    id: "host",
    kind,
    upgradeOwner: "host",
  }, backend);
  const options = {
    signal: new AbortController().signal,
    upgrades: [
      {
        owner: "host",
        kind,
        run() {
          throw new Error("Expected worker-backed startup");
        },
        async runDurable(_ports: unknown, owner: InstanceRuntime) {
          assertStrictEquals(owner, instances.default);
          await Promise.resolve();
          events.push("first");
        },
      },
      {
        owner: "secondary",
        kind,
        run() {
          throw new Error("foreign owner");
        },
      },
      {
        owner: "host",
        kind: "opencode-v2-server",
        run() {
          throw new Error("wrong transition");
        },
      },
      {
        owner: "host",
        kind,
        run() {
          throw new Error("Expected worker-backed startup");
        },
        runDurable() {
          events.push("second");
        },
      },
    ],
  };
  const app = await startApplication(settings, instances, root, options);
  try {
    assertEquals(events, ["first", "second", "storage", "start"]);
  } finally {
    await app.stop();
  }
});

for (
  const phase of [
    "composition",
    "upgrade",
    "abort",
    "bind",
    "backend",
    "stop",
  ] as const
) {
  test(`host V2 upgrade worker is joined on ${phase}`, async () => {
    const root = await fixture(), settings = cfg();
    settings.state.path = root;
    settings.server.port = 0;
    settings.auth.type = "none";
    const events: string[] = [];
    const lifetime = new AbortController();
    const failure = new Error(`${phase} failed`);
    let db: StoreQueries | undefined;
    let workerStop: Promise<void> | undefined;
    const digest = {
      start() {
        events.push("worker:start");
        if (phase === "upgrade") throw failure;
        return Promise.resolve();
      },
      read(name: string, input: unknown) {
        assertEquals([name, input], ["opcv2.upgrade", { ids: ["ses_one"] }]);
        events.push("worker:proof");
        return Promise.resolve(["ses_one"]);
      },
      stop() {
        return workerStop ??= Promise.resolve().then(() => {
          assert(
            db?.get("SELECT 1 AS open")?.open === 1,
            "shared store closed before worker join",
          );
          events.push("worker:stopped");
        });
      },
    };
    const backend = harness({
      kind: "opencode-v2-server",
      start: () => {
        events.push("backend:start");
        assertEquals(runtime.resourceStatus("harness"), "attempted");
        assertEquals(runtime.resourceStatus("digest"), "started");
        return phase === "backend"
          ? Promise.reject(failure)
          : Promise.resolve();
      },
      stop: () => {
        events.push("backend:stop");
        // A failed adapter stop must not prevent the early worker's cleanup.
        return phase === "backend"
          ? Promise.reject(new Error("adapter cleanup failed"))
          : digest.stop();
      },
    });
    const instances = new InstanceRegistry({
      id: "host",
      kind: "opencode-v2-server",
      upgradeOwner: "host",
    }, backend);
    const runtime = instances.default;
    backend.durableStorage = () => {
      assertEquals(
        db?.get("SELECT session FROM session_seen")?.session,
        "opcv2-ses_one",
      );
      events.push("composition:storage");
      if (phase === "composition") throw failure;
      if (phase === "abort") lifetime.abort(failure);
      return Promise.resolve();
    };
    const occupied = phase === "bind"
      ? Deno.listen({ hostname: "127.0.0.1", port: 0 })
      : undefined;
    if (occupied) settings.server.port = (occupied.addr as Deno.NetAddr).port;
    try {
      const previous = new OtkDb(root, [seenMigrations], settings.storage);
      try {
        previous.connection.exec(
          "INSERT INTO session_seen(user, session, time) VALUES('local','opcv1-ses_one',1)",
        );
      } finally {
        previous.close();
      }
      const starting = startApplication(settings, instances, root, {
        signal: lifetime.signal,
        upgrades: [
          {
            owner: "host",
            kind: "opencode-v2-server",
            run() {
              throw new Error("Expected worker-backed startup");
            },
            runDurable({ queries }) {
              db = queries;
            },
          },
          createOpencodeV2Upgrade({
            ...digest,
            read: digest.read as DigestPort["read"],
          }, {
            source: (id) => id.startsWith("opcv1-") ? id.slice(6) : undefined,
            target: (id) => `opcv2-${id}`,
          }),
        ],
      });
      if (phase === "stop") {
        const app = await starting;
        try {
          assertStrictEquals(app.instances, instances);
          assertStrictEquals(app.backend, backend);
          assertStrictEquals(instances.get("host"), runtime);
          assertEquals(runtime.status, "started");
          assertEquals(runtime.resourceStatus("harness"), "started");
        } finally {
          const stopping = app.stop();
          assertStrictEquals(app.stop(), stopping);
          await stopping;
        }
      } else if (phase === "bind") {
        await assertRejects(() => starting, Error, "is in use");
      } else if (phase === "backend") {
        const error = await assertRejects(() => starting, AggregateError);
        assertStrictEquals(error.cause, failure);
        assertEquals(
          error.errors[1].errors[0].message,
          "adapter cleanup failed",
        );
      } else {
        assertStrictEquals(await assertRejects(() => starting), failure);
      }
    } finally {
      occupied?.close();
    }
    assertThrows(() => db!.get("SELECT 1"));
    const backendAttempted = phase === "backend" || phase === "stop";
    assertEquals(runtime.generation, backendAttempted ? 1 : 0);
    assertEquals(runtime.status, "stopped");
    assertEquals(
      runtime.resourceStatus("digest"),
      phase === "upgrade" ? "attempted" : "started",
    );
    assertEquals(
      runtime.resourceStatus("harness"),
      phase === "stop"
        ? "started"
        : phase === "backend"
        ? "attempted"
        : undefined,
    );
    assertEquals(events, [
      "worker:start",
      ...(phase === "upgrade" ? [] : ["worker:proof", "composition:storage"]),
      ...(backendAttempted ? ["backend:start", "backend:stop"] : []),
      "worker:stopped",
    ]);
  });
}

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
      "file.stat",
      "frecency.bump",
      "frecency.list",
      "history.messages",
      "hydration.check",
      "images.list",
      "inbox.get",
      "layout.location",
      "layout.patch",
      "layout.project",
      "layout.tree",
      "models.list",
      "navigation.default",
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
      "session.children",
      "session.create",
      "session.get",
      "session.messages",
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
      "signing.state",
      "signing.volunteer",
      "storage.reconcile",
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
          capabilities: ["models"],
        },
      },
    });
    const standalone = {
      id: "standalone",
      kind: "test",
      version: "1",
      label: "Agent service",
      status: "connecting",
      capabilities: ["models"],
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
      if (store.connection.isOpen) store.close();
    }
  });
}
