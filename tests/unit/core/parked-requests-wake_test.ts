// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  DirectoryCatalogs,
  type Harness,
  type HarnessSink,
  type ProviderReadPort,
} from "@otk/harness";
import {
  ascendingID,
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
import { register as registerCommands } from "../../../core/features/commands.ts";
import { register as registerPrompt } from "../../../core/features/prompt.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import {
  captureReadConnection,
  readHarnessFailure,
  withHarnessFailure,
} from "../../../core/requests/harness-failure.ts";
import { readExecution } from "../../../core/requests/policies.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { fixture } from "./support.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "test.parked": {
      params: { owner: string; target?: string };
      result: string;
    };
  }
}

async function setup(
  harness: Harness = {} as Harness,
  published?: (event: RequestEvent) => void,
) {
  const db = new OtkDb(await fixture(), [
    requestsMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const registry = new RpcRegistry(harness, db);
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
  const events: RequestEvent[] = [];
  const recipient = {
    send: (event: RequestEvent) => {
      events.push(event);
      published?.(event);
    },
    lease: { id: "socket", signal: new AbortController().signal, defer() {} },
  };
  await coordinator.start();
  const window = coordinator.window().id;
  return {
    db,
    registry,
    coordinator,
    events,
    async request(method: string, params: Record<string, unknown>) {
      const ref = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        window,
      };
      await coordinator.accept(
        "local",
        { t: "request", ref, method, params },
        recipient,
      );
      return ref;
    },
    resume(ref: RequestEvent["ref"]) {
      return coordinator.accept("local", {
        t: "request.resume",
        items: [{ ref, after: 0 }],
      }, recipient);
    },
    async close() {
      await coordinator.stop();
      await db.close();
    },
  };
}

test("an unavailable read without a harness route stays pending for explicit resume", async () => {
  const { registry, coordinator, request, resume, events, close } =
    await setup();
  let reads = 0;
  registry.register("test.parked", {
    params: (p) => ({ owner: String(p.owner) }),
    execution: readExecution(() => ({})),
    handler: () => {
      if (++reads === 1) {
        throw new OperationFailure(
          "unavailable",
          "native.unavailable",
          undefined,
        );
      }
      return "recovered";
    },
  });
  try {
    const ref = await request("test.parked", { owner: "" });
    await coordinator.idle();
    const waiting = events.at(-1);
    assert(waiting?.t === "request.progress");
    assertEquals(waiting.progress, { phase: "waiting", code: "working" });
    coordinator.wake("unrelated", "next-generation");
    await coordinator.idle();
    assertEquals(reads, 1);
    await resume(ref);
    await coordinator.idle();
    assertEquals(reads, 2);
    const result = events.at(-1);
    assert(result?.t === "request.result");
    assertEquals(result.outcome, { ok: true, result: "recovered" });
  } finally {
    await close();
  }
});

test("wake replays all parked reads only on the failed harness's next generation", async () => {
  const { registry, coordinator, request, events, close } = await setup();
  let ready = false, attempts = 0;
  registry.register("test.parked", {
    params: (p) => ({ owner: String(p.owner), target: String(p.target) }),
    execution: readExecution(({ target }) => ({ resource: target })),
    handler: (_ctx, { owner }) =>
      withHarnessFailure(owner, () => {
        attempts++;
        if (!ready) {
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            undefined,
          );
        }
        return owner;
      }),
  });
  try {
    coordinator.wake("second", "generation-one");
    await request("test.parked", { owner: "second", target: "first-read" });
    await request("test.parked", { owner: "second", target: "second-read" });
    await coordinator.idle();
    assertEquals(
      events.filter((e) =>
        e.t === "request.progress" && e.progress.code === "backend-unavailable"
      ).length,
      2,
    );
    ready = true;
    coordinator.wake("first", "other-generation");
    coordinator.wake("second", "generation-one");
    await coordinator.idle();
    assertEquals(attempts, 2);
    coordinator.wake("second", "generation-two");
    await coordinator.idle();
    assertEquals(attempts, 4);
    assertEquals(
      events.filter((e) => e.t === "request.result" && e.outcome.ok).length,
      2,
    );
  } finally {
    await close();
  }
});

test("wake remembers a reconnect edge before an unavailable attempt unwinds", async () => {
  const { registry, coordinator, request, events, close } = await setup();
  let attempts = 0;
  registry.register("test.parked", {
    params: (p) => ({ owner: String(p.owner) }),
    execution: readExecution(() => ({})),
    handler: (_ctx, { owner }) =>
      withHarnessFailure(owner, () => {
        if (++attempts === 1) {
          coordinator.wake(owner, "next-generation");
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            undefined,
          );
        }
        return owner;
      }),
  });
  try {
    await request("test.parked", { owner: "second" });
    await coordinator.idle();
    assertEquals(attempts, 2);
    assertEquals(events.at(-1)?.t, "request.result");
  } finally {
    await close();
  }
});

