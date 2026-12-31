// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { RequestEvent, RequestRef } from "@otk/protocol";
import {
  OtkDb,
  type RequestRecord,
  Requests,
  requestsMigrations,
  StorageAvailability,
  StorageFailure,
} from "@otk/store";
import { RequestCoordinator, RpcRegistry } from "../../../core/mod.ts";
import {
  abandonedInputFailure,
  canSupersedeRestartedInputWait,
  isAbandonedWindowExpired,
  isUndispatchedInputWait,
} from "../../../core/requests/abandoned-input.ts";
import { StorageRequests } from "../../../core/requests/storage.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import { cfg, fixture } from "./support.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "abandoned.write": {
      params: { target: string; value: string; sessionID?: string };
      result: string;
    };
    "abandoned.native": { params: { value: string }; result: string };
    "abandoned.custody": { params: { value: string }; result: string };
  }
  interface RequestReceipts {
    "abandoned.written": { value: string };
  }
}

function sampleRecord(overrides: Partial<RequestRecord> = {}): RequestRecord {
  return {
    principal: "local",
    client_id: "00000000-0000-4000-8000-000000000001",
    intent_key: "00000000-0000-4000-8000-000000000002",
    window_id: "00000000-0000-4000-8000-000000000003",
    method: "abandoned.write",
    fingerprint: "a".repeat(64),
    execution: "local",
    state: "waiting",
    seq: 2,
    accepted_at: 1000,
    updated_at: 1000,
    retention_until: 20_000,
    dispatched_at: null,
    owner_run: null,
    scope_session: "tstv1-session",
    scope_directory: null,
    scope_resource: "same",
    scope_instance: null,
    progress_code: "input-required",
    progress_completed: null,
    progress_total: null,
    receipt_kind: null,
    receipt_json: null,
    error_code: null,
    error_retry: null,
    error_field: null,
    diagnostic_id: null,
    error_facts: null,
    origin: null,
    ...overrides,
  };
}

Deno.test("abandoned-input helpers classify undispatched input waits, expiry, supersession and failures", () => {
  const waiting = sampleRecord();
  assertEquals(
    isUndispatchedInputWait({ record: waiting, policy: {} }),
    true,
  );
  assertEquals(
    isUndispatchedInputWait({ record: waiting, policy: {}, prepared: {} }),
    false,
  );
  assertEquals(
    isUndispatchedInputWait({
      record: waiting,
      policy: {},
      work: Promise.resolve(),
    }),
    false,
  );
  assertEquals(
    isUndispatchedInputWait({ record: waiting, policy: {} }, true),
    false,
  );
  assertEquals(
    isUndispatchedInputWait({
      record: sampleRecord({ dispatched_at: 1500 }),
      policy: {},
    }),
    false,
  );
  assertEquals(
    isUndispatchedInputWait({
      record: sampleRecord({ state: "succeeded" }),
      policy: {},
    }),
    false,
  );
  assertEquals(
    isUndispatchedInputWait({
      record: sampleRecord({ state: "failed" }),
      policy: {},
    }),
    false,
  );
  assertEquals(
    isUndispatchedInputWait({
      record: sampleRecord({ state: "released" }),
      policy: {},
    }),
    false,
  );
  assertEquals(
    isUndispatchedInputWait({
      record: waiting,
      policy: { recoverOnStart: () => true },
    }),
    false,
  );

  assertEquals(
    isAbandonedWindowExpired(waiting, { expires_at: 10_000 }, 9_999),
    false,
  );
  assertEquals(
    isAbandonedWindowExpired(waiting, { expires_at: 10_000 }, 10_000),
    true,
  );
  assertEquals(
    isAbandonedWindowExpired(waiting, undefined, 5_000),
    true,
  );
  assertEquals(
    isAbandonedWindowExpired(
      sampleRecord({ retention_until: 5_000 }),
      { expires_at: 10_000 },
      5_000,
    ),
    true,
  );

  assertEquals(
    canSupersedeRestartedInputWait({
      record: waiting,
      policy: {},
      restarted: true,
    }),
    true,
  );
  assertEquals(
    canSupersedeRestartedInputWait({
      record: waiting,
      policy: {},
    }),
    false,
  );
  assertEquals(
    canSupersedeRestartedInputWait(
      { record: waiting, policy: {}, restarted: true },
      true,
    ),
    false,
  );

  const expired = abandonedInputFailure("expired");
  assertEquals(expired.failure.code, "request.expired");
  assertEquals(expired.failure.retry, "none");
  assertEquals(expired.failure.facts?.outcome, "rejected");

  const superseded = abandonedInputFailure("superseded");
  assertEquals(superseded.failure.code, "request.superseded");
  assertEquals(superseded.failure.retry, "none");
  assertEquals(superseded.failure.facts?.outcome, "rejected");
});

