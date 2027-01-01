// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Harness, HarnessSink } from "@otk/harness";
import {
  type FormAnswer,
  type FormRequest,
  type FormsCapability,
  OperationFailure,
  type RequestEvent,
} from "@otk/protocol";
import {
  OtkDb,
  Requests,
  requestsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  classifyFormRecoveryRead,
  FormsFeature,
  normalizeFormEffectError,
  reconcileFormInventory,
  register,
} from "../../../core/features/forms.ts";
import {
  admittedHandleTarget,
  RequestHandles,
} from "../../../core/features/request-handles.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";
import { startInstance } from "../../../core/service.ts";
import { type RpcContext, RpcRegistry } from "../../../core/ws/registry.ts";
import { ProjectSummaries } from "../../../core/index/project-summaries.ts";
import { test } from "../../support/resources.ts";
import { cfg, fixture } from "./support.ts";
const request: FormRequest = {
  id: "form",
  owner: { kind: "location", directory: "/repo" },
  directory: "/repo",
  title: "Project form",
  fields: [{ key: "ready", type: "boolean", required: true }],
};
test("typed form RPC preserves numbers/false/arrays, rejects coercions and keeps answers out of receipts", async () => {
  const calls: unknown[] = [];
  const capability: FormsCapability = {
    list: () => Promise.resolve([request]),
    watch: () => () => {},
    reply: (id, answer) => {
      calls.push([id, answer]);
      return Promise.resolve();
    },
    cancel: (id, message) => {
      calls.push([id, message]);
      return Promise.resolve();
    },
  };
  const db = new OtkDb(await fixture(), [], { busyms: 5000 });
  const harness = {
    core: {},
    capabilities: { forms: capability },
  } as unknown as Harness;
  const rpc = new RpcRegistry(harness, db);
  register(rpc, harness);
  const answer = {
    count: 2,
    rate: .25,
    ready: false,
    values: ["value"],
    name: "literal",
  };
  await rpc.dispatch("form.reply", { requestID: "form", answer });
  assertEquals(JSON.parse(JSON.stringify(calls[0])), ["form", answer]);
  await rpc.dispatch("form.cancel", { requestID: "form" });
  await rpc.dispatch("form.cancel", {
    requestID: "form",
    message: "Continue with another approach.",
  });
  assertEquals(calls.slice(1), [["form", undefined], [
    "form",
    "Continue with another approach.",
  ]]);
  for (
    const invalid of [null, [], { number: NaN }, { nested: {} }, {
      array: [false],
    }]
  ) {
    await assertRejects(() =>
      rpc.dispatch("form.reply", { requestID: "form", answer: invalid })
    );
  }
  const receipt = rpc.policy("form.reply")!.receipt!(null);
  assertEquals(receipt, { kind: "form-replied", value: { completed: true } });
  assertThrows(() =>
    rpc.policy("form.reply")!.checkpoint!({
      kind: "form-replied",
      value: { answer } as unknown as { completed: true },
    })
  );
  await db.close();
});
test("location form attention is scalar, survives no session membership, and retires without fabricated sessions", async () => {
  let requests = [request], notify = () => {}, closed = false;
  const capability: FormsCapability = {
    list: () => Promise.resolve(requests),
    reply: (_id: string, _answer: FormAnswer) => Promise.resolve(),
    cancel: () => Promise.resolve(),
    watch: (listener) => {
      notify = listener;
      return () => {
        closed = true;
      };
    },
  };
  const feature = new FormsFeature(capability, (error) => {
    throw error;
  });
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
  );
  const stop = feature.listen(() =>
    summaries.locationForms(feature.locations())
  );
  await feature.snapshot();
  summaries.retain([]);
  assertEquals(feature.locations(), { "/repo": 1 });
  const summary = summaries.values.get("/repo")!;
  assertEquals([summary.status, summary.hasSessions, summary.locationForms], [
    "blocked",
    false,
    1,
  ]);
  assertEquals(summary.sessionCount, null);
  requests = [];
  notify();
  await feature.snapshot();
  assertEquals(feature.locations(), {});
  assertEquals(summaries.values.get("/repo")?.locationForms, undefined);
  stop();
  feature.close();
  assertEquals(closed, true);
});

