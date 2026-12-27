// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  OtkDb,
  Requests,
  requestsMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import {
  mappedReceipt,
  nativeEffect,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import type { Harness } from "@otk/harness";
import type { RequestEvent } from "@otk/protocol";
import { encodeContractCheckpoint } from "../../../core/reports/checkpoint.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "requests.example": { params: { title: string }; result: string };
    "requests.observe": { params: { title: string }; result: string };
    "requests.local": { params: { title: string }; result: string };
    "requests.barrier": { params: { title: string }; result: string };
  }
  interface RequestReceipts {
    "example-id": { id: string };
  }
}

test("the request coordinator stores an opaque contract checkpoint independently of a feature encoder", async function testContractCheckpointCustody() {
  const db = new OtkDb(await fixture(), [requestsMigrations], { busyms: 5000 });
  const receipts = new Requests(db);
  const registry = new RpcRegistry({} as Harness, db);
  const observed = Promise.withResolvers<unknown>();
  const payload = {
    kind: "example.unrecognized",
    data: { values: [1, "opaque"] },
  };
  registry.register("requests.example", {
    params: function params(p) {
      return { title: String(p.title) };
    },
    execution: {
      kind: "native",
      scope: function scope() {
        return {};
      },
      receipt: function receipt(id) {
        return { kind: "example-id", value: { id } };
      },
      recover: function recover() {
        return Promise.resolve({ state: "reload" });
      },
    },
    async handler(ctx, p) {
      const operation = ctx.execution!;
      await operation.beforeEffect();
      const receipt = encodeContractCheckpoint(
        payload,
        function diagnostic(value) {
          throw value;
        },
      );
      await operation.checkpoint(receipt.kind, receipt);
      const row = receipts.get({
        principal: "local",
        client_id: operation.key.clientID,
        intent_key: operation.key.key,
      });
      observed.resolve(
        row && { kind: row.receipt_kind, value: JSON.parse(row.receipt_json!) },
      );
      return p.title;
    },
  });
  const coordinator = new RequestCoordinator({
    registry,
    receipts,
    policy: {
      windowms: 10000,
      retentionms: 10000,
      maxpending: 8,
      inputbytes: 10000,
      resultbytes: 10000,
      resumebatch: 8,
      sweepbatch: 8,
      livenessms: 1000,
      stoppingms: 1000,
    },
  });
  await coordinator.start();
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: coordinator.window().id,
  };
  const events: RequestEvent[] = [];
  const recipient = {
    send(event: RequestEvent) {
      events.push(event);
    },
    lease: { id: "socket", signal: new AbortController().signal, defer() {} },
  };
  try {
    await coordinator.accept("local", {
      t: "request",
      ref,
      method: "requests.example",
      params: { title: "example" },
    }, recipient);
    await coordinator.idle();
    assertEquals(events.at(-1)?.t, "request.result");
    const result = events.at(-1);
    assertEquals(result?.t === "request.result" && result.outcome.ok, true);
    assertEquals(await observed.promise, {
      kind: "contract.checkpoint",
      value: payload,
    });
    assertEquals(
      receipts.get({
        principal: "local",
        client_id: ref.clientID,
        intent_key: ref.key,
      })?.receipt_kind,
      "example-id",
    );
  } finally {
    await coordinator.stop();
    await db.close();
  }
});