async function setup(initialNow = 10_000) {
  const root = await fixture();
  const availability = new StorageAvailability();
  const db = new OtkDb(root, [requestsMigrations], {
    busyms: 0,
    availability,
  });
  const backend = stub();
  const registry = new RpcRegistry(backend, db);
  const durable = new Requests(db);
  db.connection.exec(
    "CREATE TABLE target_writes (target TEXT PRIMARY KEY, value TEXT)",
  );
  const blocked = new Set<string>();
  const commits: string[] = [];
  let nativeCalls = 0;
  let custodyRecoveries = 0;
  let now = initialNow;
  const fault = new StorageFailure("io", `${root}/otk.db`, "write", undefined);

  registry.register("abandoned.write", {
    params: (p) => ({
      target: String(p.target),
      value: String(p.value),
      ...(typeof p.sessionID === "string" ? { sessionID: p.sessionID } : {}),
    }),
    execution: {
      kind: "local",
      ordering: "target",
      scope: (p) => ({
        resource: p.target,
        sessionID: p.sessionID ?? "tstv1-abandoned",
      }),
      receipt: (value) => ({ kind: "abandoned.written", value: { value } }),
      recover: (_ctx, record) =>
        Promise.resolve({
          state: "complete",
          result: JSON.parse(record.receipt_json!).value,
        }),
    },
    handler: (ctx, p) =>
      ctx.execution!.local((tx) => {
        db.connection.prepare(
          "INSERT OR REPLACE INTO target_writes VALUES (?,?)",
        ).run(p.target, p.value);
        db.afterCommit(tx, () => commits.push(p.value));
        if (blocked.has(p.value)) throw fault;
        return p.value;
      }, (value) => ({ kind: "abandoned.written", value: { value } })),
  });

  registry.register("abandoned.native", {
    params: (p) => ({ value: String(p.value) }),
    execution: {
      kind: "native",
      scope: () => ({ sessionID: "tstv1-native" }),
      receipt: (value) => ({ kind: "abandoned.written", value: { value } }),
      recover: () =>
        Promise.resolve({
          state: "pending",
          progress: { phase: "reconciling", code: "checking-outcome" },
        }),
    },
    handler: async (ctx, p) => {
      await ctx.execution!.beforeEffect();
      nativeCalls++;
      return p.value;
    },
  });

  registry.register("abandoned.custody", {
    params: (p) => ({ value: String(p.value) }),
    execution: {
      kind: "native",
      scope: () => ({ sessionID: "tstv1-custody" }),
      recoverOnStart: () => true,
      receipt: (value) => ({ kind: "abandoned.written", value: { value } }),
      recover: () => {
        custodyRecoveries++;
        return Promise.resolve({
          state: "pending",
          progress: { phase: "reconciling", code: "checking-outcome" },
        });
      },
    },
    handler: (_ctx, p) => Promise.resolve(p.value),
  });

  const events: RequestEvent[] = [];
  const recipient = {
    send: (event: RequestEvent) => events.push(event),
    lease: { id: "socket", signal: new AbortController().signal, defer() {} },
  };
  let failTransitions = false;
  const make = (windowms = 10_000, retentionms = 20_000) => {
    const receipts = new StorageRequests(durable);
    const originalTransition = receipts.transition.bind(receipts);
    receipts.transition = (...args) => {
      if (failTransitions) throw fault;
      return originalTransition(...args);
    };
    return new RequestCoordinator({
      registry,
      receipts,
      clock: () => now,
      policy: {
        ...cfg().requests,
        windowms,
        retentionms,
        sweepbatch: 32,
      },
    });
  };
  const send = async (
    coordinator: RequestCoordinator,
    target: string,
    value: string,
    ref: RequestRef = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: coordinator.window().id,
    },
    sessionID = "tstv1-abandoned",
  ) => {
    await coordinator.accept("local", {
      t: "request",
      ref,
      method: "abandoned.write",
      params: { target, value, sessionID },
    }, recipient);
    return ref;
  };
  const rowValue = (target: string) =>
    (db.connection.prepare("SELECT value FROM target_writes WHERE target=?")
      .get(target) as { value: string } | undefined)?.value;
  return {
    db,
    durable,
    blocked,
    commits,
    events,
    recipient,
    make,
    send,
    rowValue,
    get now() {
      return now;
    },
    set now(value: number) {
      now = value;
    },
    get failTransitions() {
      return failTransitions;
    },
    set failTransitions(value: boolean) {
      failTransitions = value;
    },
    get nativeCalls() {
      return nativeCalls;
    },
    get custodyRecoveries() {
      return custodyRecoveries;
    },
  };
}

