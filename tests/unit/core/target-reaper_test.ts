// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  computeTargetsMigrations,
  ComputeTargetsStore,
  OtkDb,
} from "@otk/store";
import type {
  TargetExecEvent,
  TargetManagedInstance,
  TargetProvider,
  TargetPullEvent,
} from "@otk/target-contract";
import { RpcRegistry } from "../../../core/mod.ts";
import {
  type ActiveTargetJob,
  answerTargetBrokerRequest,
  hasActiveBrokerJob,
  type TargetBrokerCaller,
} from "../../../core/features/target-broker.ts";
import {
  shouldDeferForkExpiry,
  TargetReaper,
} from "../../../core/features/target-reaper.ts";
import {
  computeRenewedForkExpiry,
  TargetsFeature,
} from "../../../core/features/targets.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

interface LiveEntry {
  readonly instanceID: string;
  readonly installID: string;
  readonly externalRef: string;
  readonly destroyMeta: Record<string, unknown>;
  readonly workspace: string;
}

function createReaperTestProvider() {
  const live = new Map<string, LiveEntry>();
  const destroyCalls: string[] = [];
  let seq = 0;
  let onForkStart: ((instanceID: string) => Promise<void> | void) | undefined;
  let onDestroyStart:
    | ((externalRef: string) => Promise<void> | void)
    | undefined;
  let execGate: PromiseWithResolvers<void> | undefined;
  let execStarted: PromiseWithResolvers<void> | undefined;

  const provider: TargetProvider = {
    kind: "fake-pool",
    descriptor: {
      kind: "fake-pool",
      label: "Fake Pool",
      modes: ["pool"],
      fields: [{ key: "workspace", type: "string", required: true }],
      supportedCapabilities: { lifecycle: { start: true, stop: true } },
    },
    validateConfig: (c) => Promise.resolve({ ...c }),
    publicConfig: (c) => ({ ...c }),
    workspaceOf: (c) => String(c.workspace ?? "/work"),
    status: (t) =>
      Promise.resolve({
        id: t.id,
        state: "running",
        workspace: String(t.config.workspace ?? "/work"),
      }),
    async *exec(): AsyncGenerator<TargetExecEvent> {
      execStarted?.resolve();
      if (execGate) await execGate.promise;
      yield { t: "stdout", d: "done\n" };
      yield { t: "exit", code: 0 };
    },
    sync: () => Promise.resolve({ destination: "/work", bytes: 0 }),
    async *pull(): AsyncGenerator<TargetPullEvent> {
      yield {
        t: "end",
        sha256:
          "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        size: 0,
      };
    },
    pool: {
      async fork(_pool, input) {
        await onForkStart?.(input.instanceID);
        const externalRef = `ext-${++seq}`;
        const destroyMeta = {
          provider: "fake-pool",
          externalRef,
          instanceID: input.instanceID,
        };
        const workspace = `/home/tester/forks/${input.instanceID}`;
        live.set(externalRef, {
          instanceID: input.instanceID,
          installID: input.installID,
          externalRef,
          destroyMeta,
          workspace,
        });
        return {
          externalRef,
          config: { workspace, externalRef },
          destroyMeta,
        };
      },
      async destroy(_destroyMeta, externalRef) {
        await onDestroyStart?.(externalRef);
        destroyCalls.push(externalRef);
        live.delete(externalRef);
      },
      listManaged(_pool, installID): Promise<readonly TargetManagedInstance[]> {
        const items: TargetManagedInstance[] = [];
        for (const entry of live.values()) {
          if (entry.installID === installID) {
            items.push({
              instanceID: entry.instanceID,
              externalRef: entry.externalRef,
              destroyMeta: entry.destroyMeta,
            });
          }
        }
        return Promise.resolve(items);
      },
    },
  };

  return {
    provider,
    live,
    destroyCalls,
    setOnForkStart(fn: typeof onForkStart) {
      onForkStart = fn;
    },
    setOnDestroyStart(fn: typeof onDestroyStart) {
      onDestroyStart = fn;
    },
    setExecGates(
      started: PromiseWithResolvers<void> | undefined,
      gate: PromiseWithResolvers<void> | undefined,
    ) {
      execStarted = started;
      execGate = gate;
    },
  };
}