test("coordinator acknowledges before work, deduplicates and atomically replays original local result", async () => {
  const db = new OtkDb(await fixture(), [requestsMigrations, tasksMigrations], {
    busyms: 5000,
  });
  const receipts = new Requests(db), tasks = new Tasks(db);
  const registry = new RpcRegistry({} as Harness, db);
  let effects = 0;
  registry.register("requests.example", {
    params: (p) => ({ title: String(p.title) }),
    execution: {
      kind: "local",
      scope: () => ({ directory: "/p" }),
      receipt: (id) => ({ kind: "example-id", value: { id } }),
      recover: (_ctx, record) =>
        Promise.resolve({
          state: "complete",
          result: JSON.parse(record.receipt_json!).id,
        }),
    },
    handler: (ctx, p) =>
      ctx.execution!.local((tx) => {
        effects++;
        return tasks.create("/p", p.title, [], tx).id;
      }, (id) => ({ kind: "example-id", value: { id } })),
  });
  const coordinator = new RequestCoordinator({
    registry,
    receipts,
    policy: {
      windowms: 10000,
      retentionms: 10000,
      maxpending: 8,
      inputbytes: 10000,
      resultbytes: 10000,
      resumebatch: 8,
      sweepbatch: 8,
      livenessms: 1000,
      stoppingms: 1000,
    },
  });
  await coordinator.start();
  const window = coordinator.window();
  const ref = {
    id: crypto.randomUUID(),
    clientID: crypto.randomUUID(),
    key: crypto.randomUUID(),
    window: window.id,
  };
  const events: RequestEvent[] = [];
  const recipient = {
    send(event: RequestEvent) {
      events.push(event);
    },
    lease: { id: "socket", signal: new AbortController().signal, defer() {} },
  };
  try {
    await coordinator.accept("local", {
      t: "request",
      ref,
      method: "requests.example",
      params: { title: "perf" },
    }, recipient);
    assertEquals(events[0].t, "request.accepted");
    assertEquals(effects, 0);
    await coordinator.idle();
    assertEquals(effects, 1);
    assertEquals(events.at(-1)?.t, "request.result");
    coordinator.detach(recipient);
    await coordinator.accept("local", {
      t: "request",
      ref: { ...ref, id: crypto.randomUUID() },
      method: "requests.example",
      params: { title: "perf" },
    }, recipient);
    await coordinator.idle();
    assertEquals(effects, 1);
    assertEquals(tasks.list("/p").length, 1);
    assertEquals(events.at(-1)?.t, "request.result");
    await coordinator.accept("local", {
      t: "request",
      ref,
      method: "requests.example",
      params: { title: "changed" },
    }, recipient);
    assertEquals(events.at(-1)?.t, "request.rejected");
  } finally {
    await coordinator.stop();
    await db.close();
  }
});

