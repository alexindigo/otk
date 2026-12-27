// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { RequestTracker } from "@otk/client";
import type { Harness } from "@otk/harness";
import {
  canonicalRequest,
  FETCH_SLOTS,
  type RequestControl,
  type RequestEvent,
} from "@otk/protocol";
import { OtkDb, Requests, requestsMigrations } from "@otk/store";
import { RequestCoordinator, RpcRegistry } from "../../../core/mod.ts";
import { cfg } from "../../support/config.ts";
import { tempDir, test } from "../../support/resources.ts";
import { servingProbe } from "../../support/serving-probe.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "qualification.read": { params: { index: number }; result: string };
  }
}

test("one background slot and bounded reconnect batches settle every read in order", async () => {
  const db = new OtkDb(await tempDir("rq-scale-"), [requestsMigrations], {
    busyms: 5000,
  });
  const registry = new RpcRegistry({} as Harness, db),
    receipts = new Requests(db);
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const indices = Array.from({ length: 65 }, (_, index) => index);
  let calls = 0, active = 0, peak = 0;
  registry.register("qualification.read", {
    params: (p) => ({ index: Number(p.index) }),
    execution: {
      kind: "read",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler: async (_ctx, p) => {
      calls++;
      peak = Math.max(peak, ++active);
      entered.resolve();
      try {
        await held.promise;
        return `${p.index}:` + "provider-only-body".repeat(128);
      } finally {
        active--;
      }
    },
  });
  const policy = {
    ...cfg().requests,
    maxpending: 64,
    resumebatch: 7,
    resultbytes: 128,
  };
  const coordinator = new RequestCoordinator({ registry, receipts, policy });
  const probe = servingProbe(),
    frames: RequestControl[] = [],
    events: RequestEvent[] = [];
  let consumer = {
    send(event: RequestEvent) {
      events.push(event);
      tracker.receive(event);
    },
    lease: { id: "first", signal: new AbortController().signal, defer() {} },
  };
  const deliveries: Promise<void>[] = [];
  const tracker = new RequestTracker({
    kind: () => "read",
    send: (frame) => {
      frames.push(frame);
      deliveries.push(coordinator.accept("scale", frame, consumer));
    },
  });
  await coordinator.start();
  const window = coordinator.window();
  tracker.connect(window, policy.resumebatch);
  try {
    const operations = indices.map((index) =>
      tracker.start("qualification.read", { index })
    );
    await Promise.all(deliveries);
    await entered.promise;
    assertEquals(FETCH_SLOTS.background, 1);
    assertEquals(calls, 1);
    assert(
      operations.every((operation) =>
        !["failed", "succeeded"].includes(operation.state.phase)
      ),
    );
    const keys = operations.map((operation) => operation.state.ref.key);
    assertEquals(new Set(keys).size, 65);
    assertEquals(
      events.filter((event) => event.t === "request.accepted").map((event) =>
        event.ref.key
      ),
      keys.slice(0, 1),
    );
    coordinator.detach(consumer);
    tracker.disconnect();
    consumer = { ...consumer, lease: { ...consumer.lease, id: "replacement" } };
    const reconnectStart = frames.length;
    // Reattaching inside one server window resumes, rather than renewing reads
    // into a newly-created window as after a server replacement.
    tracker.connect(window, policy.resumebatch);
    await Promise.all(deliveries);
    const resumes = frames.slice(reconnectStart).filter((frame) =>
      frame.t === "request.resume"
    );
    assertEquals(
      resumes.flatMap((frame) => frame.items.map(({ ref }) => ref.key)),
      keys,
    );
    assert(resumes.every((frame) => frame.items.length <= policy.resumebatch));
    assertEquals(calls, 1, "Reconnection does not start a second read");
    held.resolve();
    await coordinator.idle();
    assertEquals(events.filter((event) => event.t === "request.rejected"), []);
    assertEquals(
      events.filter((event) => event.t === "request.result" && event.outcome.ok)
        .map((event) => event.ref.key),
      keys,
    );
    const results = await Promise.all(
      operations.map((operation) => operation.result),
    );
    assertEquals(
      results,
      indices.map((index) => `${index}:` + "provider-only-body".repeat(128)),
    );
    assertEquals(peak, FETCH_SLOTS.background);
    assertEquals(calls, 65, "Reconnection joins the original read generation");
    assert(
      operations.every((operation) => operation.state.phase === "succeeded"),
    );
    assertEquals(receipts.inFlight(undefined, 128), []);
    const persisted = db.connection.prepare(
      "SELECT receipt_json FROM request_receipts",
    ).all();
    assertEquals(
      JSON.stringify(persisted).includes("provider-only-body"),
      false,
    );
    const sample = operations[0].state.ref;
    // A consumer resupplies its captured read parameters under the same key;
    // body/parameters are not reconstructed from a metadata-only receipt.
    const replay: RequestEvent[] = [];
    await coordinator.accept("scale", {
      t: "request",
      ref: { ...sample, id: crypto.randomUUID() },
      method: "qualification.read",
      params: { index: 0 },
    }, { ...consumer, send: (event) => replay.push(event) });
    await coordinator.idle();
    const result = replay.at(-1);
    assert(result?.t === "request.result" && result.outcome.ok);
    assertEquals(result.outcome.result, results[0]);
    assertEquals(calls, 66);
    console.info("Request scale measurements", {
      requests: 65,
      resumeFrames: resumes.length,
      maxLagMs: Math.max(...probe.samples.map((s) => s.ms)),
      resultBytes: results[0].length,
    });
  } finally {
    held.resolve();
    tracker.stop();
    await coordinator.stop();
    probe.stop();
    await db.close();
  }
});

test("distinct valid inputs queue without an aggregate refusal and oversized controls still reject", async () => {
  const db = new OtkDb(await tempDir("rq-bytes-"), [requestsMigrations], {
    busyms: 5000,
  });
  const registry = new RpcRegistry({} as Harness, db);
  const inputs = [0, 1, 2].map((index) => ({ index }));
  const permits = inputs.map(() => ({
    entered: Promise.withResolvers<void>(),
    held: Promise.withResolvers<void>(),
  }));
  const calls: number[] = [];
  registry.register("qualification.read", {
    params: (p) => ({ index: Number(p.index) }),
    execution: {
      kind: "read",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler: async (_ctx, { index }) => {
      const permit = permits[calls.length];
      calls.push(index);
      permit.entered.resolve();
      await permit.held.promise;
      return "complete";
    },
  });
  const policy = {
    ...cfg().requests,
    inputbytes: 25,
    maxpending: 2,
    resumebatch: 2,
  };
  const coordinator = new RequestCoordinator({
    registry,
    receipts: new Requests(db),
    policy,
  });
  await coordinator.start();
  const events: RequestEvent[] = [];
  const recipient = {
    send: (event: RequestEvent) => events.push(event),
    lease: { id: "bytes", signal: new AbortController().signal, defer() {} },
  };
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  try {
    const encoder = new TextEncoder();
    const sizes = inputs.map((params) =>
      encoder.encode(canonicalRequest(params)).byteLength
    );
    assert(sizes.every((size) => size <= policy.inputbytes));
    assert(sizes.reduce((total, size) => total + size, 0) > policy.inputbytes);
    const refs = inputs.map(() => ({ ...ref, key: crypto.randomUUID() }));
    for (const params of inputs) {
      await coordinator.accept("bytes", {
        t: "request",
        ref: refs[params.index],
        method: "qualification.read",
        params,
      }, recipient);
      // Capture both queued inputs while the first read still holds its permit.
      if (params.index === 0) await permits[0].entered.promise;
    }
    assertEquals(calls, [0]);
    assertEquals(
      events.filter((event) => event.t === "request.accepted").map((event) =>
        event.ref.key
      ),
      [refs[0].key],
    );
    assertEquals(events.filter((event) => event.t === "request.rejected"), []);
    await coordinator.accept("bytes", {
      t: "request",
      ref,
      method: "qualification.read",
      params: { index: 1, padding: "over budget".repeat(5) },
    }, recipient);
    const oversized = events.at(-1);
    assert(oversized?.t === "request.rejected");
    assertEquals(oversized.ref, ref);
    assertEquals(oversized.error.code, "request.payload-too-large");
    await assertRejects(
      () =>
        coordinator.accept("bytes", {
          t: "request.resume",
          items: Array.from({ length: 3 }, () => ({ ref, after: 0 })),
        }, recipient),
      TypeError,
      "batch too large",
    );
    for (const [index, permit] of permits.entries()) {
      await permit.entered.promise;
      assertEquals(calls, inputs.slice(0, index + 1).map((p) => p.index));
      assertEquals(
        events.filter((event) => event.t === "request.accepted").map((event) =>
          event.ref.key
        ),
        refs.slice(0, index + 1).map(({ key }) => key),
      );
      permit.held.resolve();
    }
    await coordinator.idle();
    assertEquals(calls, [0, 1, 2]);
    assertEquals(
      events.filter((event) => event.t === "request.rejected"),
      [oversized],
    );
    assertEquals(
      events.filter((event) => event.t === "request.result" && event.outcome.ok)
        .map((event) => event.ref.key),
      refs.map(({ key }) => key),
    );
  } finally {
    for (const permit of permits) permit.held.resolve();
    await coordinator.stop();
    await db.close();
  }
});
