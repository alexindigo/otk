// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import type { RequestEvent, RequestRef } from "@otk/protocol";
import {
  type DurableStore,
  type OtkDb,
  requestReadProjections,
} from "@otk/store";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { DurableStorageRequests } from "../../../core/requests/storage.ts";
import { readExecution } from "../../../core/requests/policies.ts";
import type { ApplicationWrite } from "../../../core/storage/durable-commands.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { tempDir, test } from "../../support/resources.ts";
import { cfg } from "../../support/config.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "fixture.durableNative": { params: Record<string, never>; result: string };
    "fixture.durableRead": { params: Record<string, never>; result: string };
    "fixture.callbackWrite": { params: Record<string, never>; result: string };
  }
}

type Command = Parameters<
  DurableStore<ApplicationWrite, unknown>["execute"]
>[0];

async function requestFixture() {
  const store = await openApplicationDurableStore({
    statePath: await tempDir("receipt-worker-"),
    busyms: 0,
    reads: (queries) => ({ requests: requestReadProjections(queries) }),
  });
  // This slice still borrows the registry's direct store port for diagnostics.
  // Trap any serving write instead of opening a second connection.
  const registry = new RpcRegistry({} as Harness, {
    availability: { status: () => ({ degraded: false }) },
    write() {
      throw new Error("Unexpected serving write");
    },
  } as unknown as OtkDb);
  const commands: Command[] = [];
  const gates: {
    match(command: Command): boolean;
    reached: PromiseWithResolvers<void>;
    release: PromiseWithResolvers<void>;
  }[] = [];
  const receipts = new DurableStorageRequests(
    new DurableRequestRepository({
      read: store.read,
      async execute(command, lane) {
        commands.push(command);
        const gate = gates.find((gate) => gate.match(command));
        if (gate) {
          gate.reached.resolve();
          await gate.release.promise;
        }
        return await store.execute(command, lane);
      },
    }),
  );
  const requests = new RequestCoordinator({
    registry,
    receipts,
    policy: cfg().requests,
  });
  const events: RequestEvent[] = [];
  const results = new Map<string, PromiseWithResolvers<RequestEvent>>();
  const recipient = {
    send(event: RequestEvent) {
      events.push(event);
      if (event.t === "request.result" || event.t === "request.rejected") {
        results.get(event.ref.key)?.resolve(event);
      }
    },
    lease: { id: "fixture", signal: new AbortController().signal, defer() {} },
  };
  const clientID = crypto.randomUUID(), window = requests.window().id;
  function ref(): RequestRef {
    return {
      id: crypto.randomUUID(),
      clientID,
      key: crypto.randomUUID(),
      window,
    };
  }
  function row(ref: RequestRef) {
    return receipts.get({
      principal: "user",
      client_id: ref.clientID,
      intent_key: ref.key,
    });
  }
  function frames(ref: RequestRef) {
    return events.filter((event) => event.ref.key === ref.key);
  }
  function result(ref: RequestRef) {
    const result = Promise.withResolvers<RequestEvent>();
    results.set(ref.key, result);
    return result.promise;
  }
  function submit(method: string, ref: RequestRef) {
    return requests.accept(
      "user",
      { t: "request", method, ref, params: {} },
      recipient,
    );
  }
  function hold(match: (command: Command) => boolean) {
    const gate = {
      match,
      reached: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    gates.push(gate);
    return gate;
  }
  async function close() {
    for (const gate of gates) gate.release.resolve();
    await requests.stop();
    await store.close();
  }
  return {
    requests,
    registry,
    recipient,
    commands,
    store,
    ref,
    row,
    frames,
    result,
    submit,
    hold,
    close,
  };
}

test("native without an opt-in awaits durable admission, dispatch, checkpoint, and result without blocking reads", async () => {
  const f = await requestFixture();
  const registry: RpcRegistry = f.registry;
  try {
    let effects = 0, published = 0;
    registry.register("fixture.durableRead", {
      params: () => ({}),
      execution: readExecution(() => ({})),
      handler: () => "read",
    });
    registry.register("fixture.durableNative", {
      params: () => ({}),
      execution: {
        kind: "native",
        scope: () => ({}),
        receipt: () => undefined,
        checkpoint: (receipt) => receipt,
        recover: () => Promise.resolve({ state: "reload" }),
      },
      async handler({ execution }) {
        assert(execution);
        await execution.pinInstance?.("fixture-instance");
        await execution.beforeEffect();
        effects++;
        await execution.checkpoint("frecency-bumped", {
          kind: "frecency-bumped",
          value: { time: 1 },
        });
        published++;
        return "done";
      },
    });
    const admission = f.hold((command) => command.name === "requests.admit");
    const dispatch = f.hold((command) =>
      command.name === "requests.transition" &&
      command.input.patch.dispatched_at !== undefined
    );
    const checkpoint = f.hold((command) =>
      command.name === "requests.transition" &&
      command.input.patch.receipt_kind !== undefined
    );
    const completion = f.hold((command) =>
      command.name === "requests.transition" &&
      command.input.patch.state === "succeeded"
    );
    await f.requests.start();
    const write = f.ref(), read = f.ref();
    const admitted = f.requests.accept("user", {
      t: "request",
      method: "fixture.durableNative",
      ref: write,
      params: {},
    }, f.recipient);
    assertEquals(
      await Promise.race([
        admission.reached.promise.then(() => "writer"),
        admitted.then(() => f.frames(write).at(-1)),
      ]),
      "writer",
    );
    assertEquals(f.frames(write), []);
    assertEquals(f.row(write), undefined);
    await f.requests.accept("user", {
      t: "request.resume",
      items: [{ ref: write, after: 0 }],
    }, f.recipient);
    assertEquals(f.frames(write), []);
    const readResult = f.result(read);
    await f.requests.accept("user", {
      t: "request",
      method: "fixture.durableRead",
      ref: read,
      params: {},
    }, f.recipient);
    assertEquals((await readResult).t, "request.result");
    await f.requests.accept("user", {
      t: "request.resume",
      items: [{ ref: read, after: 1 }],
    }, f.recipient);
    assertEquals(f.frames(read).at(-1)?.t, "request.result");
    assertEquals(f.commands.map((command) => command.name), ["requests.admit"]);
    admission.release.resolve();
    await admitted;
    await dispatch.reached.promise;
    assertEquals(f.row(write)?.scope_instance, "fixture-instance");
    assertEquals(f.row(write)?.dispatched_at, null);
    assertEquals(effects, 0);
    dispatch.release.resolve();
    await checkpoint.reached.promise;
    assertEquals(effects, 1);
    assertEquals(published, 0);
    assertEquals(f.row(write)?.receipt_kind, null);
    checkpoint.release.resolve();
    await completion.reached.promise;
    assertEquals(published, 1);
    assertEquals(f.row(write)?.receipt_kind, "frecency-bumped");
    assert(!f.frames(write).some((event) => event.t === "request.result"));
    completion.release.resolve();
    await f.requests.idle();
    assertEquals(f.frames(write).at(-1)?.t, "request.result");
    assertEquals(f.row(write)?.state, "succeeded");
  } finally {
    await f.close();
  }
});

test("unjoined callbacks fail before entering a handler, while named prefs completion is atomic", async () => {
  const f = await requestFixture();
  const registry: RpcRegistry = f.registry;
  try {
    let callbacks = 0, published = 0;
    const policy = {
      kind: "local" as const,
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => Promise.resolve({ state: "reload" as const }),
    };
    registry.register("fixture.callbackWrite", {
      params: () => ({}),
      execution: policy,
      handler() {
        callbacks++;
        return "not allowed";
      },
    });
    f.registry.register("prefs.set", {
      params: () => ({}),
      execution: { ...policy, durable: "prefs.completeSet" },
      async handler({ execution }) {
        assert(execution?.localCommand);
        const committed = await execution.localCommand({
          name: "prefs.completeSet",
          input: { keyName: "theme", value: "dark" },
        });
        published++;
        return committed.value;
      },
    });
    const completion = f.hold((command) =>
      command.name === "prefs.completeSet"
    );
    await f.requests.start();
    const unsupported = f.ref();
    await f.requests.accept("user", {
      t: "request",
      method: "fixture.callbackWrite",
      ref: unsupported,
      params: {},
    }, f.recipient);
    await f.requests.idle();
    assertEquals(callbacks, 0);
    assertEquals(f.frames(unsupported).at(-1)?.t, "request.rejected");
    assertEquals(f.commands, []);
    const ref = f.ref();
    await f.requests.accept("user", {
      t: "request",
      method: "prefs.set",
      ref,
      params: {},
    }, f.recipient);
    await completion.reached.promise;
    assertEquals(published, 0);
    assertEquals(f.row(ref)?.state, "running");
    completion.release.resolve();
    await f.requests.idle();
    assertEquals(published, 1);
    assertEquals(f.row(ref)?.state, "succeeded");
    const result = f.frames(ref).at(-1);
    assert(result?.t === "request.result" && result.outcome.ok);
  } finally {
    await f.close();
  }
});

test("an unknown dispatch acknowledgement without an opt-in never invokes native or resubmits during recovery", async () => {
  const f = await requestFixture();
  const registry: RpcRegistry = f.registry;
  try {
    let effects = 0;
    registry.register("fixture.durableNative", {
      params: () => ({}),
      execution: {
        kind: "native",
        scope: () => ({}),
        receipt: () => undefined,
        recover: () => Promise.resolve({ state: "reload" }),
      },
      async handler({ execution }) {
        await execution!.beforeEffect();
        effects++;
        return "done";
      },
    });
    const dispatch = f.hold((command) =>
      command.name === "requests.transition" &&
      command.input.patch.dispatched_at !== undefined
    );
    await f.requests.start();
    const ref = f.ref();
    const control = {
      t: "request",
      method: "fixture.durableNative",
      ref,
      params: {},
    } as const;
    await f.requests.accept("user", control, f.recipient);
    assertEquals(f.frames(ref)[0]?.t, "request.accepted");
    await dispatch.reached.promise;
    dispatch.release.reject(
      Object.assign(new Error("lost dispatch acknowledgement"), {
        name: "WriterUnavailable",
      }),
    );
    await f.requests.idle();
    f.requests.storageRecovered();
    await f.requests.accept("user", control, f.recipient);
    await f.requests.idle();
    assertEquals(
      f.commands.filter((command) =>
        command.name === "requests.transition" &&
        command.input.patch.dispatched_at !== undefined
      ).length,
      1,
    );
    assertEquals(effects, 0);
    assert(!f.frames(ref).some((event) => event.t === "request.result"));
  } finally {
    await f.close();
  }
});

test("a dispatch CAS loser reads the winning receipt and never invokes native", async () => {
  const f = await requestFixture();
  const registry: RpcRegistry = f.registry;
  try {
    let effects = 0;
    registry.register("fixture.durableNative", {
      params: () => ({}),
      execution: {
        kind: "native",
        scope: () => ({}),
        receipt: () => undefined,
        recover: () => Promise.resolve({ state: "reload" }),
      },
      async handler({ execution }) {
        await execution!.beforeEffect();
        effects++;
        return "done";
      },
    });
    const dispatch = f.hold((command) =>
      command.name === "requests.transition" &&
      command.input.patch.dispatched_at !== undefined
    );
    await f.requests.start();
    const ref = f.ref();
    await f.submit("fixture.durableNative", ref);
    assertEquals(f.frames(ref)[0]?.t, "request.accepted");
    await dispatch.reached.promise;
    const row = f.row(ref);
    assert(row);
    const winner = await f.store.execute({
      name: "requests.transition",
      input: {
        key: row,
        expectedSeq: row.seq,
        patch: { dispatched_at: Date.now(), owner_run: "winner" },
      },
    });
    dispatch.release.resolve();
    await f.requests.idle();
    assertEquals(f.row(ref), winner.value);
    assertEquals(effects, 0);
    assertEquals(f.frames(ref).at(-1), {
      t: "request.progress",
      ref,
      seq: winner.value.seq,
      progress: { phase: "running", code: "working" },
    });
    assertEquals(
      f.commands.filter((command) =>
        command.name === "requests.transition" &&
        command.input.patch.dispatched_at !== undefined
      ).length,
      1,
    );
  } finally {
    await f.close();
  }
});

test("maintenance joins one bounded durable sweep while read receipts remain volatile", async () => {
  const f = await requestFixture();
  try {
    const hold = f.hold((command) => command.name === "requests.sweep");
    await f.requests.start();
    const sweep = f.requests.maintenance();
    await hold.reached.promise;
    assertEquals(f.requests.maintenance() === sweep, true);
    assertEquals(f.commands.map((command) => command.name), ["requests.sweep"]);
    let stopped = false;
    const stopping = f.requests.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(stopped, false);
    hold.release.resolve();
    assertEquals(await sweep, 0);
    await stopping;
  } finally {
    await f.close();
  }
});