test("start settles already-expired undispatched receipts with no-effect proof and releases target claims", async () => {
  const f = await setup();
  const original = f.make(5_000, 10_000);
  let restarted: RequestCoordinator | undefined;
  try {
    await original.start();
    f.blocked.add("old");
    const old = await f.send(original, "same", "old");
    await original.idle();
    assertEquals(f.durable.hasUnsettledForSession("tstv1-abandoned"), true);
    await original.stop();
    f.blocked.clear();

    // Advance past admission window expiry (10_000 + 5_000) before restart.
    f.now = 16_000;
    restarted = f.make(5_000, 10_000);
    await restarted.start();

    const record = f.durable.get({
      principal: "local",
      client_id: old.clientID,
      intent_key: old.key,
    })!;
    assertEquals(record.state, "failed");
    assertEquals(record.dispatched_at, null);
    assertEquals(record.error_code, "request.expired");
    assertEquals(record.error_retry, "none");
    assertEquals(JSON.parse(record.error_facts!).outcome, "rejected");
    assertEquals(f.durable.hasUnsettledForSession("tstv1-abandoned"), false);

    // A newer mutation on the same target succeeds immediately.
    await f.send(restarted, "same", "fresh");
    await restarted.idle();
    assertEquals(f.commits, ["fresh"]);
    assertEquals(f.rowValue("same"), "fresh");
  } finally {
    await original.stop();
    await restarted?.stop();
    await f.db.close();
  }
});

test("live-window undispatched receipt preserves same-browser recovery across restart", async () => {
  const f = await setup();
  const original = f.make(10_000, 20_000);
  let restarted: RequestCoordinator | undefined;
  try {
    await original.start();
    f.blocked.add("recoverable");
    const ref = await f.send(original, "same", "recoverable");
    await original.idle();
    await original.stop();
    f.blocked.clear();

    f.now = 15_000; // Still inside the 10_000ms window.
    restarted = f.make(10_000, 20_000);
    await restarted.start();
    f.events.length = 0;

    await restarted.accept("local", {
      t: "request.resume",
      items: [{ ref, after: 0 }],
    }, f.recipient);
    const progress = f.events.find((e) => e.t === "request.progress");
    assert(progress?.t === "request.progress");
    assertEquals(progress.progress, {
      phase: "waiting",
      code: "input-required",
    });

    // Originating browser resends retained parameters.
    await f.send(restarted, "same", "recoverable", ref);
    await restarted.idle();
    assertEquals(f.commits, ["recoverable"]);
    assertEquals(f.rowValue("same"), "recoverable");
  } finally {
    await original.stop();
    await restarted?.stop();
    await f.db.close();
  }
});