test("startup completion wakes a read parked after the readable edge", async function () {
  const { registry, coordinator, request, events, close } = await setup();
  const owner = "host";
  const generation = "starting";
  let ready = false;
  let attempts = 0;
  registry.register("test.parked", {
    params: (p) => ({ owner: String(p.owner) }),
    execution: readExecution(() => ({})),
    handler: (_ctx, { owner }) =>
      withHarnessFailure(owner, () => {
        attempts++;
        if (!ready) {
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            undefined,
          );
        }
        return owner;
      }),
  });
  try {
    coordinator.wakeReadable(owner, generation);
    const ref = await request("test.parked", { owner });
    await coordinator.idle();
    const waiting = events.at(-1);
    assert(waiting?.t === "request.progress");
    assertEquals(waiting.progress, {
      phase: "waiting",
      code: "backend-unavailable",
    });
    assertEquals(attempts, 1);

    ready = true;
    coordinator.wake(owner, generation);
    await coordinator.idle();
    const result = events.at(-1);
    assert(result?.t === "request.result");
    assertEquals(result.ref, ref);
    assertEquals(result.outcome, { ok: true, result: owner });
    assertEquals(attempts, 2);
  } finally {
    await close();
  }
});

test("D113: native readiness edge during parking resumes the unfenced intent", async () => {
  const harness = stub();
  const instances = InstanceRegistry.standalone(harness);
  const owner = instances.default;
  const { db, registry, coordinator, request, events, close } = await setup(
    harness,
    (event) => {
      if (
        event.t === "request.progress" &&
        event.progress.code === "backend-unavailable"
      ) {
        owner.connectionState = "connected";
        coordinator.wake(owner.descriptor.id, owner.providerGeneration);
      }
    },
  );
  registry.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  let effects = 0, recoveries = 0;
  registry.register("test.parked", {
    params: (p) => ({ owner: String(p.owner) }),
    execution: {
      kind: "native",
      scope: () => ({}),
      receipt: () => undefined,
      recover: () => {
        recoveries++;
        return Promise.resolve({ state: "reload" });
      },
    },
    handler: async (ctx, { owner }) => {
      await ctx.execution!.beforeEffect();
      effects++;
      return owner;
    },
  });
  try {
    await owner.start({} as HarnessSink);
    const ref = await request("test.parked", { owner: "original" });
    await coordinator.idle();
    const result = events.at(-1);
    assert(result?.t === "request.result");
    assertEquals(result.ref, ref);
    assertEquals(result.outcome, { ok: true, result: "original" });
    assertEquals([effects, recoveries], [1, 0]);
  } finally {
    await close();
    await owner.stop();
  }
});

test("a live command catalog read survives the initial native connection reset", async () => {
  const entered = Promise.withResolvers<void>();
  const commands = [{ name: "probe", aliases: [], source: "server" as const }];
  const catalogs = new DirectoryCatalogs({
    read: (
      _kind: string,
      _input: unknown,
      options: { signal: AbortSignal },
    ) => {
      return readingCatalog(options.signal);
    },
    release() {},
  } as unknown as ProviderReadPort, { pending: 4 });
  let attempts = 0;
  function readingCatalog(signal: AbortSignal) {
    if (++attempts !== 1) return Promise.resolve(commands);
    return new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
      entered.resolve();
    });
  }
  const harness = stub({
    commands: {
      listCommands: (_, signal) => catalogs.get("/project", "commands", signal),
      command: () => Promise.reject(new Error("Unexpected command effect")),
    },
  });
  const { db, registry, coordinator, request, events, close } = await setup(
    harness,
  );
  const instances = InstanceRegistry.standalone(harness);
  const owner = instances.default;
  registry.bindSessions(
    instances,
    new OwnershipMap(new SessionOwners(db), () => {}),
  );
  registerCommands(registry);
  try {
    const ref = await request("commands.list", { sessionID: "tstv1-session" });
    await entered.promise;
    catalogs.reset();
    await coordinator.idle();
    const waiting = events.at(-1);
    assert(waiting?.t === "request.progress");
    assertEquals(waiting.progress, {
      phase: "waiting",
      code: "backend-unavailable",
    });
    owner.connectionState = "connected";
    coordinator.wake(owner.descriptor.id, owner.providerGeneration);
    await coordinator.idle();
    const result = events.at(-1);
    assert(result?.t === "request.result");
    assertEquals(result.ref, ref);
    assertEquals(result.outcome, { ok: true, result: commands });
    assertEquals(attempts, 2);
  } finally {
    await close();
    await catalogs.stop();
  }
});

