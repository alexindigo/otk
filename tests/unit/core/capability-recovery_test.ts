// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { HarnessSink } from "@otk/harness";
import { OperationFailure, type RequestEvent } from "@otk/protocol";
import {
  OtkDb,
  Requests,
  requestsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { InstanceRegistry } from "../../../core/instances.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import {
  registerPrompt,
  registerRevert,
  RpcRegistry,
} from "../../../core/mod.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";

test("capability recovery reopens the original owner and settles Restore without redispatch", async () => {
  const trace: unknown[] = [];
  let disconnect = () => {};
  const id = "tstv1-restored";
  const db = new OtkDb(await fixture(), [
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const receipts = new Requests(db);
  const host = stub({
    restore: {
      restore: () => Promise.reject(new Error("unexpected host restore")),
      settle: () => {
        trace.push("host.settle");
        return Promise.reject(new Error("unexpected host settlement"));
      },
    },
  });
  const session = await host.core.getSession(id);
  host.core.getSession = () => {
    trace.push("host.getSession");
    return Promise.resolve(session);
  };
  const other = stub({
    revertCode: {
      revert: () => Promise.reject(new Error("unexpected code revert")),
    },
    restore: {
      async restore(id, operation) {
        trace.push(["other.restore", id]);
        assert(operation);
        await operation.beforeEffect();
        await operation.checkpoint("session-boundary-intent", {
          kind: "session-boundary-intent",
          value: { sessionID: id, messageID: null, mode: "restore", after: 42 },
        });
        disconnect();
        throw new OperationFailure(
          "unknown",
          "native.connection",
          new Error("lost clear reply"),
        );
      },
      settle: (id, after, operation) => {
        assert(operation?.signal);
        trace.push(["other.settle", id, after]);
        return Promise.resolve(session);
      },
    },
  });
  other.core.getSession = (id, signal) => {
    assert(signal);
    trace.push(["other.getSession", id]);
    return Promise.resolve(session);
  };
  function compose() {
    const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
    const runtime = instances.add({ id: "other", kind: "stub" }, other);
    const ownership = new OwnershipMap(new SessionOwners(db), () => {});
    const registry = new RpcRegistry(host, db);
    registerRevert(registry);
    registry.bindSessions(instances, ownership);
    const diagnostics: unknown[][] = [];
    const coordinator = new RequestCoordinator({
      registry,
      receipts,
      policy: cfg().requests,
      diagnostic: (...args) => diagnostics.push(args),
    });
    return { coordinator, ownership, runtime, diagnostics };
  }
  let app = compose();
  try {
    await app.runtime.start({} as HarnessSink);
    app.runtime.connectionState = "connected";
    const owner = app.runtime;
    disconnect = () => owner.connectionState = "reconnecting";
    assert(app.ownership.scope(app.runtime.publication()).claim(id));
    await app.coordinator.start();
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: app.coordinator.window().id,
    };
    const events: RequestEvent[] = [];
    const recipient = {
      send: (event: RequestEvent) => events.push(event),
      lease: { id: "socket", signal: new AbortController().signal, defer() {} },
    };
    await app.coordinator.accept("local", {
      t: "request",
      ref,
      method: "session.restore",
      params: { sessionID: id },
    }, recipient);
    await app.coordinator.idle();
    const recordKey = {
      principal: "local",
      client_id: ref.clientID,
      intent_key: ref.key,
    };
    assertEquals(receipts.get(recordKey)?.state, "reconciling");
    assertEquals(
      JSON.parse(receipts.get(recordKey)!.receipt_json!).mode,
      "restore",
    );
    const diagnostics = app.diagnostics;
    await app.coordinator.stop();
    await owner.stop();
    app = compose();
    assertEquals(app.ownership.get(id), "other");
    await app.coordinator.start();
    await app.coordinator.accept("local", {
      t: "request.resume",
      items: [{ ref, after: 0 }],
    }, recipient);
    await app.coordinator.idle();
    const result = events.at(-1);
    assert(result?.t === "request.result" && result.outcome.ok);
    assertEquals(result.outcome.result, session);
    assertEquals(trace, [["other.restore", id], ["other.getSession", id], [
      "other.settle",
      id,
      42,
    ]]);
    assert(
      diagnostics.some(([id, cause, method]) =>
        typeof id === "string" && (cause as Error).cause instanceof Error &&
        method === "session.restore"
      ),
    );
    assertEquals(
      JSON.parse(receipts.get(recordKey)!.receipt_json!).mode,
      "restore",
    );
  } finally {
    await app.coordinator.stop();
    await db.close();
  }
});

test("capability effects prove a cold owner before the fence and do not dispatch to a retired lifetime", async () => {
  const id = "tstv1-cold";
  let calls = 0;
  const trace: unknown[] = [];
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 5000,
  });
  const host = stub({
    prompt: {
      prompt: () => Promise.resolve(),
      abort: () => {
        calls++;
        return Promise.resolve();
      },
    },
  }, trace);
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, host);
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const registry = new RpcRegistry(host, db);
  registerPrompt(registry);
  registry.bindSessions(instances, ownership);
  try {
    await instances.default.start({} as HarnessSink);
    instances.default.connectionState = "connected";
    assertEquals(ownership.get(id), undefined);
    const run = registry.prepare("session.abort", { sessionID: id });
    const failure = await assertRejects(() =>
      run.run({
        signal: new AbortController().signal,
        key: { key: "intent", clientID: "client", window: "window" },
        progress() {},
        beforeEffect() {
          assertEquals(ownership.get(id), "host");
          instances.default.retirePublications();
          return Promise.resolve();
        },
        checkpoint: () => Promise.resolve(),
        local() {
          throw new Error("Unexpected local effect");
        },
      }), OperationFailure);
    assertEquals(failure.outcome, "rejected");
    assertEquals(failure.code, "instance.unavailable");
    assertEquals(trace, [["identities", [id]]]);
    assertEquals(calls, 0);
  } finally {
    await instances.default.stop();
    await db.close();
  }
});