test("maintenance expires abandoned undispatched receipts, wakes waiting followers, and sweeps past retention", async () => {
  const f = await setup();
  const original = f.make(10_000, 20_000);
  let restarted: RequestCoordinator | undefined;
  try {
    await original.start();
    const window = original.window().id;
    const old: RequestRef = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window,
    };
    const follower: RequestRef = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window,
    };
    f.blocked.add("old").add("follower");
    await f.send(original, "same", "old", old);
    await original.idle();
    await f.send(original, "same", "follower", follower);
    await original.idle();
    await original.stop();
    f.blocked.clear();

    restarted = f.make(10_000, 20_000);
    await restarted.start();

    // Follower is resupplied while old's window is still live: must wait.
    await f.send(restarted, "same", "follower", follower);
    await restarted.idle();
    assertEquals(f.commits, []);

    // Advance past window expiry (20_000) while still inside retention (40_000).
    f.now = 25_000;
    restarted.maintenance();
    await restarted.idle();

    const oldRow = f.durable.get({
      principal: "local",
      client_id: old.clientID,
      intent_key: old.key,
    })!;
    assertEquals(oldRow.state, "failed");
    assertEquals(oldRow.dispatched_at, null);
    assertEquals(oldRow.error_code, "request.expired");
    assertEquals(JSON.parse(oldRow.error_facts!).outcome, "rejected");

    // Follower woke up and committed cleanly.
    assertEquals(f.commits, ["follower"]);
    assertEquals(f.rowValue("same"), "follower");
    assertEquals(f.durable.hasUnsettledForSession("tstv1-abandoned"), false);

    // Advance past retention_until (40_000): sweep deletes both terminal receipts.
    f.now = 45_000;
    const swept = restarted.maintenance();
    assert(swept >= 2);
    assertEquals(
      f.durable.get({
        principal: "local",
        client_id: old.clientID,
        intent_key: old.key,
      }),
      undefined,
    );
  } finally {
    await original.stop();
    await restarted?.stop();
    await f.db.close();
  }
});

test("target-ordered follower clears an expired undispatched head immediately on schedule without waiting for maintenance", async () => {
  const f = await setup();
  const original = f.make(5_000, 20_000);
  let restarted: RequestCoordinator | undefined;
  try {
    await original.start();
    const w1 = original.window().id;
    const old: RequestRef = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: w1,
    };
    f.blocked.add("old").add("follower");
    await f.send(original, "same", "old", old);
    await original.idle();
    // Follower admitted later on a fresher window.
    f.now = 12_000;
    const w2 = original.window().id;
    const follower: RequestRef = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: w2,
    };
    await f.send(original, "same", "follower", follower);
    await original.idle();
    await original.stop();
    f.blocked.clear();

    // Restart while w1 is still live (expires at 15_000).
    f.now = 14_000;
    restarted = f.make(5_000, 20_000);
    await restarted.start();

    // Now w1 expires (15_000), while w2 is still live (expires at 17_000).
    f.now = 16_000;
    // Do NOT call maintenance(); resupply follower directly.
    await f.send(restarted, "same", "follower", follower);
    await restarted.idle();

    assertEquals(f.commits, ["follower"]);
    assertEquals(
      f.durable.get({
        principal: "local",
        client_id: old.clientID,
        intent_key: old.key,
      })?.error_code,
      "request.expired",
    );
  } finally {
    await original.stop();
    await restarted?.stop();
    await f.db.close();
  }
});

