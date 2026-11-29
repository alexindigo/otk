// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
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
import { registerCatalogs } from "../../../core/features/catalogs.ts";
import {
  createCatalogCodecs,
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
    db.close();
  }
});

test("native retained identities are partitioned before startup", async () => {
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 5000,
  });
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const calls: unknown[] = [];
  const host = stub(), other = stub();
  host.core.start = (sink) => {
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
    content() {},
    publishHarness() {},
    connection() {},
  };
  const sources = [{
    listen: () => () => {},
    retained: () => ["tstv1-host", "tstv1-other", "tstv1-unproved"],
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
  } finally {
    await instances.default.stop();
    await runtime.stop();
    db.close();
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
    db.close();
  }
});
