// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { createDirectoryCatalogs } from "@otk/client";
import type { Harness } from "@otk/harness";
import {
  OtkDb,
  Requests,
  requestsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import {
  decideCatalogPublication,
  registerCatalogs,
} from "../../../core/features/catalogs.ts";
import {
  createCatalogCodecs,
  type DirectoryCatalog,
  type RequestEvent,
  type ServerFrame,
} from "@otk/protocol";
import { cfg, fixture } from "./support.ts";
import { test } from "../../support/resources.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { startInstance } from "../../../core/service.ts";
import { stub } from "./rpc_test.ts";

test("selected directory catalog operations stay on the selected session owner", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 5000,
  });
  const calls: string[] = [];
  const backend = (owner: string) =>
    stub({
      catalogs: {
        watch: (directory, _publish, signal) => {
          calls.push(`${owner}:watch:${directory}`);
          signal.addEventListener(
            "abort",
            () => calls.push(`${owner}:release`),
            { once: true },
          );
          return Promise.resolve({
            directory,
            generation: owner,
            revision: 0,
            paths: { style: "posix", separator: "/" },
            values: {},
          });
        },
        demand: () => {
          calls.push(`${owner}:demand`);
          return Promise.resolve();
        },
        refresh: () => {
          calls.push(`${owner}:refresh`);
          return Promise.resolve();
        },
      },
    });
  const host = backend("host"), other = backend("other");
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const runtime = instances.add({ id: "other", kind: "stub" }, other);
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(instances, ownership, { resolve: () => "host" });
  registerCatalogs(rpc, host, createCatalogCodecs(), 1);
  const selection = "tstv1-other", directory = "/p";
  const controller = new AbortController();
  const request = {
    id: "socket",
    signal: controller.signal,
    defer() {},
    publish() {},
    view: () => ({
      epoch: 1,
      directory,
      selected: selection,
      crumbs: [],
      rows: [],
    }),
  };
  try {
    assert(ownership.scope(runtime.publication()).claim(selection));
    await rpc.dispatch("catalogs.watch", { directory }, request);
    const preSession = await rpc.dispatch("catalogs.watch", {
      directory,
      placement: true,
    }, request);
    assertEquals(Reflect.get(preSession as object, "instance"), "host");
    await rpc.dispatch("catalogs.demand", {
      directory,
      kinds: ["models"],
      intent: "consumer",
    }, request);
    await rpc.dispatch("catalogs.refresh", { directory }, request);
    controller.abort();
    assertEquals(calls, [
      "other:watch:/p",
      "host:watch:/p",
      "other:demand",
      "other:refresh",
      "other:release",
      "host:release",
    ]);
  } finally {
    await db.close();
  }
});