test("replay and resume of an expired undispatched receipt settle it as failed without executing", async () => {
  const f = await setup();
  const original = f.make(5_000, 20_000);
  let restarted: RequestCoordinator | undefined;
  try {
    await original.start();
    f.blocked.add("stale-a").add("stale-b");
    const refA = await f.send(original, "target-a", "stale-a");
    const refB = await f.send(original, "target-b", "stale-b");
    await original.idle();
    await original.stop();
    f.blocked.clear();

    // Restart while window is live.
    f.now = 12_000;
    restarted = f.make(5_000, 20_000);
    await restarted.start();

    // Advance past window expiry (15_000) without calling maintenance().
    f.now = 16_000;
    f.events.length = 0;

    // 1. request.resume settles refA as expired.
    await restarted.accept("local", {
      t: "request.resume",
      items: [{ ref: refA, after: 0 }],
    }, f.recipient);
    const resumeResult = f.events.find((e) =>
      e.t === "request.result" && e.ref.key === refA.key
    );
    assert(resumeResult?.t === "request.result" && !resumeResult.outcome.ok);
    assertEquals(resumeResult.outcome.error.code, "request.expired");
    assertEquals(resumeResult.outcome.error.retry, "none");
    assertEquals(resumeResult.outcome.error.facts?.outcome, "rejected");

    // 2. Full request replay settles refB as expired and NEVER executes it.
    await f.send(restarted, "target-b", "stale-b", refB);
    await restarted.idle();
    const replayResult = f.events.find((e) =>
      e.t === "request.result" && e.ref.key === refB.key
    );
    assert(replayResult?.t === "request.result" && !replayResult.outcome.ok);
    assertEquals(replayResult.outcome.error.code, "request.expired");
    assertEquals(replayResult.outcome.error.facts?.outcome, "rejected");
    assertEquals(f.commits, []);
  } finally {
    await original.stop();
    await restarted?.stop();
    await f.db.close();
  }
});

test("brand-new post-restart target write supersedes an abandoned pre-restart input-wait even before window expiry", async () => {
  const f = await setup();
  // Use a realistic 24-hour admission window so expiry is far in the future.
  const dayMs = 86_400_000;
  const original = f.make(dayMs, dayMs);
  let restarted: RequestCoordinator | undefined;
  let restartedAgain: RequestCoordinator | undefined;
  try {
    await original.start();
    f.blocked.add("abandoned");
    const abandoned = await f.send(original, "plugin-policy", "abandoned");
    await original.idle();
    assertEquals(f.durable.hasUnsettledForSession("tstv1-abandoned"), true);
    await original.stop();
    f.blocked.clear();

    // Restart 5 seconds later — window still has ~24h left.
    f.now = 15_000;
    restarted = f.make(dayMs, dayMs);
    await restarted.start();
    assertEquals(f.durable.hasUnsettledForSession("tstv1-abandoned"), true);

    // Another browser submits a brand-new write targeting the same resource.
    const fresh = await f.send(restarted, "plugin-policy", "fresh");
    await restarted.idle();

    assertEquals(f.commits, ["fresh"]);
    assertEquals(f.rowValue("plugin-policy"), "fresh");
    assertEquals(f.durable.hasUnsettledForSession("tstv1-abandoned"), false);

    const oldRow = f.durable.get({
      principal: "local",
      client_id: abandoned.clientID,
      intent_key: abandoned.key,
    })!;
    assertEquals(oldRow.state, "failed");
    assertEquals(oldRow.dispatched_at, null);
    assertEquals(oldRow.error_code, "request.superseded");
    assertEquals(oldRow.error_retry, "none");
    assertEquals(JSON.parse(oldRow.error_facts!).outcome, "rejected");

    const freshRow = f.durable.get({
      principal: "local",
      client_id: fresh.clientID,
      intent_key: fresh.key,
    })!;
    assertEquals(freshRow.state, "succeeded");

    // Late replay from the old browser receives superseded failure and cannot overwrite.
    f.events.length = 0;
    await f.send(restarted, "plugin-policy", "abandoned", abandoned);
    await restarted.idle();
    const lateResult = f.events.find((e) =>
      e.t === "request.result" && e.ref.key === abandoned.key
    );
    assert(lateResult?.t === "request.result" && !lateResult.outcome.ok);
    assertEquals(lateResult.outcome.error.code, "request.superseded");
    assertEquals(lateResult.outcome.error.facts?.outcome, "rejected");
    assertEquals(f.commits, ["fresh"]);
    assertEquals(f.rowValue("plugin-policy"), "fresh");

    // A second restart must not revive the superseded receipt.
    await restarted.stop();
    restartedAgain = f.make(dayMs, dayMs);
    await restartedAgain.start();
    assertEquals(
      f.durable.hasUnsettledForSession("tstv1-abandoned"),
      false,
    );
  } finally {
    await original.stop();
    await restarted?.stop();
    await restartedAgain?.stop();
    await f.db.close();
  }
});

