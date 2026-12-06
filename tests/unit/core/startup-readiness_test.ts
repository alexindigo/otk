// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { HarnessSink } from "@otk/harness";
import { FailureCause, type RequestEvent } from "@otk/protocol";
import {
  OtkDb,
  Prefs,
  prefsMigrations,
  Requests,
  requestsMigrations,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  InstanceRegistry,
  prefsOptions,
  registerSessions,
  type RequestCoordinator,
  RpcRegistry,
  startCore,
} from "../../../core/mod.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";

test("instance native readiness requires a connection and a running container", async () => {
  const harness = stub();
  const owner = InstanceRegistry.standalone(harness).default;
  owner.container = { status: "starting" };
  assertEquals(owner.nativeReady, false);
  assertEquals(owner.nativeUnavailable(), undefined);
  try {
    await owner.start({} as HarnessSink);
    owner.connectionState = "connected";
    assertEquals(owner.nativeReady, false);
    assertEquals(owner.nativeUnavailable(), undefined);
    owner.container = { status: "running" };
    assertEquals(owner.nativeReady, true);
    assertEquals(owner.nativeUnavailable(), undefined);
    owner.connectionState = "reconnecting";
    assertEquals(owner.nativeReady, false);
    assertEquals(owner.nativeUnavailable(), undefined);
    owner.container = { status: "stopped" };
    const failure = owner.nativeUnavailable();
    assertEquals(failure?.outcome, "rejected");
    assertEquals(failure?.code, "instance.unavailable");
  } finally {
    await owner.stop();
  }
});

for (const fail of [false, true]) {
  test(`cold session.create ${fail ? "fails definitively before cleanup" : "waits unfenced and dispatches once"}`, async () => {
    const root = await fixture(), settings = cfg();
    settings.server.port = 0;
    const pending = Promise.withResolvers<HarnessSink>();
    const opening = Promise.withResolvers<void>();
    const harness = stub();
    harness.core.start = (sink) => {
      pending.resolve(sink);
      return opening.promise;
    };
    let effects = 0;
    const create = harness.core.createSession;
    harness.core.createSession = (...args) => {
      effects++;
      return create(...args);
    };
    const db = new OtkDb(root, [
      prefsMigrations,
      requestsMigrations,
      sessionOwnersMigrations,
    ], { busyms: 5000 });
    const receipts = new Requests(db);
    const registry = new RpcRegistry(harness, db);
    const instances = InstanceRegistry.standalone(harness);
    registerSessions(registry, harness);
    let requests: RequestCoordinator | undefined;
    let closed = false;
    const service = startCore({
      cfg: settings,
      instances,
      store: db,
      prefs: new Prefs(db, prefsOptions),
      rpc: registry,
      staticRoot: root,
      sources: [{
        listen: () => () => {},
        close: () => {
          closed = true;
        },
      }],
      bindRequestEffects: (owner) => requests = owner,
      diagnostic() {},
    });
    const failure = new FailureCause("private diagnostic", {
      reason: "The native service refused to start.",
    });
    try {
      await Promise.race([pending.promise, service]);
      assert(requests);
      const ref = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        window: requests.window().id,
      };
      const key = {
        principal: "local",
        client_id: ref.clientID,
        intent_key: ref.key,
      };
      const waiting = Promise.withResolvers<void>();
      const events: RequestEvent[] = [];
      let stateAtResult: string | undefined;
      let closedAtResult: boolean | undefined;
      const recipient = {
        send(event: RequestEvent) {
          events.push(event);
          if (
            event.t === "request.result" ||
            event.t === "request.progress" &&
              event.progress.code === "backend-unavailable"
          ) {
            waiting.resolve();
          }
          if (event.t === "request.result") {
            stateAtResult = receipts.get(key)?.state;
            closedAtResult = closed;
          }
        },
        lease: {
          id: "socket",
          signal: new AbortController().signal,
          defer() {},
        },
      };
      const request = {
        t: "request" as const,
        ref,
        method: "session.create" as const,
        params: { directory: root, title: "Cold creation" },
      };
      await requests.accept("local", request, recipient);
      assertEquals(events[0]?.t, "request.accepted");
      await waiting.promise;
      // A parked intent does not hold an executing job or need its client
      // to send its parameters again. A connection alone isn't permission.
      await requests.idle();
      const sink = await pending.promise;
      sink.connection("connected");
      await requests.accept("local", {
        t: "request.resume",
        items: [{ ref, after: 0 }],
      }, recipient);
      await requests.accept("local", request, recipient);
      await requests.idle();
      assertEquals(effects, 0);
      assertEquals(receipts.get(key)?.dispatched_at, null);
      assertEquals(events.filter((event) => event.t === "request.result"), []);
      if (fail) {
        opening.reject(failure);
        await assertRejects(() => service, FailureCause);
        assertEquals(effects, 0);
        assertEquals(stateAtResult, "failed");
        assertEquals(closedAtResult, false);
        const result = events.find((event) => event.t === "request.result");
        assert(result && !result.outcome.ok);
        assertEquals(result.outcome.error.facts?.outcome, "rejected");
        assertEquals(result.outcome.error.facts?.reason, failure.facts.reason);
      } else {
        opening.resolve();
        await service;
        await requests.idle();
        assertEquals(stateAtResult, "succeeded");
        assert(receipts.get(key)?.dispatched_at != null);
        await requests.accept("local", {
          ...request,
          ref: { ...ref, id: crypto.randomUUID() },
        }, recipient);
        await requests.idle();
        assertEquals(effects, 1);
      }
    } finally {
      opening.resolve();
      const app = await service.catch(() => undefined);
      await app?.stop();
    }
  });
}