test("native retained identities are partitioned at startup and refreshed for the next generation", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 5000,
  });
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const calls: unknown[] = [];
  const host = stub(), other = stub();
  let readHostDemand: (() => readonly string[] | undefined) | undefined;
  host.core.start = (sink) => {
    readHostDemand = () => sink.retainedSessions;
    calls.push(["host", sink.retainedSessions]);
    return Promise.resolve();
  };
  other.core.start = (sink) => {
    calls.push(["other", sink.retainedSessions]);
    return Promise.resolve();
  };
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const runtime = instances.add({ id: "other", kind: "stub" }, other);
  assert(ownership.scope(instances.default.publication()).claim("tstv1-host"));
  assert(ownership.scope(runtime.publication()).claim("tstv1-other"));
  const index = new IndexStore();
  const transport = {
    broadcast() {},
    transcriptInvalidated() {},
    content() {},
    publishHarness() {},
    connection() {},
  };
  const retained = ["tstv1-host", "tstv1-other", "tstv1-unproved"];
  const sources = [{
    listen: () => () => {},
    retained: () => retained,
  }];
  try {
    await startInstance(
      instances.default,
      index,
      ownership,
      transport,
      sources,
    );
    await startInstance(runtime, index, ownership, transport, sources);
    assertEquals(calls, [["host", ["tstv1-host"]], ["other", ["tstv1-other"]]]);
    assert(
      ownership.scope(instances.default.publication()).claim(
        "tstv1-queued-later",
      ),
    );
    retained.push("tstv1-queued-later");
    assertEquals(readHostDemand?.(), ["tstv1-host", "tstv1-queued-later"]);
  } finally {
    await instances.default.stop();
    await runtime.stop();
    await db.close();
  }
});
test("a settled catalog lease releases after result receipt without closing its socket", async () => {
  const db = new OtkDb(await fixture(), [requestsMigrations], { busyms: 5000 });
  let released = 0;
  const backend = {
    capabilities: {
      catalogs: {
        watch: (directory: string, _listener: unknown, signal: AbortSignal) => {
          signal.addEventListener("abort", () => {
            released++;
          }, { once: true });
          return Promise.resolve({
            directory,
            generation: "g",
            revision: 0,
            paths: { style: "posix", separator: "/" },
            values: {},
          });
        },
        refresh: () => Promise.resolve(),
      },
    },
  } as unknown as Harness;
  const rpc = new RpcRegistry(backend, db);
  registerCatalogs(rpc, backend, createCatalogCodecs(), 1);
  const coordinator = new RequestCoordinator({
    registry: rpc,
    receipts: new Requests(db),
    policy: cfg().requests,
  });
  await coordinator.start();
  const events: RequestEvent[] = [],
    frames: ServerFrame[] = [],
    callbacks = new Set<() => void>();
  const recipient = {
    send: (event: RequestEvent) => {
      events.push(event);
    },
    lease: {
      id: "socket",
      signal: new AbortController().signal,
      publish: (frame: ServerFrame) => {
        frames.push(frame);
      },
      defer: (release: () => void) => {
        callbacks.add(release);
        return () => {
          callbacks.delete(release);
        };
      },
    },
  };
  const ref = {
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    id: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  try {
    await coordinator.accept("local", {
      t: "request",
      ref,
      method: "catalogs.watch",
      params: { directory: "/p" },
    }, recipient);
    await coordinator.idle();
    const result = events.findLast((event) => event.t === "request.result")!;
    assertEquals(result.t, "request.result");
    if (!("seq" in result)) throw new Error("Missing result sequence");
    await coordinator.accept("local", {
      t: "request.received",
      refs: [{ ref, seq: result.seq }],
    }, recipient);
    assertEquals(released, 0);
    await coordinator.accept(
      "local",
      { t: "request.release", refs: [ref] },
      recipient,
    );
    assertEquals(released, 1);
    assertEquals(callbacks.size, 0);
    await coordinator.accept(
      "local",
      { t: "request.release", refs: [ref] },
      recipient,
    );
    assertEquals(released, 1);
  } finally {
    await coordinator.stop();
    await db.close();
  }
});
test("2.214: a lease scoped to an instance publishes that instance beside unavailable siblings", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 5000,
  });
  const catalog = (directory: string) => ({
    directory,
    generation: "g",
    revision: 1,
    paths: { style: "posix" as const, separator: "/" as const },
    values: {
      models: {
        state: "ready" as const,
        revision: 1,
        value: {
          providers: [{ id: "p", name: "P", models: [] }],
          defaultState: "unknown" as const,
        },
      },
    },
  });
  const host = stub({
    catalogs: {
      watch: (directory, publish) => {
        queueMicrotask(() => publish(catalog(directory)));
        return Promise.resolve(catalog(directory));
      },
      demand: () => Promise.resolve(),
      refresh: () => Promise.resolve(),
    },
  });
  // The roster advertises a needs-recovery sibling (live: Legacy Other), but
  // only one runtime can serve; the client therefore names its target.
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  instances.unavailable.set("other", {
    id: "other",
    kind: "opencode-in-docker",
    version: "",
    label: "Legacy Other",
    status: "reconnecting",
    capabilities: [],
  });
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const rpc = new RpcRegistry(host, db);
  rpc.bindSessions(instances, ownership, { resolve: () => "host" });
  registerCatalogs(rpc, host, createCatalogCodecs(), 100);
  const frames: ServerFrame[] = [];
  const controller = new AbortController();
  const request = {
    id: "socket",
    signal: controller.signal,
    defer() {},
    publish: (frame: ServerFrame) => {
      frames.push(frame);
    },
    view: () => ({ epoch: 1, crumbs: [], rows: [] }),
  };
  try {
    const result = await rpc.dispatch("catalogs.watch", {
      directory: "/p",
      instance: "host",
    }, request);
    await Promise.resolve();
    assertEquals(Reflect.get(result as object, "instance"), "host");
    assertEquals(
      frames.map((frame) =>
        frame.t === "catalog.snapshot"
          ? [frame.t, frame.catalog.instance]
          : frame.t === "catalog.chunk"
          ? [frame.t, frame.instance]
          : [frame.t]
      ),
      [["catalog.snapshot", "host"], ["catalog.chunk", "host"]],
    );
  } finally {
    controller.abort();
    await db.close();
  }
});