test("dispatched native receipts and startup-custody receipts are never expired by abandoned-input cleanup", async () => {
  const f = await setup();
  const original = f.make(5_000, 10_000);
  let restarted: RequestCoordinator | undefined;
  try {
    await original.start();
    const win = f.durable.window(f.now, 5_000);
    // Seed a dispatched native reconciling receipt and an undispatched custody receipt.
    const nativeRef: RequestRef = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: win.id,
    };
    const custodyRef: RequestRef = {
      id: crypto.randomUUID(),
      clientID: crypto.randomUUID(),
      key: crypto.randomUUID(),
      window: win.id,
    };
    f.durable.admit(sampleRecord({
      client_id: nativeRef.clientID,
      intent_key: nativeRef.key,
      window_id: win.id,
      method: "abandoned.native",
      execution: "native",
      state: "queued",
      seq: 1,
      accepted_at: f.now,
      updated_at: f.now,
      retention_until: win.expires_at + 10_000,
      scope_session: "tstv1-native",
      scope_resource: null,
      progress_code: "queued",
    }));
    f.durable.transition(
      {
        principal: "local",
        client_id: nativeRef.clientID,
        intent_key: nativeRef.key,
      },
      1,
      {
        state: "reconciling",
        dispatched_at: f.now + 10,
        updated_at: f.now + 10,
        progress_code: "checking-outcome",
      },
    );
    f.durable.admit(sampleRecord({
      client_id: custodyRef.clientID,
      intent_key: custodyRef.key,
      window_id: win.id,
      method: "abandoned.custody",
      execution: "native",
      state: "queued",
      seq: 1,
      accepted_at: f.now,
      updated_at: f.now,
      retention_until: win.expires_at + 10_000,
      scope_session: "tstv1-custody",
      scope_resource: null,
      progress_code: "queued",
    }));
    await original.stop();

    // Advance well past both window expiry and retention.
    f.now = 50_000;
    restarted = f.make(5_000, 10_000);
    await restarted.start();
    await restarted.idle();
    restarted.maintenance();

    assertEquals(
      f.durable.get({
        principal: "local",
        client_id: nativeRef.clientID,
        intent_key: nativeRef.key,
      })?.state,
      "reconciling",
    );
    assertEquals(
      f.durable.get({
        principal: "local",
        client_id: custodyRef.clientID,
        intent_key: custodyRef.key,
      })?.state,
      "reconciling",
    );
    assertEquals(f.custodyRecoveries, 1);
    assertEquals(f.nativeCalls, 0);
  } finally {
    await original.stop();
    await restarted?.stop();
    await f.db.close();
  }
});