for (const heldKind of ["effect", "read"] as const) {
  test(`session effect FIFO is independent of a held ${heldKind} observation lifetime`, async () => {
    const db = new OtkDb(await fixture(), [requestsMigrations], {
      busyms: 5000,
    });
    const receipts = new Requests(db),
      registry = new RpcRegistry({} as Harness, db);
    const held = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const calls: string[] = [];
    const scope = () => ({ sessionID: "opcv1-requests-observation" });
    registry.register("requests.example", {
      params: (p) => ({ title: String(p.title) }),
      execution: {
        kind: "native",
        scope,
        receipt: (id) => ({ kind: "example-id", value: { id } }),
        recover: () =>
          Promise.resolve({
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          }),
      },
      handler: async (ctx, p) => {
        await ctx.execution!.beforeEffect();
        calls.push(`effect:${p.title}`);
        if (heldKind === "effect" && p.title === "first") {
          entered.resolve();
          await held.promise;
        }
        return p.title;
      },
    });
    registry.register("requests.observe", {
      params: (p) => ({ title: String(p.title) }),
      execution: {
        kind: "read",
        scope,
        receipt: () => undefined,
        recover: () => Promise.resolve({ state: "reload" }),
      },
      handler: async (_ctx, p) => {
        calls.push(`read:${p.title}`);
        if (heldKind === "read") {
          entered.resolve();
          await held.promise;
        }
        return p.title;
      },
    });
    const coordinator = new RequestCoordinator({
      registry,
      receipts,
      policy: {
        windowms: 10000,
        retentionms: 10000,
        maxpending: 8,
        inputbytes: 10000,
        resultbytes: 10000,
        resumebatch: 8,
        sweepbatch: 8,
        livenessms: 1000,
        stoppingms: 1000,
      },
    });
    await coordinator.start();
    const events: RequestEvent[] = [];
    const recipient = {
      send: (event: RequestEvent) => {
        events.push(event);
      },
      lease: { id: "scope", signal: new AbortController().signal, defer() {} },
    };
    const admit = (
      method: "requests.example" | "requests.observe",
      title: string,
    ) =>
      coordinator.accept("local", {
        t: "request",
        ref: {
          id: crypto.randomUUID(),
          clientID: crypto.randomUUID(),
          key: crypto.randomUUID(),
          window: coordinator.window().id,
        },
        method,
        params: { title },
      }, recipient);
    try {
      await admit(
        heldKind === "effect" ? "requests.example" : "requests.observe",
        "first",
      );
      await entered.promise;
      if (heldKind === "effect") {
        await admit("requests.example", "second");
        await admit("requests.observe", "peek");
      } else await admit("requests.example", "second");
      // Drain already-posted dispatch turns while the original lifetime is held.
      for (let turn = 0; turn < 4; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      assertEquals(
        calls,
        heldKind === "effect"
          ? ["effect:first", "read:peek"]
          : ["read:first", "effect:second"],
      );
      assertEquals(
        events.filter((event) => event.t === "request.result").length,
        1,
      );
      held.resolve();
      await coordinator.idle();
      assertEquals(
        calls,
        heldKind === "effect"
          ? ["effect:first", "read:peek", "effect:second"]
          : ["read:first", "effect:second"],
      );
      assertEquals(
        events.filter((event) => event.t === "request.result").length,
        heldKind === "effect" ? 3 : 2,
      );
    } finally {
      held.resolve();
      await coordinator.stop();
      await db.close();
    }
  });
}

for (const heldClass of ["native", "prepared-local"] as const) {
  test(`readiness yields the session turn to local effects while ${heldClass} effects retain their ordering permission`, async () => {
    const db = new OtkDb(await fixture(), [requestsMigrations], {
      busyms: 5000,
    });
    const registry = new RpcRegistry({} as Harness, db);
    const held = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<void>();
    const calls: string[] = [];
    const scope = () => ({ sessionID: "tstv1-yield" });
    const completion = mappedReceipt(
      "example-id",
      (value) => {
        if (
          !value || typeof value !== "object" || !("id" in value) ||
          typeof value.id !== "string"
        ) throw new TypeError("Expected example identity");
        return { id: value.id };
      },
      (id: string) => ({ id }),
      (value) => value.id,
    );
    registry.register("requests.example", {
      params: (p) => ({ title: String(p.title) }),
      execution: {
        kind: heldClass,
        ordering: heldClass === "prepared-local" ? "target" : undefined,
        scope,
        checkpoint: completion.validate,
        receipt: (id) => ({ kind: "example-id", value: { id } }),
        recover: () =>
          Promise.resolve({
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          }),
      },
      handler: async (ctx, p) => {
        const run = async () => {
          calls.push(`effect:${p.title}`);
          if (p.title === "first") {
            entered.resolve();
            if (heldClass === "native") await held.promise;
            else {
              const nested = async () =>
                await ctx.execution!.wait!(held.promise);
              await ctx.execution!.wait!(nested());
            }
          }
          calls.push(`settled:${p.title}`);
          return p.title;
        };
        if (heldClass === "native") {
          return await nativeEffect(ctx, run, completion);
        }
        const result = await run();
        return ctx.execution!.local(
          () => result,
          (id) => ({ kind: "example-id", value: { id } }),
        );
      },
    });
    registry.register("requests.local", {
      params: (p) => ({ title: String(p.title) }),
      execution: {
        kind: "local",
        scope,
        receipt: (id) => ({ kind: "example-id", value: { id } }),
        recover: (_ctx, record) =>
          Promise.resolve({
            state: "complete",
            result: JSON.parse(record.receipt_json!).id,
          }),
      },
      handler: (ctx, p) =>
        ctx.execution!.local(() => {
          calls.push(`local:${p.title}`);
          return p.title;
        }, (id) => ({ kind: "example-id", value: { id } })),
    });
    registry.register("requests.observe", {
      params: (p) => ({ title: String(p.title) }),
      execution: {
        kind: "read",
        scope,
        receipt: () => undefined,
        recover: () => Promise.resolve({ state: "reload" }),
      },
      handler: (_ctx, p) => p.title,
    });
    const coordinator = new RequestCoordinator({
      registry,
      receipts: new Requests(db),
      policy: {
        windowms: 10000,
        retentionms: 10000,
        maxpending: 8,
        inputbytes: 10000,
        resultbytes: 10000,
        resumebatch: 8,
        sweepbatch: 8,
        livenessms: 1000,
        stoppingms: 1000,
      },
    });
    await coordinator.start();
    const events: RequestEvent[] = [];
    const recipient = {
      send(event: RequestEvent) {
        events.push(event);
        if (
          event.t === "request.result" && event.outcome.ok &&
          event.outcome.result === "barrier"
        ) observed.resolve();
      },
      lease: { id: "yield", signal: new AbortController().signal, defer() {} },
    };
    const admit = (
      method: "requests.example" | "requests.local" | "requests.observe",
      title: string,
    ) =>
      coordinator.accept("local", {
        t: "request",
        method,
        params: { title },
        ref: {
          id: crypto.randomUUID(),
          clientID: crypto.randomUUID(),
          key: crypto.randomUUID(),
          window: coordinator.window().id,
        },
      }, recipient);
    try {
      await admit("requests.example", "first");
      await entered.promise;
      await admit("requests.example", "second");
      await admit("requests.local", "one");
      await admit("requests.local", "two");
      await admit("requests.observe", "barrier");
      await observed.promise;
      assertEquals(calls, ["effect:first", "local:one", "local:two"]);
      assertEquals(
        events.some((event) =>
          event.t === "request.progress" &&
          event.ref.key === events[0].ref.key &&
          event.progress.phase === "waiting" &&
          event.progress.code === "working"
        ),
        true,
        "Readiness alone must not replace action-specific pending feedback with backend-unavailable",
      );
      assertEquals(events.filter((e) => e.t === "request.result").length, 3);
      held.resolve();
      await coordinator.idle();
      assertEquals(calls, [
        "effect:first",
        "local:one",
        "local:two",
        "settled:first",
        "effect:second",
        "settled:second",
      ]);
      if (heldClass === "native") {
        let seq = 0;
        for (const event of events) {
          if (event.ref.key !== events[0].ref.key || !("seq" in event)) {
            continue;
          }
          if (event.t === "request.accepted") {
            seq = event.seq;
          } else {
            // A durable effect fence or checkpoint must not create a hole in
            // a live recipient's cursor (which would require a resume round trip).
            assertEquals(event.seq === seq || event.seq === seq + 1, true);
            seq = event.seq;
          }
        }
      }
    } finally {
      held.resolve();
      await coordinator.stop();
      await db.close();
    }
  });
}

for (const ending of ["resume", "stop"] as const) {
  test(`a ready metadata continuation re-queues behind active work and ${ending} joins its ownership`, async () => {
    const db = new OtkDb(await fixture(), [requestsMigrations], {
      busyms: 5000,
    });
    const ready = Promise.withResolvers<void>();
    const validating = Promise.withResolvers<void>();
    const active = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const observed = Promise.withResolvers<void>();
    const calls: string[] = [];
    let cancelled = false;
    const harness = {
      core: {
        identities: async (ids: readonly string[], signal?: AbortSignal) => {
          validating.resolve();
          const cancel = () => {
            cancelled = true;
            ready.reject(signal!.reason);
          };
          signal?.addEventListener("abort", cancel, { once: true });
          try {
            await ready.promise;
            return ids.map((id) => ({ id, directory: "/p" }));
          } finally {
            signal?.removeEventListener("abort", cancel);
          }
        },
      },
    } as unknown as Harness;
    const registry = new RpcRegistry(harness, db);
    const scope = () => ({ sessionID: "tstv1-continuation" });
    const receipt = (id: string) => ({
      kind: "example-id" as const,
      value: { id },
    });
    registry.register("requests.example", {
      params: (p) => ({ title: String(p.title) }),
      execution: {
        kind: "prepared-local",
        scope,
        receipt,
        recover: (_ctx, record) =>
          Promise.resolve({
            state: "complete",
            result: JSON.parse(record.receipt_json!).id,
          }),
      },
      handler: async (ctx, p) => {
        await ctx.sessionDirectory("tstv1-continuation");
        return ctx.execution!.local(() => {
          calls.push("metadata");
          return p.title;
        }, receipt);
      },
    });
    registry.register("requests.local", {
      params: (p) => ({ title: String(p.title) }),
      execution: {
        kind: "native",
        scope,
        receipt,
        recover: () =>
          Promise.resolve({
            state: "pending",
            progress: { phase: "reconciling", code: "checking-outcome" },
          }),
      },
      handler: async (ctx, p) => {
        await ctx.execution!.beforeEffect();
        calls.push("critical:start");
        active.resolve();
        // A non-yielding critical section models work that must retain its turn.
        await release.promise;
        calls.push("critical:end");
        return p.title;
      },
    });
    registry.register("requests.barrier", {
      params: (p) => ({ title: String(p.title) }),
      execution: {
        kind: "read",
        scope,
        receipt: () => undefined,
        recover: () => Promise.resolve({ state: "reload" }),
      },
      handler: (_ctx, p) => p.title,
    });
    const coordinator = new RequestCoordinator({
      registry,
      receipts: new Requests(db),
      policy: {
        windowms: 10000,
        retentionms: 10000,
        maxpending: 8,
        inputbytes: 10000,
        resultbytes: 10000,
        resumebatch: 8,
        sweepbatch: 8,
        livenessms: 1000,
        stoppingms: 1000,
      },
    });
    await coordinator.start();
    const recipient = {
      send(event: RequestEvent) {
        if (
          event.t === "request.result" && event.outcome.ok &&
          event.outcome.result === "barrier"
        ) observed.resolve();
      },
      lease: {
        id: "continuation",
        signal: new AbortController().signal,
        defer() {},
      },
    };
    const admit = (
      method: "requests.example" | "requests.local" | "requests.barrier",
      title: string,
    ) =>
      coordinator.accept("local", {
        t: "request",
        method,
        params: { title },
        ref: {
          id: crypto.randomUUID(),
          clientID: crypto.randomUUID(),
          key: crypto.randomUUID(),
          window: coordinator.window().id,
        },
      }, recipient);
    try {
      await admit("requests.example", "metadata");
      await validating.promise;
      await admit("requests.local", "native");
      await active.promise;
      if (ending === "resume") ready.resolve();
      await admit("requests.barrier", "barrier");
      await observed.promise;
      assertEquals(calls, ["critical:start"]);
      const stopped = ending === "stop" ? coordinator.stop() : undefined;
      release.resolve();
      await (stopped ?? coordinator.idle());
      assertEquals(cancelled, ending === "stop");
      assertEquals(
        calls,
        ending === "resume"
          ? ["critical:start", "critical:end", "metadata"]
          : ["critical:start", "critical:end"],
      );
    } finally {
      ready.resolve();
      release.resolve();
      await coordinator.stop();
      await db.close();
    }
  });
}

test("strictly local registration rejects native identity preparation before invoking its provider", async () => {
  const db = new OtkDb(await fixture(), [requestsMigrations], { busyms: 5000 });
  let lookups = 0;
  const harness = {
    core: {
      identities: () => {
        lookups++;
        return Promise.resolve([]);
      },
    },
  } as unknown as Harness;
  const registry = new RpcRegistry(harness, db);
  registry.register("requests.local", {
    params: (p) => ({ title: String(p.title) }),
    execution: {
      kind: "local",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "complete", result: "unused" }),
    },
    handler: (ctx) => ctx.sessionDirectory("tstv1-local"),
  });
  try {
    await assertRejects(
      () => registry.dispatch("requests.local", { title: "invalid" }),
      Error,
      "Local execution cannot resolve native identities",
    );
    assertEquals(lookups, 0);
  } finally {
    await db.close();
  }
});

