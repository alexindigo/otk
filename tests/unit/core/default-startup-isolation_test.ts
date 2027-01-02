// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import type { Harness, HarnessSink } from "@otk/harness";
import {
  FailureCause,
  type HarnessState,
  type RequestEvent,
} from "@otk/protocol";
import {
  OtkDb,
  Prefs,
  prefsMigrations,
  requestsMigrations,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  IndexStore,
  InstanceRegistry,
  prefsOptions,
  registerSessions,
  type RequestCoordinator,
  RpcRegistry,
  startCore,
} from "../../../core/mod.ts";
import {
  type InstanceLifecycle,
  publishInstanceConnection,
  shouldIsolateDefaultStartupFailure,
} from "../../../core/service.ts";
import { bounded, test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";

function harnessWith(core: Partial<Harness["core"]>): Harness {
  const base = stub();
  return {
    ...base,
    core: {
      ...base.core,
      ...core,
    },
  };
}

Deno.test("publishInstanceConnection keeps instance state, stale authority, default connection, and native-ready in lockstep", () => {
  const events: string[] = [];
  const index = {
    defaultInstance: "host",
    projectAuthority(state: "stale" | "current", instanceID?: string) {
      events.push(`authority:${state}:${instanceID}`);
    },
  };
  const connections = {
    instanceConnection(id: string, state: HarnessState) {
      events.push(`instance:${id}:${state}`);
    },
    connection(state: HarnessState) {
      events.push(`default:${state}`);
    },
  };
  const phase = (name: string) => events.push(`phase:${name}`);

  publishInstanceConnection(index, connections, "host", "connecting", phase);
  publishInstanceConnection(index, connections, "host", "connected", phase);
  publishInstanceConnection(index, connections, "host", "unavailable", phase);
  publishInstanceConnection(index, connections, "other", "connecting", phase);
  publishInstanceConnection(index, connections, "other", "connected", phase);

  assertEquals(events, [
    "instance:host:connecting",
    "authority:stale:host",
    "default:connecting",
    "instance:host:connected",
    "default:connected",
    "phase:native-ready",
    "instance:host:unavailable",
    "authority:stale:host",
    "default:unavailable",
    "instance:other:connecting",
    "authority:stale:other",
    "instance:other:connected",
  ]);
});

Deno.test("shouldIsolateDefaultStartupFailure isolates only multi-instance non-stopping non-aborted failures", () => {
  assertEquals(shouldIsolateDefaultStartupFailure(2, false, false), true);
  assertEquals(shouldIsolateDefaultStartupFailure(3, false, false), true);
  assertEquals(shouldIsolateDefaultStartupFailure(1, false, false), false);
  assertEquals(shouldIsolateDefaultStartupFailure(0, false, false), false);
  assertEquals(shouldIsolateDefaultStartupFailure(2, true, false), false);
  assertEquals(shouldIsolateDefaultStartupFailure(2, false, true), false);
  assertEquals(shouldIsolateDefaultStartupFailure(2, true, true), false);
});

Deno.test("InstanceRuntime.nativeUnavailable returns rejection when connectionState is unavailable", () => {
  const owner = InstanceRegistry.standalone(stub()).default;
  assertEquals(owner.nativeUnavailable(), undefined);
  owner.connectionProblem = {
    code: "authentication",
    text: "Authentication failed.",
  };
  owner.connectionState = "unavailable";
  const failure = owner.nativeUnavailable();
  assertEquals(failure?.outcome, "rejected");
  assertEquals(failure?.code, "instance.unavailable");
  assertEquals(failure?.facts?.reason, "Authentication failed.");
  owner.connectionState = "reconnecting";
  assertEquals(owner.nativeUnavailable(), undefined);
});

test("supervised default emitting unavailable settles parked requests, marks stale authority, and keeps HTTP and secondary healthy", async () => {
  const root = await fixture();
  const settings = cfg();
  settings.server.port = 0;
  settings.auth.type = "none";
  settings.state.path = join(root, "state");
  let defaultSink: HarnessSink | undefined;
  const defaultHarness = harnessWith({
    start(sink) {
      defaultSink = sink;
      sink.connection("connecting");
      return Promise.resolve();
    },
  });
  const secondaryReady = Promise.withResolvers<void>();
  const secondaryHarness = harnessWith({
    start(sink) {
      sink.connection("connected");
      secondaryReady.resolve();
      return Promise.resolve();
    },
  });
  const db = new OtkDb(settings.state.path, [
    prefsMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const registry = new RpcRegistry(defaultHarness, db);
  const instances = new InstanceRegistry(
    { id: "host", kind: "stub" },
    defaultHarness,
  );
  const secondary = instances.add(
    { id: "secondary", kind: "stub" },
    secondaryHarness,
  );
  registerSessions(registry, defaultHarness);
  let requests: RequestCoordinator | undefined;
  const core = await startCore({
    cfg: settings,
    instances,
    store: db,
    prefs: new Prefs(db, prefsOptions),
    rpc: registry,
    staticRoot: root,
    bindInstanceLifecycle() {},
    bindRequestEffects: (owner) => requests = owner,
    diagnostic() {},
  });
  try {
    await bounded("secondary started", secondaryReady.promise);
    assert(requests);
    assert(defaultSink);
    const authorityEvents: Array<{ value: string; instance: string }> = [];
    const stopObserving = core.index.observeAuthority((value, instance) => {
      authorityEvents.push({ value, instance });
    });
    core.index.projectAuthority("current", "host");
    authorityEvents.length = 0;

    const ref = {
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      window: requests.window().id,
    };
    const parked = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<RequestEvent>();
    const recipient = {
      send(event: RequestEvent) {
        if (
          event.t === "request.progress" &&
          event.progress.code === "backend-unavailable"
        ) {
          parked.resolve();
        }
        if (event.t === "request.result") settled.resolve(event);
      },
      lease: {
        id: "socket",
        signal: new AbortController().signal,
        defer() {},
      },
    };
    await requests.accept("local", {
      t: "request",
      ref,
      method: "session.create",
      params: { directory: root, title: "Parked while supervised" },
    }, recipient);
    await bounded("request parked", parked.promise);

    defaultSink.connection("unavailable", {
      code: "authentication",
      text: "Authentication failed.",
    });
    const result = await bounded("parked request settled", settled.promise);
    stopObserving();
    assertEquals(result.t, "request.result");
    if (result.t === "request.result") {
      assertEquals(result.outcome.ok, false);
      if (!result.outcome.ok) {
        assertEquals(
          result.outcome.error.facts?.reason,
          "Authentication failed.",
        );
      }
    }
    assertEquals(instances.default.connectionState, "unavailable");
    assertEquals(instances.default.connectionProblem, {
      code: "authentication",
      text: "Authentication failed.",
    });
    assertEquals(authorityEvents, [{ value: "stale", instance: "host" }]);
    assertEquals(secondary.status, "started");
    assertEquals(secondary.nativeReady, true);

    const health = await fetch(
      `http://127.0.0.1:${core.server.addr.port}/api/health`,
    );
    await health.body?.cancel();
    assertEquals(health.status, 200);
  } finally {
    await core.stop();
  }
});

test("multi-instance permanent default start failure isolates default, preserves problem reason in settled parked request, and keeps secondary serving", async () => {
  const root = await fixture();
  const settings = cfg();
  settings.server.port = 0;
  settings.auth.type = "none";
  settings.state.path = join(root, "state");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const secondaryReady = Promise.withResolvers<void>();
  const phases: string[] = [];
  const defaultHarness = harnessWith({
    async start(sink) {
      sink.connection("connecting");
      entered.resolve();
      await release.promise;
      throw new FailureCause("private auth failure", {
        reason: "Default credentials rejected (401).",
      });
    },
  });
  const secondaryHarness = harnessWith({
    start(sink) {
      sink.connection("connected");
      secondaryReady.resolve();
      return Promise.resolve();
    },
  });
  const db = new OtkDb(settings.state.path, [
    prefsMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const registry = new RpcRegistry(defaultHarness, db);
  const instances = new InstanceRegistry(
    { id: "host", kind: "stub" },
    defaultHarness,
  );
  const secondary = instances.add(
    { id: "secondary", kind: "stub" },
    secondaryHarness,
  );
  registerSessions(registry, defaultHarness);
  let requests: RequestCoordinator | undefined;
  const order: string[] = [];
  const index = new IndexStore();
  const authorityEvents: Array<{ value: string; instance: string }> = [];
  const stopObserving = index.observeAuthority((value, instance) => {
    authorityEvents.push({ value, instance });
  });
  const starting = startCore({
    cfg: settings,
    instances,
    index,
    store: db,
    prefs: new Prefs(db, prefsOptions),
    rpc: registry,
    staticRoot: root,
    sources: [{
      listen: () => () => {},
      close() {},
      instanceConnection(id, state) {
        if (id === "host" && state === "unavailable") {
          order.push("connection:unavailable");
        }
      },
    }],
    bindInstanceLifecycle() {},
    bindRequestEffects: (owner) => requests = owner,
    phase: (name) => phases.push(name),
    diagnostic() {},
  });
  let core: Awaited<typeof starting> | undefined;
  try {
    await bounded("default start entered", entered.promise);
    await bounded("secondary started", secondaryReady.promise);
    assert(requests);
    const ref = {
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      window: requests.window().id,
    };
    const parked = Promise.withResolvers<void>();
    const settled = Promise.withResolvers<RequestEvent>();
    const recipient = {
      send(event: RequestEvent) {
        if (
          event.t === "request.progress" &&
          event.progress.code === "backend-unavailable"
        ) {
          parked.resolve();
        }
        if (event.t === "request.result") {
          order.push("request:settled");
          settled.resolve(event);
        }
      },
      lease: {
        id: "socket",
        signal: new AbortController().signal,
        defer() {},
      },
    };
    await requests.accept("local", {
      t: "request",
      ref,
      method: "session.create",
      params: { directory: root, title: "Parked during failing default start" },
    }, recipient);
    await bounded("request parked", parked.promise);

    release.resolve();
    core = await bounded(
      "startCore isolates multi-instance default failure",
      starting,
    );
    const result = await bounded("parked request settled", settled.promise);
    assertEquals(result.t, "request.result");
    if (result.t === "request.result") {
      assertEquals(result.outcome.ok, false);
      if (!result.outcome.ok) {
        assertEquals(
          result.outcome.error.facts?.reason,
          "Default credentials rejected (401).",
        );
      }
    }
    assertEquals(order, ["connection:unavailable", "request:settled"]);
    assertEquals(instances.default.status, "stopped");
    assertEquals(instances.default.connectionState, "unavailable");
    assertEquals(
      instances.default.connectionProblem?.text,
      "Default credentials rejected (401).",
    );
    assertEquals(
      authorityEvents.some((entry) =>
        entry.instance === "host" && entry.value === "stale"
      ),
      true,
    );
    assertEquals(secondary.status, "started");
    assertEquals(secondary.nativeReady, true);
    assertEquals(phases.includes("default-adapter-failed"), true);
    assertEquals(phases.includes("default-adapter-started"), false);

    const health = await fetch(
      `http://127.0.0.1:${core.server.addr.port}/api/health`,
    );
    await health.body?.cancel();
    assertEquals(health.status, 200);
  } finally {
    stopObserving();
    release.resolve();
    if (core) await core.stop();
    else await starting.then((c) => c.stop()).catch(() => {});
  }
});

test("attach(instances.default) emits connecting once and marks project authority stale", async () => {
  const root = await fixture();
  const settings = cfg();
  settings.server.port = 0;
  settings.auth.type = "none";
  settings.state.path = join(root, "state");
  const initialHarness = harnessWith({
    start(sink) {
      sink.connection("connected");
      return Promise.resolve();
    },
  });
  const replacementHarness = harnessWith({
    start() {
      return Promise.resolve();
    },
  });
  const db = new OtkDb(settings.state.path, [
    prefsMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const registry = new RpcRegistry(initialHarness, db);
  const instances = new InstanceRegistry(
    { id: "host", kind: "stub" },
    initialHarness,
  );
  let lifecycle: InstanceLifecycle | undefined;
  const defaultConnections: HarnessState[] = [];
  const instanceConnections: Array<{ id: string; state: HarnessState }> = [];
  const core = await startCore({
    cfg: settings,
    instances,
    store: db,
    prefs: new Prefs(db, prefsOptions),
    rpc: registry,
    staticRoot: root,
    sources: [{
      listen: () => () => {},
      close() {},
      connection(state) {
        defaultConnections.push(state);
      },
      instanceConnection(id, state) {
        instanceConnections.push({ id, state });
      },
    }],
    bindInstanceLifecycle(bound) {
      lifecycle = bound;
    },
    diagnostic() {},
  });
  try {
    assert(lifecycle);
    const authorityEvents: Array<{ value: string; instance: string }> = [];
    const stopObserving = core.index.observeAuthority((value, instance) => {
      authorityEvents.push({ value, instance });
    });
    core.index.projectAuthority("current", "host");
    authorityEvents.length = 0;
    defaultConnections.length = 0;
    instanceConnections.length = 0;

    const { next: replacement } = instances.replaceDefault(
      { id: "host", kind: "stub" },
      replacementHarness,
    );
    await lifecycle.attach(replacement);
    stopObserving();

    assertEquals(defaultConnections, ["connecting"]);
    assertEquals(instanceConnections, [{ id: "host", state: "connecting" }]);
    assertEquals(authorityEvents, [{ value: "stale", instance: "host" }]);
  } finally {
    await core.stop();
  }
});

test("multi-instance startCore aborts and rolls back when options.signal aborts during default start", async () => {
  const root = await fixture();
  const settings = cfg();
  settings.server.port = 0;
  settings.auth.type = "none";
  settings.state.path = join(root, "state");
  const entered = Promise.withResolvers<void>();
  const abort = new AbortController();
  let secondaryStopped = false;
  const defaultHarness = harnessWith({
    start() {
      entered.resolve();
      return new Promise<void>((_resolve, reject) => {
        abort.signal.addEventListener(
          "abort",
          () => reject(new Error("startup aborted")),
          { once: true },
        );
      });
    },
  });
  const secondaryHarness = harnessWith({
    start(sink) {
      sink.connection("connected");
      return Promise.resolve();
    },
    stop() {
      secondaryStopped = true;
      return Promise.resolve();
    },
  });
  const db = new OtkDb(settings.state.path, [
    prefsMigrations,
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const registry = new RpcRegistry(defaultHarness, db);
  const instances = new InstanceRegistry(
    { id: "host", kind: "stub" },
    defaultHarness,
  );
  instances.add({ id: "secondary", kind: "stub" }, secondaryHarness);
  const starting = startCore({
    cfg: settings,
    instances,
    store: db,
    prefs: new Prefs(db, prefsOptions),
    rpc: registry,
    staticRoot: root,
    signal: abort.signal,
    bindInstanceLifecycle() {},
    diagnostic() {},
  });
  await bounded("default start entered", entered.promise);
  abort.abort(new Error("cancelled"));
  await assertRejects(() => starting, Error);
  assertEquals(secondaryStopped, true);
});