test("settling an abandoned permission.auto receipt clears its blocked operation lamp and unblocks later changes", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [requestsMigrations], { busyms: 0 });
  const durable = new Requests(db);
  const registry = new RpcRegistry(stub(), db);
  const fault = new StorageFailure("io", `${root}/otk.db`, "write", undefined);
  let blockFirst = true;
  const applied: Array<boolean | null> = [];
  const now = 10_000;
  registry.register("permission.auto", {
    params: (p) => ({
      sessionID: String(p.sessionID),
      enabled: p.enabled as boolean | null,
    }),
    execution: {
      kind: "prepared-local",
      ordering: "target",
      scope: (p) => ({ sessionID: p.sessionID }),
      receipt: (result) => ({ kind: "approval-policy", value: result }),
      recover: (_ctx, record) =>
        Promise.resolve({
          state: "complete",
          result: JSON.parse(record.receipt_json!),
        }),
    },
    handler: (ctx, p) =>
      ctx.execution!.local((tx) => {
        if (blockFirst) throw fault;
        db.afterCommit(tx, () => applied.push(p.enabled));
        return { enabled: p.enabled ? [p.sessionID] : [], revision: 1 };
      }, (result) => ({ kind: "approval-policy", value: result })),
  });
  const make = () =>
    new RequestCoordinator({
      registry,
      receipts: new StorageRequests(durable),
      clock: () => now,
      policy: { ...cfg().requests, windowms: 10_000, retentionms: 20_000 },
    });
  const recipient = {
    send() {},
    lease: { id: "perm", signal: new AbortController().signal, defer() {} },
  };
  const original = make();
  let restarted: RequestCoordinator | undefined;
  try {
    await original.start();
    const target = { kind: "session" as const, id: "tstv1-perm" };
    await original.accept("local", {
      t: "request",
      ref: {
        id: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        key: crypto.randomUUID(),
        window: original.window().id,
      },
      method: "permission.auto",
      params: { sessionID: "tstv1-perm", enabled: true },
    }, recipient);
    await original.idle();
    await original.stop();
    blockFirst = false;

    restarted = make();
    const lampChanges: string[] = [];
    const stopListen = restarted.listenOperations((principal, changed) =>
      lampChanges.push(`${principal}:${changed.kind}:${changed.id}`)
    );
    await restarted.start();
    assertEquals(restarted.operation("local", target), "blocked");
    assertEquals(durable.hasUnsettledForSession("tstv1-perm"), true);

    // A brand-new post-restart auto-off supersedes the abandoned auto-on.
    await restarted.accept("local", {
      t: "request",
      ref: {
        id: crypto.randomUUID(),
        clientID: crypto.randomUUID(),
        key: crypto.randomUUID(),
        window: restarted.window().id,
      },
      method: "permission.auto",
      params: { sessionID: "tstv1-perm", enabled: false },
    }, recipient);
    await restarted.idle();
    stopListen();

    assertEquals(applied, [false]);
    assertEquals(restarted.operation("local", target), undefined);
    assertEquals(durable.hasUnsettledForSession("tstv1-perm"), false);
    assert(lampChanges.includes("local:session:tstv1-perm"));
  } finally {
    await original.stop();
    await restarted?.stop();
    await db.close();
  }
});