test("shouldDeferForkExpiry and computeRenewedForkExpiry pure helpers handle all states and bounds", () => {
  const activeSet = new Set(["f-11111111", "f-22222222"]);
  const hasActive = (id: string) => activeSet.has(id);

  // Ready + expired + active -> defer.
  assertEquals(
    shouldDeferForkExpiry(
      { id: "f-11111111", state: "ready", ttlExpiresAt: 1_000 },
      1_000,
      hasActive,
    ),
    true,
  );
  assertEquals(
    shouldDeferForkExpiry(
      { id: "f-11111111", state: "ready", ttlExpiresAt: 900 },
      1_000,
      hasActive,
    ),
    true,
  );
  // Ready + unexpired + active -> false (not expired).
  assertEquals(
    shouldDeferForkExpiry(
      { id: "f-11111111", state: "ready", ttlExpiresAt: 1_001 },
      1_000,
      hasActive,
    ),
    false,
  );
  // Ready + expired + idle -> false (should be reaped).
  assertEquals(
    shouldDeferForkExpiry(
      { id: "f-99999999", state: "ready", ttlExpiresAt: 900 },
      1_000,
      hasActive,
    ),
    false,
  );
  // Creating + active -> defer regardless of TTL (protects slow forks past grace period too).
  assertEquals(
    shouldDeferForkExpiry(
      { id: "f-22222222", state: "creating", ttlExpiresAt: 5_000 },
      1_000,
      hasActive,
    ),
    true,
  );
  assertEquals(
    shouldDeferForkExpiry(
      { id: "f-22222222", state: "creating", ttlExpiresAt: 500 },
      1_000,
      hasActive,
    ),
    true,
  );
  // Creating + idle -> false (stuck creating row can be reaped).
  assertEquals(
    shouldDeferForkExpiry(
      { id: "f-99999999", state: "creating", ttlExpiresAt: 500 },
      1_000,
      hasActive,
    ),
    false,
  );
  // Failed / destroying -> never deferred.
  assertEquals(
    shouldDeferForkExpiry(
      { id: "f-11111111", state: "failed", ttlExpiresAt: 500 },
      1_000,
      hasActive,
    ),
    false,
  );
  assertEquals(
    shouldDeferForkExpiry(
      { id: "f-11111111", state: "destroying", ttlExpiresAt: 500 },
      1_000,
      hasActive,
    ),
    false,
  );

  // computeRenewedForkExpiry slides forward without ever shortening.
  assertEquals(computeRenewedForkExpiry(5_000, 4_000, 7_200_000), 7_205_000);
  assertEquals(
    computeRenewedForkExpiry(5_000, 10_000_000, 7_200_000),
    10_000_000,
  );
  assertEquals(computeRenewedForkExpiry(5_000, 4_000, 0), 4_000);
  assertEquals(computeRenewedForkExpiry(5_000, 4_000, -100), 4_000);
  assertEquals(computeRenewedForkExpiry(Number.NaN, 4_000, 7_200_000), 4_000);
  assertEquals(computeRenewedForkExpiry(5_000.4, 4_000, 100.3), 5_101);
});