test("initial ready models and agents catalog from port.watch publishes chunks without listener invocation", async () => {
  const db = new OtkDb(await fixture(), [requestsMigrations], { busyms: 5000 });
  const modelsValue = {
    providers: [{
      id: "prov",
      name: "Provider",
      models: [{
        id: "m-1",
        name: "Model One",
        variants: [],
        status: "active" as const,
        free: false,
      }],
    }],
    defaultState: "unknown" as const,
  };
  const agentsValue = [{
    id: "build",
    name: "Build",
    primary: true,
    mention: true,
  }];
  let demands = 0;
  const backend = {
    capabilities: {
      catalogs: {
        watch: (directory: string): Promise<DirectoryCatalog> =>
          Promise.resolve({
            directory,
            generation: "g-ready",
            revision: 1,
            paths: { style: "posix", separator: "/" },
            values: {
              models: {
                state: "ready",
                revision: 1,
                value: modelsValue,
              },
              agents: {
                state: "ready",
                revision: 1,
                value: agentsValue,
              },
            },
          }),
        demand: () => {
          demands++;
          return Promise.resolve();
        },
        refresh: () => Promise.resolve(),
      },
    },
  } as unknown as Harness;
  const codecs = createCatalogCodecs();
  const rpc = new RpcRegistry(backend, db);
  registerCatalogs(rpc, backend, codecs, 100);
  const coordinator = new RequestCoordinator({
    registry: rpc,
    receipts: new Requests(db),
    policy: cfg().requests,
  });
  await coordinator.start();
  const frames: ServerFrame[] = [];
  const pending = new Map<
    string,
    PromiseWithResolvers<DirectoryCatalog>
  >();
  const socket = new AbortController();
  const client = createDirectoryCatalogs({
    codecs,
    watch: (directory) => {
      const ref = {
        clientID: crypto.randomUUID(),
        key: crypto.randomUUID(),
        id: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      const deferred = Promise.withResolvers<DirectoryCatalog>();
      pending.set(ref.key, deferred);
      void coordinator.accept("local", {
        t: "request",
        ref,
        method: "catalogs.watch",
        params: { directory },
      }, recipient);
      return {
        result: deferred.promise,
        release: () => {
          void coordinator.accept("local", {
            t: "request.release",
            refs: [ref],
          }, recipient);
        },
      };
    },
    demand: async (directory, kinds, intent) => {
      await rpc.dispatch("catalogs.demand", { directory, kinds, intent });
    },
    refresh: () => Promise.resolve(),
  });
  const recipient = {
    send: (event: RequestEvent) => {
      if (event.t === "request.result" && event.outcome.ok) {
        const resolver = pending.get(event.ref.key);
        if (resolver) {
          pending.delete(event.ref.key);
          resolver.resolve(event.outcome.result as DirectoryCatalog);
        }
      }
    },
    lease: {
      id: "socket",
      signal: socket.signal,
      publish: (frame: ServerFrame) => {
        frames.push(frame);
        client.receive(frame);
      },
      defer: () => () => {},
    },
  };
  const lease = client.acquire("/p");
  try {
    await coordinator.idle();
    await lease.ready();
    const models = lease.view("models");
    const agents = lease.view("agents");
    assertEquals(models.state, { tag: "ready", value: modelsValue });
    assertEquals(agents.state, { tag: "ready", value: agentsValue });
    assertEquals(
      frames.filter((frame) =>
        frame.t === "catalog.chunk" && frame.last &&
        (frame.kind === "models" || frame.kind === "agents")
      ).map((frame) => frame.t === "catalog.chunk" ? frame.kind : ""),
      ["models", "agents"],
    );
    await lease.ready("models");
    await lease.ready("agents");
    assertEquals(models.state, { tag: "ready", value: modelsValue });
    assertEquals(agents.state, { tag: "ready", value: agentsValue });
    assertEquals(demands, 2);
  } finally {
    lease.release();
    client.stop();
    socket.abort();
    await coordinator.stop();
    await db.close();
  }
});

test("older initial port.watch return does not clobber or duplicate a newer listener publication", async () => {
  const db = new OtkDb(await fixture(), [requestsMigrations], { busyms: 5000 });
  const modelCatalog = (id: string) => ({
    providers: [{
      id: "prov",
      name: "Provider",
      models: [{
        id,
        name: id,
        variants: [],
        status: "active" as const,
        free: false,
      }],
    }],
    defaultState: "unknown" as const,
  });
  const olderCatalog = (directory: string): DirectoryCatalog => ({
    directory,
    generation: "g-race",
    revision: 1,
    paths: { style: "posix", separator: "/" },
    values: {
      models: { state: "ready", revision: 1, value: modelCatalog("m-old") },
    },
  });
  const newerCatalog = (directory: string): DirectoryCatalog => ({
    directory,
    generation: "g-race",
    revision: 2,
    paths: { style: "posix", separator: "/" },
    values: {
      models: { state: "ready", revision: 2, value: modelCatalog("m-new") },
    },
  });
  const nextCatalog = (directory: string): DirectoryCatalog => ({
    directory,
    generation: "g-race",
    revision: 3,
    paths: { style: "posix", separator: "/" },
    values: {
      models: { state: "ready", revision: 3, value: modelCatalog("m-next") },
    },
  });
  let notify: ((catalog: DirectoryCatalog) => void) | undefined;
  const backend = {
    capabilities: {
      catalogs: {
        watch: (
          directory: string,
          listener: (catalog: DirectoryCatalog) => void,
        ): Promise<DirectoryCatalog> => {
          notify = listener;
          listener(newerCatalog(directory));
          return Promise.resolve(olderCatalog(directory));
        },
        demand: () => Promise.resolve(),
        refresh: () => Promise.resolve(),
      },
    },
  } as unknown as Harness;
  const codecs = createCatalogCodecs();
  const rpc = new RpcRegistry(backend, db);
  registerCatalogs(rpc, backend, codecs, 100);
  const coordinator = new RequestCoordinator({
    registry: rpc,
    receipts: new Requests(db),
    policy: cfg().requests,
  });
  await coordinator.start();
  const frames: ServerFrame[] = [];
  const pending = new Map<
    string,
    PromiseWithResolvers<DirectoryCatalog>
  >();
  const socket = new AbortController();
  let receipt: DirectoryCatalog | undefined;
  const client = createDirectoryCatalogs({
    codecs,
    watch: (directory) => {
      const ref = {
        clientID: crypto.randomUUID(),
        key: crypto.randomUUID(),
        id: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      const deferred = Promise.withResolvers<DirectoryCatalog>();
      pending.set(ref.key, deferred);
      void coordinator.accept("local", {
        t: "request",
        ref,
        method: "catalogs.watch",
        params: { directory },
      }, recipient);
      return {
        result: deferred.promise,
        release: () => {
          void coordinator.accept("local", {
            t: "request.release",
            refs: [ref],
          }, recipient);
        },
      };
    },
    demand: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
  });
  const recipient = {
    send: (event: RequestEvent) => {
      if (event.t === "request.result" && event.outcome.ok) {
        const resolver = pending.get(event.ref.key);
        if (resolver) {
          pending.delete(event.ref.key);
          receipt = event.outcome.result as DirectoryCatalog;
          resolver.resolve(receipt);
        }
      }
    },
    lease: {
      id: "socket",
      signal: socket.signal,
      publish: (frame: ServerFrame) => {
        frames.push(frame);
        client.receive(frame);
      },
      defer: () => () => {},
    },
  };
  const lease = client.acquire("/p");
  try {
    await coordinator.idle();
    await lease.ready();
    assertEquals(receipt?.revision, 2);
    assertEquals(
      frames.map((frame) =>
        frame.t === "catalog.snapshot"
          ? [frame.t, frame.catalog.revision]
          : frame.t === "catalog.chunk"
          ? [frame.t, frame.revision, frame.last]
          : [frame.t]
      ),
      [
        ["catalog.snapshot", 2],
        ["catalog.chunk", 2, true],
      ],
    );
    assertEquals(lease.view("models").state, {
      tag: "ready",
      value: modelCatalog("m-new"),
    });
    notify!(nextCatalog("/p"));
    assertEquals(lease.view("models").state, {
      tag: "ready",
      value: modelCatalog("m-next"),
    });
  } finally {
    lease.release();
    client.stop();
    socket.abort();
    await coordinator.stop();
    await db.close();
  }
});

test("decideCatalogPublication classifies initial watch results, duplicates, and stale revisions", () => {
  const modelsValue = {
    providers: [{ id: "p", name: "P", models: [] }],
    defaultState: "unknown" as const,
  };
  const make = (
    generation: string,
    revision: number,
    values: DirectoryCatalog["values"],
  ): DirectoryCatalog => ({
    directory: "/p",
    generation,
    revision,
    paths: { style: "posix", separator: "/" },
    values,
  });
  const readyV1 = make("g1", 1, {
    models: { state: "ready", revision: 1, value: modelsValue },
  });
  const refreshingV0 = make("g1", 0, {
    models: {
      state: "digesting",
      transferState: "refreshing",
      revision: 0,
      value: modelsValue,
    },
  });
  const digestingV0 = make("g1", 0, {
    models: { state: "digesting", revision: 0 },
  });
  const readyV2 = make("g1", 2, {
    models: { state: "ready", revision: 2, value: modelsValue },
  });
  const resetG2 = make("g2", 0, {
    models: { state: "ready", revision: 0, value: modelsValue },
  });

  assertEquals(
    decideCatalogPublication(undefined, readyV1, "initial"),
    "publish",
  );
  assertEquals(
    decideCatalogPublication(undefined, refreshingV0, "initial"),
    "publish",
  );
  assertEquals(
    decideCatalogPublication(undefined, digestingV0, "initial"),
    "receipt-only",
  );
  assertEquals(decideCatalogPublication(readyV1, readyV1, "listener"), "skip");
  assertEquals(decideCatalogPublication(readyV1, readyV1, "initial"), "skip");
  assertEquals(decideCatalogPublication(readyV2, readyV1, "initial"), "skip");
  assertEquals(decideCatalogPublication(readyV2, readyV1, "listener"), "skip");
  assertEquals(decideCatalogPublication(resetG2, readyV2, "initial"), "skip");
  assertEquals(
    decideCatalogPublication(readyV2, resetG2, "listener"),
    "publish",
  );
  assertEquals(
    decideCatalogPublication(readyV1, readyV2, "listener"),
    "publish",
  );
  assertEquals(
    decideCatalogPublication(digestingV0, readyV1, "initial"),
    "publish",
  );
  assertEquals(
    decideCatalogPublication(
      readyV1,
      make("g1", 1, { models: { state: "digesting", revision: 0 } }),
      "initial",
    ),
    "skip",
  );
});

test("files-only catalogs.watch returns an explicit retain acknowledgement without fake digesting values", async () => {
  const db = new OtkDb(await fixture(), [requestsMigrations], { busyms: 5000 });
  const frames: ServerFrame[] = [];
  const backend = {
    capabilities: {
      catalogs: {
        watch: (
          directory: string,
          _listener: (catalog: DirectoryCatalog) => void,
          _signal: AbortSignal,
          files?: true,
        ): Promise<DirectoryCatalog> => {
          assertEquals(files, true);
          return Promise.resolve({
            directory,
            generation: "g-files",
            revision: 3,
            paths: { style: "posix", separator: "/" },
            values: {
              models: {
                state: "ready",
                revision: 2,
                value: {
                  providers: [{ id: "p", name: "P", models: [] }],
                  defaultState: "unknown",
                },
              },
              files: {
                state: "digesting",
                revision: 1,
              },
            },
          });
        },
        demand: () => Promise.resolve(),
        refresh: () => Promise.resolve(),
      },
    },
  } as unknown as Harness;
  const rpc = new RpcRegistry(backend, db);
  registerCatalogs(rpc, backend, createCatalogCodecs(), 100);
  const controller = new AbortController();
  try {
    const result = await rpc.dispatch("catalogs.watch", {
      directory: "/p",
      files: true,
    }, {
      id: "socket",
      signal: controller.signal,
      defer() {},
      publish: (frame: ServerFrame) => frames.push(frame),
      view: () => ({ epoch: 1, crumbs: [], rows: [] }),
    });
    assertEquals(result, {
      retained: "files",
      directory: "/p",
      instance: "host",
      generation: "g-files",
      revision: 3,
    });
    assertEquals(frames, []);
  } finally {
    controller.abort();
    await db.close();
  }
});