test("admittedHandleTarget, reconcileFormInventory, and normalizeFormEffectError classify form recovery inputs", () => {
  assertEquals(admittedHandleTarget("form", ""), undefined);
  assertEquals(admittedHandleTarget("form", "frm_1"), { id: "frm_1" });
  assertEquals(
    admittedHandleTarget("form", 'otk-request:sig:["other",2,"form","same"]'),
    { id: "same", instance: "other" },
  );
  for (
    const invalid of [
      'otk-request:sig:["other",2,"question","same"]',
      "otk-request:malformed",
      "otk-request:sig:not-json",
      'otk-request:sig:["",2,"form","same"]',
      'otk-request:sig:["other",2,"form",""]',
      'otk-request:sig:["other","bad","form","same"]',
    ]
  ) {
    assertEquals(admittedHandleTarget("form", invalid), undefined, invalid);
  }

  const other: FormRequest = { ...request, id: "other" };
  assertEquals(reconcileFormInventory([other], "form"), "absent");
  assertEquals(
    reconcileFormInventory([other, request], "form"),
    "still-pending",
  );
  assertEquals(
    reconcileFormInventory([{ ...request, fresh: true }], "form"),
    "still-pending",
  );
  assertEquals(
    reconcileFormInventory([{ ...request, fresh: false }], "form"),
    "stale",
  );

  const plain = new Error("socket closed");
  const noExec = { sessionReads: {} } as unknown as RpcContext;
  assertThrows(
    () => normalizeFormEffectError(noExec, plain),
    Error,
    "socket closed",
  );

  const withExecNoInstances = {
    execution: {},
    sessionReads: {},
  } as unknown as RpcContext;
  const withExecInstances = {
    execution: {},
    sessionReads: { instances: {} },
  } as unknown as RpcContext;

  const normalizedPlain = assertThrows(
    () => normalizeFormEffectError(withExecNoInstances, plain),
    OperationFailure,
  );
  assertEquals(normalizedPlain.outcome, "unknown");
  assertEquals(normalizedPlain.code, "native.unknown");

  const unavail = new OperationFailure(
    "unavailable",
    "native.unavailable",
    undefined,
  );
  const normalizedUnavail = assertThrows(
    () => normalizeFormEffectError(withExecNoInstances, unavail),
    OperationFailure,
  );
  assertEquals(normalizedUnavail.outcome, "unknown");
  assertEquals(
    assertThrows(
      () => normalizeFormEffectError(withExecInstances, unavail),
      OperationFailure,
    ),
    unavail,
  );

  const rejected = new OperationFailure(
    "rejected",
    "pending-input.owner",
    undefined,
  );
  assertEquals(
    assertThrows(
      () => normalizeFormEffectError(withExecNoInstances, rejected),
      OperationFailure,
    ),
    rejected,
  );
  const execFail = new ExecutionFailure({
    code: "native.unknown",
    retry: "none",
  });
  assertEquals(
    assertThrows(
      () => normalizeFormEffectError(withExecNoInstances, execFail),
      ExecutionFailure,
    ),
    execFail,
  );
  const abort = new DOMException("aborted", "AbortError");
  assertEquals(
    assertThrows(() => normalizeFormEffectError(withExecNoInstances, abort)),
    abort,
  );
});

function makeRecipient(events: RequestEvent[]) {
  return {
    send: (event: RequestEvent) => events.push(event),
    lease: {
      id: "socket",
      signal: new AbortController().signal,
      defer() {},
    },
  };
}