test("received session mutations publish operation attention until they settle; unregistered methods never do", async () => {
  const db = new OtkDb(await fixture(), [requestsMigrations], {
    busyms: 5000,
  });
  const receipts = new Requests(db),
    registry = new RpcRegistry({} as Harness, db);
  const held = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  registry.register("session.abort", {
    params: (p) => ({ sessionID: String(p.sessionID) }),
    execution: {
      kind: "native",
      scope: () => ({ sessionID: "opcv1-operation-target" }),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler: async (ctx) => {
      await ctx.execution!.beforeEffect();
      entered.resolve();
      await held.promise;
      return null;
    },
  });
  registry.register("requests.example", {
    params: (p) => ({ title: String(p.title) }),
    execution: {
      kind: "local",
      scope: () => ({ sessionID: "opcv1-operation-other" }),
      receipt: (id) => ({ kind: "example-id", value: { id } }),
      recover: () => Promise.resolve({ state: "reload" }),
    },
    handler: () => Promise.resolve("done"),
  });
  const coordinator = new RequestCoordinator({
    registry,
    receipts,
    policy: {
      windowms: 10000,
      retentionms: 10000,
      maxpending: 8,
      inputbytes: 10000,
      resultbytes: 10000,
      resumebatch: 8,
      sweepbatch: 8,
      livenessms: 1000,
      stoppingms: 1000,
    },
  });
  await coordinator.start();
  const changes: string[] = [];
  const target = { kind: "session" as const, id: "opcv1-operation-target" };
  const stop = coordinator.listenOperations((principal, changed) =>
    changes.push(`${principal}:${changed.kind}:${changed.id}`)
  );
  const window = coordinator.window();
  const recipient = {
    send() {},
    lease: { id: "socket", signal: new AbortController().signal, defer() {} },
  };
  const client = crypto.randomUUID();
  const ref = () => ({
    id: crypto.randomUUID(),
    clientID: client,
    key: crypto.randomUUID(),
    window: window.id,
  });
  try {
    await coordinator.accept("local", {
      t: "request",
      ref: ref(),
      method: "session.abort",
      params: { sessionID: "opcv1-operation-target" },
    }, recipient);
    await entered.promise;
    assertEquals(
      coordinator.operation("local", target),
      "working",
    );
    assertEquals(
      coordinator.operation("other", target),
      undefined,
    );
    assertEquals(coordinator.operationTargets("local"), [target]);
    await coordinator.accept("local", {
      t: "request",
      ref: ref(),
      method: "requests.example",
      params: { title: "x" },
    }, recipient);
    held.resolve();
    await coordinator.idle();
    assertEquals(
      coordinator.operation("local", target),
      undefined,
    );
    assertEquals(
      coordinator.operation("local", {
        kind: "session",
        id: "opcv1-operation-other",
      }),
      undefined,
    );
    assertEquals(changes, [
      "local:session:opcv1-operation-target",
      "local:session:opcv1-operation-target",
    ]);
  } finally {
    stop();
    await coordinator.stop();
    await db.close();
  }
});