test("D113: only a live read interrupted by its native connection handoff can park", () => {
  const owner = InstanceRegistry.standalone(stub()).default;
  const signal = new AbortController().signal;
  const abort = new DOMException("Read attempt retired", "AbortError");
  const failure = new Error("Read failed");
  const starting = captureReadConnection(owner);
  owner.connectionState = "connected";
  const connected = captureReadConnection(owner);
  assertEquals(readHarnessFailure(abort, signal, connected), abort);
  assertEquals(readHarnessFailure(abort, signal, undefined), abort);
  assertEquals(readHarnessFailure(failure, signal, starting), failure);
  assertEquals(readHarnessFailure(abort, AbortSignal.abort(), starting), abort);

  owner.connectionState = "reconnecting";
  owner.connectionState = "connected";
  for (const handoff of [starting, connected]) {
    const interrupted = readHarnessFailure(abort, signal, handoff);
    assert(interrupted instanceof OperationFailure);
    assertEquals(interrupted.outcome, "unavailable");
    assertEquals(interrupted.cause, abort);
  }
});

test("D113: catalog replay across a readiness edge reports one outage", async () => {
  const { registry, coordinator, request, events, close } = await setup();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ready = { providers: [], defaultState: "unknown" as const };
  let attempts = 0;
  let status: number | undefined = 503;
  const diagnostics: string[] = [];
  const catalogs = new DirectoryCatalogs({
    read: async () => {
      if (++attempts === 1) {
        entered.resolve();
        await release.promise;
      }
      if (status === undefined) return ready;
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        undefined,
        { reason: "Fixture catalog unavailable", status },
      );
    },
    release() {},
  } as unknown as ProviderReadPort, {
    pending: 4,
    diagnostic(cause) {
      assert(cause instanceof OperationFailure);
      diagnostics.push(cause.diagnosticID);
    },
  });
  const lease = catalogs.acquire("/project");
  const failures: string[] = [];
  const unwatch = lease.subscribe(() => {
    const state = lease.snapshot().values.models;
    if (state?.state === "unavailable" && state.failure) {
      failures.push(state.failure.diagnosticID);
    }
  });
  registry.register("test.parked", {
    params: (p) => ({ owner: String(p.owner) }),
    execution: readExecution(() => ({})),
    handler: (_ctx, { owner }) =>
      withHarnessFailure(owner, async () => {
        await lease.get("models");
        return owner;
      }),
  });
  try {
    await request("test.parked", { owner: "host" });
    await entered.promise;
    coordinator.wake("host", "connected-after-demand-started");
    release.resolve();
    await coordinator.idle();
    assertEquals(attempts, 2, "The readiness edge must still replay the read");
    assertEquals(failures.length, 2, "Both read failures inform the picker");
    assertEquals(lease.snapshot().values.models?.state, "unavailable");
    assertEquals(
      events.filter((event) =>
        event.t === "request.progress" &&
        event.progress.code === "backend-unavailable"
      ).length,
      2,
    );
    assertEquals(new Set(failures).size - 1, 0, "Duplicate sticky notice keys");
    assertEquals(new Set(diagnostics).size, 2, "Keep both attempt diagnostics");
    assertEquals(failures[0], diagnostics[0], "Notice retains its source ID");

    status = 502;
    await lease.get("models").catch(() => {});
    assert(failures.at(-1) !== failures[0], "A different cause has a new key");
    status = undefined;
    assertEquals(await lease.get("models"), ready);
    status = 503;
    catalogs.invalidate("/project", ["models"]);
    await lease.get("models").catch(() => {});
    assert(
      failures.at(-1) !== failures[0],
      "Recovery ends the previous outage",
    );
  } finally {
    release.resolve();
    unwatch();
    lease.release();
    await close();
    await catalogs.stop();
  }
});