test("form.reply and form.cancel reconcile lost unknown and unexpected errors instead of hanging", async () => {
  for (const method of ["form.reply", "form.cancel"] as const) {
    const db = new OtkDb(await fixture(), [requestsMigrations], {
      busyms: 5000,
    });
    const receipts = new Requests(db);
    let pending: FormRequest[] = [request];
    let mode: "unknown-absent" | "unknown-pending" | "error-pending" | "ok" =
      "unknown-absent";
    let calls = 0;
    const effect = () => {
      calls++;
      if (mode === "unknown-absent") {
        pending = [];
        return Promise.reject(
          new OperationFailure("unknown", "native.unknown", new Error("lost")),
        );
      }
      if (mode === "unknown-pending") {
        return Promise.reject(
          new OperationFailure("unknown", "native.unknown", new Error("lost")),
        );
      }
      if (mode === "error-pending") {
        return Promise.reject(new Error("socket hang up"));
      }
      pending = [];
      return Promise.resolve();
    };
    const capability: FormsCapability = {
      list: () => Promise.resolve(pending),
      watch: () => () => {},
      reply: () => effect(),
      cancel: () => effect(),
    };
    const harness = {
      core: {},
      capabilities: { forms: capability },
    } as unknown as Harness;
    const rpc = new RpcRegistry(harness, db);
    register(rpc, harness);
    const coordinator = new RequestCoordinator({
      registry: rpc,
      receipts,
      policy: cfg().requests,
    });
    await coordinator.start();
    const params = method === "form.reply"
      ? { requestID: "form", answer: { ready: true, secret: "keep-out" } }
      : { requestID: "form", message: "decline" };
    try {
      // 1) Lost unknown outcome where exact form is absent -> completes cleanly.
      const clientID = crypto.randomUUID();
      const events1: RequestEvent[] = [];
      const ref1 = {
        id: crypto.randomUUID(),
        clientID,
        key: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      await coordinator.accept(
        "local",
        { t: "request", ref: ref1, method, params },
        makeRecipient(events1),
      );
      await coordinator.idle();
      const result1 = events1.at(-1);
      assert(result1?.t === "request.result" && result1.outcome.ok, method);
      assertEquals(result1.outcome.result, null);
      assertEquals(
        calls,
        1,
        `${method} must not replay when reconciled absent`,
      );
      const rec1 = receipts.get({
        principal: "local",
        client_id: clientID,
        intent_key: ref1.key,
      })!;
      assertEquals(rec1.state, "succeeded");
      assertEquals(
        rec1.receipt_kind,
        method === "form.reply" ? "form-replied" : "form-cancelled",
      );
      assert(!JSON.stringify(rec1).includes("keep-out"));

      // 2) Lost unknown outcome where exact form is still pending -> retryable terminal failure.
      pending = [request];
      mode = "unknown-pending";
      const events2: RequestEvent[] = [];
      const ref2 = {
        id: crypto.randomUUID(),
        clientID,
        key: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      await coordinator.accept(
        "local",
        { t: "request", ref: ref2, method, params },
        makeRecipient(events2),
      );
      await coordinator.idle();
      const result2 = events2.at(-1);
      assert(result2?.t === "request.result" && !result2.outcome.ok, method);
      assertEquals(result2.outcome.error.code, "form.still-pending");
      assertEquals(result2.outcome.error.retry, "new-intent");
      assertEquals(
        calls,
        2,
        `${method} must not auto-replay when still pending`,
      );

      // 3) Unexpected plain Error after dispatch while still pending -> also reconciles cleanly.
      mode = "error-pending";
      const events3: RequestEvent[] = [];
      const ref3 = {
        id: crypto.randomUUID(),
        clientID,
        key: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      await coordinator.accept(
        "local",
        { t: "request", ref: ref3, method, params },
        makeRecipient(events3),
      );
      await coordinator.idle();
      const result3 = events3.at(-1);
      assert(result3?.t === "request.result" && !result3.outcome.ok, method);
      assertEquals(result3.outcome.error.code, "form.still-pending");
      assertEquals(result3.outcome.error.retry, "new-intent");
      assertEquals(calls, 3);

      // 4) Human sends a fresh intent after unlock -> succeeds.
      mode = "ok";
      const events4: RequestEvent[] = [];
      const ref4 = {
        id: crypto.randomUUID(),
        clientID,
        key: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      await coordinator.accept(
        "local",
        { t: "request", ref: ref4, method, params },
        makeRecipient(events4),
      );
      await coordinator.idle();
      const result4 = events4.at(-1);
      assert(result4?.t === "request.result" && result4.outcome.ok, method);
      assertEquals(calls, 4);
    } finally {
      await coordinator.stop();
      await db.close();
    }
  }
});

test("form.reply and form.cancel reconcile across OTK restart for absent, still-pending, and stale forms", async () => {
  for (
    const scenario of [
      {
        method: "form.reply" as const,
        afterRestart: [] as FormRequest[],
        expected: "complete" as const,
      },
      {
        method: "form.cancel" as const,
        afterRestart: [] as FormRequest[],
        expected: "complete" as const,
      },
      {
        method: "form.reply" as const,
        afterRestart: [request],
        expected: "still-pending" as const,
      },
      {
        method: "form.cancel" as const,
        afterRestart: [request],
        expected: "still-pending" as const,
      },
      {
        method: "form.reply" as const,
        afterRestart: [{ ...request, fresh: false }],
        expected: "unknown" as const,
      },
    ]
  ) {
    const db = new OtkDb(await fixture(), [requestsMigrations], {
      busyms: 5000,
    });
    const receipts = new Requests(db);
    let pending: FormRequest[] = [request];
    let calls = 0;
    const dispatched = Promise.withResolvers<void>();
    const capability: FormsCapability = {
      list: () => Promise.resolve(pending),
      watch: () => () => {},
      reply: (_id, _answer, operation) => {
        calls++;
        dispatched.resolve();
        return new Promise((_resolve, reject) => {
          operation?.signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
      },
      cancel: (_id, _message, operation) => {
        calls++;
        dispatched.resolve();
        return new Promise((_resolve, reject) => {
          operation?.signal.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
      },
    };
    const harness = {
      core: {},
      capabilities: { forms: capability },
    } as unknown as Harness;
    const rpc = new RpcRegistry(harness, db);
    register(rpc, harness);
    let coordinator = new RequestCoordinator({
      registry: rpc,
      receipts,
      policy: cfg().requests,
    });
    await coordinator.start();
    const ref = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: coordinator.window().id,
    };
    const params = scenario.method === "form.reply"
      ? { requestID: "form", answer: { ready: true } }
      : { requestID: "form" };
    try {
      const initialEvents: RequestEvent[] = [];
      await coordinator.accept(
        "local",
        { t: "request", ref, method: scenario.method, params },
        makeRecipient(initialEvents),
      );
      await dispatched.promise;
      // Simulate OTK shutdown/restart after beforeEffect() but before checkpoint().
      await coordinator.stop();
      const midRecord = receipts.get({
        principal: "local",
        client_id: ref.clientID,
        intent_key: ref.key,
      })!;
      assert(midRecord.dispatched_at !== null);
      assertEquals(midRecord.receipt_kind, null);

      pending = scenario.afterRestart;
      coordinator = new RequestCoordinator({
        registry: rpc,
        receipts,
        policy: cfg().requests,
      });
      await coordinator.start();
      await coordinator.idle();
      assertEquals(calls, 1, "Restart recovery must never replay form effects");

      const resumedEvents: RequestEvent[] = [];
      await coordinator.accept(
        "local",
        { t: "request.resume", items: [{ ref, after: 0 }] },
        makeRecipient(resumedEvents),
      );
      await coordinator.idle();
      const result = resumedEvents.at(-1);
      assert(result?.t === "request.result");
      if (scenario.expected === "complete") {
        assert(result.outcome.ok);
        assertEquals(result.outcome.result, null);
      } else if (scenario.expected === "still-pending") {
        assert(!result.outcome.ok);
        assertEquals(result.outcome.error.code, "form.still-pending");
        assertEquals(result.outcome.error.retry, "new-intent");
      } else {
        assert(!result.outcome.ok);
        assertEquals(result.outcome.error.code, "native.unknown");
        assertEquals(result.outcome.error.retry, "none");
      }
    } finally {
      await coordinator.stop();
      await db.close();
    }
  }
});

test("qualified multi-instance form reply reconciles against its pinned owner across restart and readiness parking", async () => {
  for (const outcome of ["absent", "still-pending"] as const) {
    const db = new OtkDb(await fixture(), [
      requestsMigrations,
      sessionOwnersMigrations,
    ], { busyms: 5000 });
    const receipts = new Requests(db);
    const listCalls: string[] = [];
    let hostForms: FormRequest[] = [{
      ...request,
      id: "same",
      title: "host",
    }];
    let otherForms: FormRequest[] = [{
      ...request,
      id: "same",
      title: "other",
    }];
    let dispatched = Promise.withResolvers<void>();
    let replyCalls = 0;

    const buildStack = (
      otherInitialState: "connected" | "reconnecting",
    ) => {
      function makeOwner(
        name: "host" | "other",
        initial: "connected" | "reconnecting",
      ) {
        let sink!: HarnessSink;
        const harness = {
          core: {
            kind: "test",
            start: (value: HarnessSink) => {
              sink = value;
              sink.connection(initial);
              return Promise.resolve();
            },
            stop: () => Promise.resolve(),
          },
          capabilities: {
            forms: {
              list: () => {
                listCalls.push(name);
                return Promise.resolve(
                  name === "host" ? hostForms : otherForms,
                );
              },
              watch: () => () => {},
              reply: (
                _id: string,
                _answer: FormAnswer,
                operation?: { signal: AbortSignal },
              ) => {
                replyCalls++;
                dispatched.resolve();
                return new Promise<void>((_resolve, reject) => {
                  operation?.signal.addEventListener("abort", () => {
                    reject(new DOMException("aborted", "AbortError"));
                  }, { once: true });
                });
              },
              cancel: () => Promise.resolve(),
            },
          },
        } as unknown as Harness;
        return { harness, sink: () => sink };
      }

      const host = makeOwner("host", "connected");
      const other = makeOwner("other", otherInitialState);
      const instances = new InstanceRegistry(
        { id: "host", kind: "test" },
        host.harness,
      );
      const otherRuntime = instances.add(
        { id: "other", kind: "test" },
        other.harness,
      );
      const index = new IndexStore();
      const owners = new OwnershipMap(new SessionOwners(db), () => {});
      index.bindProjectOwners(owners, "host");
      const rpc = new RpcRegistry(host.harness, db);
      rpc.bindSessions(instances, owners);
      const handles = new RequestHandles(instances);
      register(rpc, host.harness, handles);
      const coordinator = new RequestCoordinator({
        registry: rpc,
        receipts,
        policy: cfg().requests,
      });
      const connections = {
        broadcast() {},
        transcriptInvalidated() {},
        content() {},
        publishHarness() {},
        connection() {},
        instanceConnection() {},
      };
      return {
        host,
        other,
        instances,
        otherRuntime,
        index,
        owners,
        rpc,
        handles,
        coordinator,
        connections,
      };
    };

    const run1 = buildStack("connected");
    let run2: ReturnType<typeof buildStack> | undefined;
    try {
      for (const runtime of run1.instances.values()) {
        await startInstance(
          runtime,
          run1.index,
          run1.owners,
          run1.connections,
          [],
          false,
          run1.handles,
        );
      }
      await run1.coordinator.start();
      const qualifiedID = run1.handles.id(
        run1.otherRuntime.publication(),
        "form",
        "same",
      );
      const ref = {
        id: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        key: crypto.randomUUID(),
        window: run1.coordinator.window().id,
      };
      const events1: RequestEvent[] = [];
      await run1.coordinator.accept(
        "local",
        {
          t: "request",
          ref,
          method: "form.reply",
          params: { requestID: qualifiedID, answer: { ready: true } },
        },
        makeRecipient(events1),
      );
      await dispatched.promise;
      await run1.coordinator.stop();
      for (const runtime of run1.instances.values()) await runtime.stop();

      const pinned = receipts.get({
        principal: "local",
        client_id: ref.clientID,
        intent_key: ref.key,
      })!;
      assertEquals(pinned.scope_instance, "other");
      assert(pinned.dispatched_at !== null);

      // Opposite state on host proves reconciliation reads ONLY pinned "other".
      if (outcome === "absent") {
        hostForms = [{ ...request, id: "same", title: "host" }];
        otherForms = [];
      } else {
        hostForms = [];
        otherForms = [{ ...request, id: "same", title: "other" }];
      }
      listCalls.length = 0;

      // Restart with a fresh RequestHandles (new ephemeral HMAC key) and "other" unready.
      dispatched = Promise.withResolvers<void>();
      run2 = buildStack("reconnecting");
      for (const runtime of run2.instances.values()) {
        await startInstance(
          runtime,
          run2.index,
          run2.owners,
          run2.connections,
          [],
          false,
          run2.handles,
        );
      }
      await run2.coordinator.start();
      await run2.coordinator.idle();

      // Recovery must park on unready "other" without querying "host" or failing early.
      assertEquals(listCalls, []);
      assertEquals(
        receipts.get({
          principal: "local",
          client_id: ref.clientID,
          intent_key: ref.key,
        })?.state,
        "waiting",
      );

      // Now "other" connects and wakes the coordinator.
      run2.other.sink().connection("connected");
      run2.coordinator.wake("other", run2.otherRuntime.providerGeneration);
      await run2.coordinator.idle();

      assertEquals(listCalls, ["other"]);
      assertEquals(replyCalls, 1);
      const events2: RequestEvent[] = [];
      await run2.coordinator.accept(
        "local",
        { t: "request.resume", items: [{ ref, after: 0 }] },
        makeRecipient(events2),
      );
      await run2.coordinator.idle();
      const result = events2.at(-1);
      assert(result?.t === "request.result");
      if (outcome === "absent") {
        assert(result.outcome.ok);
        assertEquals(result.outcome.result, null);
      } else {
        assert(!result.outcome.ok);
        assertEquals(result.outcome.error.code, "form.still-pending");
        assertEquals(result.outcome.error.retry, "new-intent");
      }
    } finally {
      if (run2) {
        await run2.coordinator.stop();
        for (const runtime of run2.instances.values()) await runtime.stop();
      }
      await db.close();
    }
  }
});

test("classifyFormRecoveryRead distinguishes handoff parks from same-generation and permanent failures", () => {
  const unavailable = new OperationFailure(
    "unavailable",
    "native.unavailable",
    undefined,
  );
  const detached = new DOMException("detached", "AbortError");
  const permanent = new OperationFailure(
    "rejected",
    "instance.unavailable",
    undefined,
  );

  assertEquals(classifyFormRecoveryRead(undefined, undefined), "ok");
  assertEquals(
    classifyFormRecoveryRead(undefined, undefined, unavailable),
    "unknown",
  );

  const steady = {
    nativeReady: true,
    providerGeneration: "gen-1",
    nativeUnavailable: () => undefined,
  };
  assertEquals(classifyFormRecoveryRead(steady, "gen-1"), "ok");
  assertEquals(
    classifyFormRecoveryRead(steady, "gen-1", unavailable),
    "unknown",
  );
  assertEquals(classifyFormRecoveryRead(steady, "gen-1", detached), "unknown");
  assertEquals(classifyFormRecoveryRead(steady, "gen-0"), "park");
  assertEquals(classifyFormRecoveryRead(steady, "gen-0", detached), "park");

  const reconnecting = {
    nativeReady: false,
    providerGeneration: "gen-1",
    nativeUnavailable: () => undefined,
  };
  assertEquals(classifyFormRecoveryRead(reconnecting, "gen-1"), "park");
  assertEquals(
    classifyFormRecoveryRead(reconnecting, "gen-1", detached),
    "park",
  );

  const retired = {
    nativeReady: false,
    providerGeneration: "gen-1",
    nativeUnavailable: () => permanent,
  };
  assertEquals(classifyFormRecoveryRead(retired, "gen-1"), "unknown");
  assertEquals(
    classifyFormRecoveryRead(retired, "gen-1", unavailable),
    "unknown",
  );
  assertEquals(
    classifyFormRecoveryRead(retired, "gen-1", detached),
    "unknown",
  );
});

test("form recovery guards harness-detach AbortError and same-generation unavailable inventory reads", async () => {
  for (
    const scenario of [
      "detach-handoff",
      "detach-steady",
      "detach-permanent",
      "unavailable-same-generation",
    ] as const
  ) {
    const db = new OtkDb(await fixture(), [
      requestsMigrations,
      sessionOwnersMigrations,
    ], { busyms: 5000 });
    const receipts = new Requests(db);
    let sink!: HarnessSink;
    let listAttempts = 0;
    const ownerRef: { runtime?: InstanceRegistry["default"] } = {};

    const harness = {
      core: {
        kind: "test",
        start: (value: HarnessSink) => {
          sink = value;
          sink.connection("connected");
          return Promise.resolve();
        },
        stop: () => Promise.resolve(),
      },
      capabilities: {
        forms: {
          list: async () => {
            listAttempts++;
            if (scenario === "detach-handoff" && listAttempts === 1) {
              sink.connection("reconnecting");
              throw new DOMException("harness detached", "AbortError");
            }
            if (scenario === "detach-steady") {
              throw new DOMException("harness detached", "AbortError");
            }
            if (scenario === "detach-permanent") {
              await ownerRef.runtime?.stop();
              throw new DOMException("harness detached", "AbortError");
            }
            if (scenario === "unavailable-same-generation") {
              throw new OperationFailure(
                "unavailable",
                "native.unavailable",
                new Error("read failed on steady ready owner"),
              );
            }
            return [];
          },
          watch: () => () => {},
          reply: () =>
            Promise.reject(
              new OperationFailure(
                "unknown",
                "native.unknown",
                new Error("lost"),
              ),
            ),
          cancel: () => Promise.resolve(),
        },
      },
    } as unknown as Harness;

    const instances = new InstanceRegistry(
      { id: "host", kind: "test" },
      harness,
    );
    const runtime = instances.default;
    ownerRef.runtime = runtime;
    const index = new IndexStore();
    const owners = new OwnershipMap(new SessionOwners(db), () => {});
    index.bindProjectOwners(owners, "host");
    const rpc = new RpcRegistry(harness, db);
    rpc.bindSessions(instances, owners);
    const handles = new RequestHandles(instances);
    register(rpc, harness, handles);
    const coordinator = new RequestCoordinator({
      registry: rpc,
      receipts,
      policy: cfg().requests,
    });
    const connections = {
      broadcast() {},
      transcriptInvalidated() {},
      content() {},
      publishHarness() {},
      connection() {},
      instanceConnection() {},
    };

    try {
      await startInstance(
        runtime,
        index,
        owners,
        connections,
        [],
        false,
        handles,
      );
      await coordinator.start();
      const ref = {
        id: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        key: crypto.randomUUID(),
        window: coordinator.window().id,
      };
      const events: RequestEvent[] = [];
      await coordinator.accept(
        "local",
        {
          t: "request",
          ref,
          method: "form.reply",
          params: { requestID: "form", answer: { ready: true } },
        },
        makeRecipient(events),
      );
      await coordinator.idle();

      if (scenario === "detach-handoff") {
        assertEquals(listAttempts, 1);
        assertEquals(
          receipts.get({
            principal: "local",
            client_id: ref.clientID,
            intent_key: ref.key,
          })?.state,
          "waiting",
        );
        sink.connection("connected");
        coordinator.wake("host", runtime.providerGeneration);
        await coordinator.idle();
        assertEquals(listAttempts, 2);
        const result = events.at(-1);
        assert(result?.t === "request.result" && result.outcome.ok, scenario);
        assertEquals(result.outcome.result, null);
      } else {
        assertEquals(listAttempts, 1, scenario);
        const result = events.at(-1);
        assert(result?.t === "request.result" && !result.outcome.ok, scenario);
        assertEquals(result.outcome.error.code, "native.unknown", scenario);
        assertEquals(result.outcome.error.retry, "none", scenario);
      }
    } finally {
      await coordinator.stop();
      await runtime.stop();
      await db.close();
    }
  }
});