test("TargetReaper defers and renews expired forks with active work, protects in-flight fork creation, and reaps once idle", async () => {
  let now = 10_000_000;
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5_000,
  });
  const store = new ComputeTargetsStore(db, () => now);
  const fake = createReaperTestProvider();
  const feature = new TargetsFeature(store, [fake.provider]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);

  const activeTargets = new Set<string>();
  const reaper = new TargetReaper(feature, {
    clock: () => now,
    intervalMs: 0,
    stuckCreatingGraceMs: 10 * 60_000,
    hasActiveWork: (id) => activeTargets.has(id),
    onError: () => {},
  });

  try {
    await rpc.dispatch("targets.upsert", {
      id: "dev-pool",
      label: "Dev Pool",
      provider: "fake-pool",
      mode: "pool",
      config: {
        workspace: "/home/tester/base",
        maxInstances: 4,
        defaultTtlHours: 2,
        maxTtlHours: 8,
      },
      capabilities: { lifecycle: { start: true, stop: true } },
    });
    const scope = { kind: "program", id: "prog-reaper" } as const;
    await rpc.dispatch("targets.grant", { scope, targetID: "dev-pool" });

    // 1. Expired fork with active job is NOT destroyed; its TTL is extended forward.
    const fork1 = await feature.forkFromPool(scope, "dev-pool", {
      ttlHours: 2,
    });
    const initialExpiry = fork1.fork.ttlExpiresAt;
    assertEquals(initialExpiry, now + 2 * 3_600_000);

    activeTargets.add(fork1.fork.id);
    now += 2 * 3_600_000 + 60_000; // Past initial 2h TTL while job is still active.
    const activeReport = await reaper.reconcile();
    assertEquals(activeReport.expiredDestroyed, 0);
    assertEquals(activeReport.expiredDeferred, 1);
    assertEquals(activeReport.errors, 0);
    assertEquals(fake.live.size, 1);
    const renewedFork = store.getFork(fork1.fork.id);
    assertEquals(renewedFork?.state, "ready");
    assertEquals(renewedFork?.ttlExpiresAt, now + 2 * 3_600_000);

    // 2. Job finishes; fork remains alive through the renewed idle grace window.
    activeTargets.delete(fork1.fork.id);
    now += 3_600_000; // 1h idle (< 2h default TTL).
    const idleEarly = await reaper.reconcile();
    assertEquals(idleEarly.expiredDestroyed, 0);
    assertEquals(idleEarly.expiredDeferred, 0);
    assertEquals(store.getFork(fork1.fork.id)?.state, "ready");

    // 3. Once time advances past the renewed idle TTL with no active work, reaper destroys it.
    now += 3_600_000 + 1_000;
    const idleExpired = await reaper.reconcile();
    assertEquals(idleExpired.expiredDestroyed, 1);
    assertEquals(idleExpired.expiredDeferred, 0);
    assertEquals(store.getFork(fork1.fork.id), undefined);
    assertEquals(fake.live.size, 0);

    // 4. In-flight `creating` fork past stuckCreatingGraceMs AND past ttlExpiresAt is NOT destroyed.
    const forkStarted = Promise.withResolvers<string>();
    const forkRelease = Promise.withResolvers<void>();
    fake.setOnForkStart(async (instanceID) => {
      forkStarted.resolve(instanceID);
      await forkRelease.promise;
    });
    const pendingFork = feature.forkFromPool(scope, "dev-pool", {
      ttlHours: 1,
    });
    const creatingID = await forkStarted.promise;
    assertEquals(feature.isCreatingFork(creatingID), true);

    now += 90 * 60_000; // Past both 10m stuckCreatingGraceMs and 1h TTL!
    const creatingReport = await reaper.reconcile();
    assertEquals(creatingReport.stuckDestroyed, 0);
    assertEquals(creatingReport.expiredDestroyed, 0);
    assertEquals(creatingReport.expiredDeferred, 1);
    assertEquals(store.getFork(creatingID)?.state, "creating");
    assertEquals(store.getFork(creatingID)?.ttlExpiresAt, now + 2 * 3_600_000);

    forkRelease.resolve();
    const completed = await pendingFork;
    fake.setOnForkStart(undefined);
    assertEquals(completed.fork.state, "ready");
    assertEquals(feature.isCreatingFork(creatingID), false);
    assertEquals(fake.live.size, 1);

    // 5. Stale-row race: forkB is renewed while forkA's destroy is awaiting -> forkB must NOT be killed.
    const forkA = await feature.forkFromPool(scope, "dev-pool", {
      ttlHours: 1,
    });
    const forkB = completed.fork;
    now = Math.max(forkA.fork.ttlExpiresAt, forkB.ttlExpiresAt) + 1_000;
    fake.setOnDestroyStart(() => {
      // Simulate activity renewing forkB while forkA is mid-destroy.
      feature.touchForkActivity(forkB.id, now);
    });
    const raceReport = await reaper.reconcile();
    fake.setOnDestroyStart(undefined);
    assertEquals(raceReport.expiredDestroyed, 1);
    assertEquals(store.getFork(forkA.fork.id), undefined);
    assertEquals(store.getFork(forkB.id)?.state, "ready");
    assertEquals(store.getFork(forkB.id)?.ttlExpiresAt, now + 2 * 3_600_000);

    // Clean up forkB via idle expiry.
    now += 2 * 3_600_000 + 1_000;
    const cleanupReport = await reaper.reconcile();
    assertEquals(cleanupReport.expiredDestroyed, 1);
    assertEquals(fake.live.size, 0);

    // 6. touchForkActivity is fail-safe and never throws even if the store fails.
    const brokenGetFork = store.getFork.bind(store);
    store.getFork = () => {
      throw new Error("simulated sqlite busy");
    };
    try {
      assertEquals(feature.touchForkActivity("f-11111111"), false);
    } finally {
      store.getFork = brokenGetFork;
    }
  } finally {
    await reaper.stop();
    feature.close();
    await db.close();
  }
});