test("expired replay that hits a storage fault keeps prepared unset and settles as expired on storageRecovered without executing", async () => {
  const f = await setup();
  const original = f.make(5_000, 20_000);
  let restarted: RequestCoordinator | undefined;
  try {
    await original.start();
    f.blocked.add("stale");
    const stale = await f.send(original, "same", "stale");
    await original.idle();
    await original.stop();
    f.blocked.clear();

    // Restart while window is still live (expires at 15_000).
    f.now = 12_000;
    restarted = f.make(5_000, 20_000);
    await restarted.start();

    // Advance past window expiry and inject a storage fault on transition().
    f.now = 16_000;
    f.events.length = 0;
    f.failTransitions = true;

    // Replay twice while storage is faulted; neither replay may assign prepared or execute.
    await f.send(restarted, "same", "stale", stale);
    await f.send(restarted, "same", "stale", stale);
    await restarted.idle();

    assertEquals(f.commits, []);
    assertEquals(
      f.durable.get({
        principal: "local",
        client_id: stale.clientID,
        intent_key: stale.key,
      })?.state,
      "waiting",
    );

    // Storage recovers: coordinator settles as request.expired and NEVER runs the handler.
    f.failTransitions = false;
    restarted.storageRecovered();
    await restarted.idle();

    assertEquals(f.commits, []);
    assertEquals(f.rowValue("same"), undefined);
    const settled = f.durable.get({
      principal: "local",
      client_id: stale.clientID,
      intent_key: stale.key,
    })!;
    assertEquals(settled.state, "failed");
    assertEquals(settled.dispatched_at, null);
    assertEquals(settled.error_code, "request.expired");
    assertEquals(settled.error_retry, "none");
    assertEquals(JSON.parse(settled.error_facts!).outcome, "rejected");

    const result = f.events.find((e) =>
      e.t === "request.result" && e.ref.key === stale.key
    );
    assert(result?.t === "request.result" && !result.outcome.ok);
    assertEquals(result.outcome.error.code, "request.expired");
    assertEquals(result.outcome.error.facts?.outcome, "rejected");
  } finally {
    f.failTransitions = false;
    await original.stop();
    await restarted?.stop();
    await f.db.close();
  }
});

test("storage-failed supersession of a live-window pre-restart input-wait retries and commits on storageRecovered", async () => {
  const f = await setup();
  const dayMs = 86_400_000;
  const original = f.make(dayMs, dayMs);
  let restarted: RequestCoordinator | undefined;
  try {
    await original.start();
    f.blocked.add("abandoned");
    const abandoned = await f.send(original, "plugin-policy", "abandoned");
    await original.idle();
    await original.stop();
    f.blocked.clear();

    // Restart with ~24h left on abandoned's admission window.
    f.now = 15_000;
    restarted = f.make(dayMs, dayMs);
    await restarted.start();

    // Inject a storage fault on transition() so fresh admits, but superseding abandoned fails.
    f.failTransitions = true;
    const fresh = await f.send(restarted, "plugin-policy", "fresh");
    await restarted.idle();

    assertEquals(f.commits, []);
    assertEquals(
      f.durable.get({
        principal: "local",
        client_id: abandoned.clientID,
        intent_key: abandoned.key,
      })?.state,
      "waiting",
    );
    assertEquals(
      f.durable.get({
        principal: "local",
        client_id: fresh.clientID,
        intent_key: fresh.key,
      })?.state,
      "queued",
    );

    // Storage recovers: supersession retries automatically and fresh commits.
    f.failTransitions = false;
    restarted.storageRecovered();
    await restarted.idle();

    assertEquals(f.commits, ["fresh"]);
    assertEquals(f.rowValue("plugin-policy"), "fresh");
    assertEquals(f.durable.hasUnsettledForSession("tstv1-abandoned"), false);

    const oldRow = f.durable.get({
      principal: "local",
      client_id: abandoned.clientID,
      intent_key: abandoned.key,
    })!;
    assertEquals(oldRow.state, "failed");
    assertEquals(oldRow.dispatched_at, null);
    assertEquals(oldRow.error_code, "request.superseded");
    assertEquals(oldRow.error_retry, "none");
    assertEquals(JSON.parse(oldRow.error_facts!).outcome, "rejected");

    const freshRow = f.durable.get({
      principal: "local",
      client_id: fresh.clientID,
      intent_key: fresh.key,
    })!;
    assertEquals(freshRow.state, "succeeded");
  } finally {
    f.failTransitions = false;
    await original.stop();
    await restarted?.stop();
    await f.db.close();
  }
});