for (const proof of ["queued", "started", "missing", "failed-read"] as const) {
  test(`recoverPrompt ${proof} settles the fenced effect without resending`, async () => {
    let sent = 0, reads = 0;
    const messageID = ascendingID("msg");
    const harness = stub({
      prompt: {
        prompt: () =>
          withHarnessFailure("second", () => {
            sent++;
            throw new OperationFailure(
              "unknown",
              "native.unknown",
              undefined,
            );
          }),
        abort: () => Promise.resolve(),
        findSubmission: (session: string, id: string) => {
          reads++;
          assertEquals([session, id], ["tstv1-session", messageID]);
          if (proof === "failed-read") throw new Error("History read failed");
          return Promise.resolve(
            proof === "missing" ? undefined : { messageID, state: proof },
          );
        },
      },
    });
    const { registry, coordinator, request, events, close } = await setup(
      harness,
    );
    registerPrompt(registry);
    try {
      await request("session.prompt", {
        sessionID: "tstv1-session",
        messageID,
        mode: "normal",
        parts: [{ kind: "text", text: "once" }],
      });
      await coordinator.idle();
      assertEquals(reads, 0);
      assert(
        events.some((e) =>
          e.t === "request.progress" &&
          e.progress.code === "backend-unavailable"
        ),
      );
      coordinator.wake("second", "next-generation");
      await coordinator.idle();
      assertEquals([sent, reads], [1, 1]);
      const result = events.at(-1);
      assert(result?.t === "request.result");
      if (proof === "queued" || proof === "started") {
        assertEquals(result.outcome, {
          ok: true,
          result: { messageID, state: proof },
        });
      } else {
        assert(!result.outcome.ok);
        assertEquals(result.outcome.error.facts?.outcome, "unknown");
        assertEquals(result.outcome.error.retry, "none");
      }
    } finally {
      await close();
    }
  });
}

test("a session's native ordering permission is visible while another effect holds it", async () => {
  const { coordinator } = await setup();
  const signal = new AbortController().signal;
  const release = Promise.withResolvers<void>();
  try {
    assertEquals(coordinator.sessionEffectPending("local", "s"), false);
    const holding = coordinator.sessionEffect(
      "local",
      "s",
      signal,
      () => release.promise,
    );
    assertEquals(coordinator.sessionEffectPending("local", "s"), true);
    assertEquals(coordinator.sessionEffectPending("local", "other"), false);
    assertEquals(coordinator.sessionEffectPending("someone", "s"), false);
    release.resolve();
    await holding;
    await Promise.resolve();
    assertEquals(coordinator.sessionEffectPending("local", "s"), false);
  } finally {
    release.resolve();
    await coordinator.stop();
  }
});

async function assertSessionEffectSettlement() {
  const sessionID = "tstv1-session";
  const messageID = ascendingID("msg");
  const releaseNative = Promise.withResolvers<void>();
  const harness = stub({
    prompt: {
      async prompt() {
        await releaseNative.promise;
        return { messageID, state: "queued" };
      },
      abort: () => Promise.resolve(),
    },
  });
  const { registry, coordinator, request, events, close } = await setup(
    harness,
  );
  const signal = new AbortController().signal;
  const releaseFirst = Promise.withResolvers<void>();
  const releaseLast = Promise.withResolvers<void>();
  const firstStarted = Promise.withResolvers<void>();
  const lastStarted = Promise.withResolvers<void>();
  const settlements: { principal: string; id: string; pending: boolean }[] = [];
  function recordSettlement(principal: string, id: string): void {
    settlements.push({
      principal,
      id,
      pending: coordinator.sessionEffectPending(principal, id),
    });
  }

  try {
    coordinator.listenSessionEffectSettled(recordSettlement);
    const first = coordinator.sessionEffect(
      "local",
      sessionID,
      signal,
      function holdFirst() {
        firstStarted.resolve();
        return releaseFirst.promise;
      },
    );
    await firstStarted.promise;
    const last = coordinator.sessionEffect(
      "local",
      sessionID,
      signal,
      function holdLast() {
        lastStarted.resolve();
        return releaseLast.promise;
      },
    );
    releaseFirst.resolve();
    await first;
    await lastStarted.promise;
    assertEquals(coordinator.sessionEffectPending("local", sessionID), true);
    assertEquals(settlements, []);

    releaseLast.resolve();
    await last;
    await coordinator.idle();
    const settled = { principal: "local", id: sessionID, pending: false };
    assertEquals(settlements, [settled]);

    registerPrompt(registry);
    const ref = await request("session.prompt", {
      sessionID,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "once" }],
    });
    assertEquals(coordinator.sessionEffectPending("local", sessionID), true);
    assertEquals(settlements, [settled]);
    releaseNative.resolve();
    await coordinator.idle();
    const result = events.find((event) =>
      event.t === "request.result" && event.ref.id === ref.id
    );
    assert(result?.t === "request.result");
    assertEquals(result.outcome, {
      ok: true,
      result: { messageID, state: "queued" },
    });
    assertEquals(settlements, [settled, settled]);
  } finally {
    releaseFirst.resolve();
    releaseLast.resolve();
    releaseNative.resolve();
    await close();
  }
}

test(
  "session effect settlement is visible only after the last ordered effect",
  assertSessionEffectSettlement,
);