test("TargetReaper wired to TargetBroker activeJobs protects a long-running exec stream past initial TTL", async () => {
  let now = 20_000_000;
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5_000,
  });
  const store = new ComputeTargetsStore(db, () => now);
  const fake = createReaperTestProvider();
  const feature = new TargetsFeature(store, [fake.provider]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);

  const activeJobs = new Map<string, ActiveTargetJob>();
  const reaper = new TargetReaper(feature, {
    clock: () => now,
    intervalMs: 0,
    hasActiveWork: (id) => hasActiveBrokerJob(activeJobs, id),
    onError: () => {},
  });

  try {
    await rpc.dispatch("targets.upsert", {
      id: "dev-pool",
      label: "Dev Pool",
      provider: "fake-pool",
      mode: "pool",
      config: {
        workspace: "/home/tester/base",
        maxInstances: 2,
        defaultTtlHours: 2,
        maxTtlHours: 8,
      },
      capabilities: { lifecycle: { start: true, stop: true } },
    });
    const scope = { kind: "program", id: "prog-live-exec" } as const;
    await rpc.dispatch("targets.grant", { scope, targetID: "dev-pool" });
    const caller: TargetBrokerCaller = { leaseID: "lease-1", scope };

    const forked = await feature.forkFromPool(scope, "dev-pool");
    const forkID = forked.fork.id;

    // Start a long-running exec stream on the fork.
    const execStarted = Promise.withResolvers<void>();
    const execGate = Promise.withResolvers<void>();
    fake.setExecGates(execStarted, execGate);

    const execResp = await answerTargetBrokerRequest(
      new Request(`http://localhost/targets/${forkID}/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ argv: ["long-test"] }),
      }),
      caller,
      feature,
      activeJobs,
    );
    assertEquals(execResp.status, 200);
    const reader = execResp.body!.getReader();
    // Read initial job event and trigger provider exec start.
    const firstChunk = await reader.read();
    assertEquals(firstChunk.done, false);
    const secondRead = reader.read();
    await execStarted.promise;

    // Advance past the initial 2h TTL while exec is still running.
    now += 2 * 3_600_000 + 30_000;
    const midExecReport = await reaper.reconcile();
    assertEquals(midExecReport.expiredDestroyed, 0);
    assertEquals(midExecReport.expiredDeferred, 1);
    assertEquals(store.getFork(forkID)?.state, "ready");
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, now + 2 * 3_600_000);

    // Advance another 30m, then let exec complete -> onFinally slides TTL to completion + 2h!
    now += 30 * 60_000;
    execGate.resolve();
    await secondRead;
    while (!(await reader.read()).done) {
      // Drain remaining exit event so onFinally runs.
    }
    assertEquals(hasActiveBrokerJob(activeJobs, forkID), false);
    assertEquals(store.getFork(forkID)?.ttlExpiresAt, now + 2 * 3_600_000);

    // Idle past the renewed window -> reaper cleans up.
    now += 2 * 3_600_000 + 1_000;
    const afterIdleReport = await reaper.reconcile();
    assertEquals(afterIdleReport.expiredDestroyed, 1);
    assertEquals(store.getFork(forkID), undefined);
    assertEquals(fake.live.size, 0);
  } finally {
    await reaper.stop();
    feature.close();
    await db.close();
  }
});
