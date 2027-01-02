// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { type ProjectSeed, runServingTurn } from "@otk/harness";
import type { CheckoutRecord } from "@otk/store";
import {
  longestMatchingRoot,
  ProjectIdentity,
  sameInventoryRows,
} from "../../../core/index/project-identity.ts";
import {
  EVIDENCE_BATCH_SIZE,
  ProjectEvidenceReconciler,
} from "../../../core/index/project-evidence.ts";
import { ProjectSummaries } from "../../../core/index/project-summaries.ts";

Deno.test("longestMatchingRoot and sameInventoryRows preserve exact prefix and inventory semantics", () => {
  const inventory = new Map<string, "checkout" | "worktree" | "unknown">([
    ["/projects/mono", "checkout"],
    ["/projects/mono/sub", "worktree"],
    ["/", "unknown"],
  ]);
  const proven = new Set<string>(["/projects/mono/sub/nested"]);
  assertEquals(
    longestMatchingRoot(
      "/projects/mono/sub/nested/deep",
      false,
      inventory,
      proven,
      ["/projects"],
      "/projects/mono",
    ),
    "/projects/mono/sub/nested",
  );
  assertEquals(
    longestMatchingRoot(
      "/projects/mono/sub/deep",
      true,
      inventory,
      proven,
      ["/projects/mono/sub"],
      "/projects/mono",
    ),
    undefined,
  );
  assertEquals(
    longestMatchingRoot(
      "/projects/mono/sub",
      true,
      inventory,
      proven,
      undefined,
      "/projects/mono",
    ),
    "/projects/mono/sub",
  );
  const rows = [
    { directory: "/a", kind: "checkout" as const },
    { directory: "/a.w1", kind: "worktree" as const },
  ];
  assertEquals(sameInventoryRows(rows, rows), true);
  assertEquals(
    sameInventoryRows(rows, rows.map((row) => ({ ...row }))),
    true,
  );
  assertEquals(
    sameInventoryRows(rows, [
      rows[0],
      { directory: "/a.w1", kind: "checkout" },
    ]),
    false,
  );
  assertEquals(sameInventoryRows(rows, [rows[0]]), false);
});

function monoRepoSeeds(count: number, cloneInventory: boolean): ProjectSeed[] {
  const canonical = "/projects/mono";
  const inventory: Array<{ directory: string; kind: "checkout" | "worktree" }> =
    [{ directory: canonical, kind: "checkout" }];
  for (let i = 0; i < count; i++) {
    inventory.push({ directory: `${canonical}.w${i}`, kind: "worktree" });
  }
  const copy = () =>
    cloneInventory ? inventory.map((row) => ({ ...row })) : inventory;
  return inventory.map(({ directory }) => ({
    directory,
    sessionCount: 1,
    lastActivity: 100,
    hasSessions: true,
    authority: "current" as const,
    identities: [{
      source: "native",
      repoID: "mono",
      canonicalRoot: canonical,
      recordedRoot: directory,
      inventory: copy(),
    }],
  }));
}

Deno.test("prepareLearn handles 500 worktrees under one repository in O(N) slices with exact learn() parity", async function prepareLearnScaleParity() {
  for (const cloneInventory of [false, true]) {
    const seeds = monoRepoSeeds(500, cloneInventory);
    const baseline = new ProjectIdentity();
    baseline.learn(seeds);

    const prepared = new ProjectIdentity();
    let slices = 0;
    const plan = await prepared.prepareLearn(seeds, undefined, {
      startSlice: () => {
        slices++;
        return () => {};
      },
    });
    assert(plan, "expected a prepared learn plan");
    prepared.finishPreparedLearn(plan);

    assert(
      slices < 100,
      `expected < 100 prepare slices for 500 worktrees (cloneInventory=${cloneInventory}), got ${slices}`,
    );
    assertEquals(prepared.records(), baseline.records());
    assertEquals(prepared.topologies(), baseline.topologies());
    for (const seed of seeds) {
      assertEquals(
        prepared.leaf(seed.directory, "mono"),
        baseline.leaf(seed.directory, "mono"),
      );
      assertEquals(
        prepared.topology(seed.directory),
        baseline.topology(seed.directory),
      );
      assertEquals(
        prepared.availability(seed.directory),
        baseline.availability(seed.directory),
      );
      assertEquals(
        prepared.memberships(seed.directory),
        baseline.memberships(seed.directory),
      );
    }
  }
});

Deno.test("concurrent seedNative calls serialize cleanly without restarting each other", async function seedNativeSerializes() {
  const identity = new ProjectIdentity();
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
    () => {},
    undefined,
    identity,
  );
  let prepareCalls = 0;
  const originalPrepare = identity.prepareLearn.bind(identity);
  identity.prepareLearn = ((...args: Parameters<typeof originalPrepare>) => {
    prepareCalls++;
    return originalPrepare(...args);
  }) as typeof identity.prepareLearn;

  const makeSeeds = (prefix: string, repoID: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      directory: `/${prefix}/${i}`,
      sessionCount: 1,
      hasSessions: true,
      lastActivity: 10,
      authority: "current" as const,
      identities: [{
        source: "native",
        repoID,
        canonicalRoot: `/${prefix}/0`,
        recordedRoot: `/${prefix}/${i}`,
        inventory: [{
          directory: `/${prefix}/${i}`,
          kind: "worktree" as const,
        }],
      }],
    }));

  const seedsA = makeSeeds("alpha", "repo-a", 256);
  const seedsB = makeSeeds("beta", "repo-b", 256);
  const seedsC = makeSeeds("gamma", "repo-c", 256);
  let cancelledCurrent = true;

  const p1 = summaries.seedNative(seedsA, "inst", () => true, () => {});
  const p2 = summaries.seedNative(seedsB, "inst", () => true, () => {});
  const p3 = summaries.seedNative(
    seedsC,
    "inst",
    () => cancelledCurrent,
    () => {},
  );
  cancelledCurrent = false;

  await Promise.all([p1, p2, p3]);
  assertEquals(
    prepareCalls,
    2,
    `expected exactly 2 serialized prepareLearn runs (skipping cancelled 3rd), got ${prepareCalls}`,
  );
  assertEquals(summaries.values.has("/alpha/0"), true);
  assertEquals(summaries.values.has("/beta/0"), true);
  assertEquals(summaries.values.has("/gamma/0"), false);
});

Deno.test("native seed installation gives other serving work a turn between slices", async function seedNativeYields() {
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
  );
  const seeds: ProjectSeed[] = Array.from({ length: 512 }, (_, i) => ({
    directory: `/seed/${i}`,
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 10,
    authority: "current",
  }));
  const events: string[] = [];
  let intervening: Promise<void> | undefined;
  await summaries.seedNative(
    seeds,
    "",
    () => true,
    () => events.push("hierarchy"),
    (name) => {
      if (name !== "index:seed-install-end") return;
      events.push("slice");
      intervening ??= runServingTurn(() => {
        events.push("other work");
      });
    },
  );
  events.push("complete");
  await intervening;

  assertEquals(events.slice(0, 3), ["slice", "other work", "slice"]);
  assertEquals(events.slice(-2), ["hierarchy", "complete"]);
  assertEquals(summaries.values.size, seeds.length);
});

Deno.test("500-checkout cold-start availability-only evidence reconciliation batches cleanly with 0 session re-observations and 0 redundant SQLite writes", async function evidenceScale500() {
  const worktreeCount = 500;
  const canonical = "/scale/mono";
  const worktrees = Array.from(
    { length: worktreeCount },
    (_, i) => `${canonical}.w${i}`,
  );
  const persistedRows: CheckoutRecord[] = [
    {
      source: "native",
      repoID: "mono",
      scope: canonical,
      canonicalRoot: canonical,
      leafDirectory: canonical,
      kind: "checkout",
      availability: "present",
      proven: true,
      repository: canonical,
    },
    ...worktrees.map((wt): CheckoutRecord => ({
      source: "native",
      repoID: "mono",
      scope: wt,
      canonicalRoot: canonical,
      leafDirectory: wt,
      kind: "worktree",
      availability: "removed",
      proven: true,
      repository: canonical,
    })),
  ];

  let saveCalls = 0;
  const history = {
    list: () => persistedRows.map((r) => ({ ...r })),
    save: () => {
      saveCalls++;
    },
  };

  // Cold start: all 500 worktrees are "unknown" in memory, "removed" persisted.
  const identity = new ProjectIdentity(history);
  assertEquals(identity.availability(worktrees[0]), "unknown");
  assertEquals(identity.archived(worktrees[0]), false);

  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
    () => {},
    undefined,
    identity,
  );
  // Seed 500 resident sessions across the worktrees and canonical root.
  summaries.entry({
    id: "sess-root",
    directory: canonical,
    projectID: "mono",
    title: "root",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 10,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  for (let i = 0; i < worktreeCount; i++) {
    summaries.entry({
      id: `sess-${i}`,
      directory: worktrees[i],
      projectID: "mono",
      title: `wt-${i}`,
      archived: false,
      status: "idle",
      timeCreated: 1,
      timeUpdated: 10,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
  }

  let batchCalls = 0;
  let emittedSessions = 0;
  const settled = Promise.withResolvers<void>();
  const reconciler = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory, roster) =>
        identity.evidenceRequest(directory, roster),
      reconcileEvidence: (facts) => {
        const change = identity.reconcileEvidence(facts);
        emittedSessions += summaries.evidence(change).length;
        return change;
      },
      reconcileEvidenceBatch: (batch) => {
        batchCalls++;
        const change = identity.reconcileEvidenceBatch(batch);
        emittedSessions += summaries.evidence(change).length;
        return change;
      },
    },
    (input) =>
      Promise.resolve({
        directory: input.directory,
        directoryPresent: false,
        repository: {
          checkout: input.directory,
          root: canonical,
          present: false,
          evidence: "worktree-metadata",
        },
      }),
    () => {},
    () => settled.resolve(),
  );
  try {
    reconciler.roster(worktrees);
    await settled.promise;

    assert(
      batchCalls <= Math.ceil(worktreeCount / EVIDENCE_BATCH_SIZE) + 2,
      `expected bounded batch calls <= ${
        Math.ceil(worktreeCount / EVIDENCE_BATCH_SIZE) + 2
      }, got ${batchCalls}`,
    );
    assertEquals(emittedSessions, 0);
    assertEquals(saveCalls, 0);
    for (const wt of worktrees) {
      assertEquals(identity.availability(wt), "removed");
      assertEquals(identity.archived(wt), true);
      assertEquals(summaries.values.get(wt)?.availability, "removed");
      assertEquals(summaries.values.get(wt)?.archived, true);
    }
  } finally {
    await reconciler.close();
  }
});

Deno.test("concurrent 500-directory seedNative and rapid ProjectEvidenceReconciler batches serialize cleanly with foreground priority and zero livelock retries", async function concurrentSeedAndEvidenceSerialize() {
  const worktreeCount = 500;
  const canonical = "/projects/mono";
  const worktrees = Array.from(
    { length: worktreeCount },
    (_, i) => `${canonical}.w${i}`,
  );
  const persistedRows: CheckoutRecord[] = [
    {
      source: "native",
      repoID: "mono",
      scope: canonical,
      canonicalRoot: canonical,
      leafDirectory: canonical,
      kind: "checkout",
      availability: "present",
      proven: true,
      repository: canonical,
    },
    ...worktrees.map((wt): CheckoutRecord => ({
      source: "native",
      repoID: "mono",
      scope: wt,
      canonicalRoot: canonical,
      leafDirectory: wt,
      kind: "worktree",
      availability: "removed",
      proven: true,
      repository: canonical,
    })),
  ];

  const identity = new ProjectIdentity({
    list: () => persistedRows.map((r) => ({ ...r })),
    save: () => {},
  });
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
    () => {},
    undefined,
    identity,
  );

  const inventory = [{ directory: canonical, kind: "checkout" as const }];
  const seeds: ProjectSeed[] = [canonical, ...worktrees].map((directory) => ({
    directory,
    sessionCount: 1,
    lastActivity: 100,
    hasSessions: true,
    authority: "current" as const,
    presentation: { id: "mono", name: "Mono", color: "blue" },
    identities: [{
      source: "native",
      repoID: "mono",
      canonicalRoot: canonical,
      recordedRoot: directory,
      inventory,
    }],
  }));

  let prepareLearnCalls = 0;
  let prepareEvidenceBatchCalls = 0;
  let committedBatches = 0;
  const events: string[] = [];
  let seedPromise: Promise<void> | undefined;

  const originalPrepareLearn = identity.prepareLearn.bind(identity);
  identity.prepareLearn =
    ((...args: Parameters<typeof originalPrepareLearn>) => {
      prepareLearnCalls++;
      events.push("seed-start");
      return originalPrepareLearn(...args);
    }) as typeof identity.prepareLearn;

  const originalPrepareEvidenceBatch = identity.prepareEvidenceBatch.bind(
    identity,
  );
  identity.prepareEvidenceBatch = ((
    ...args: Parameters<typeof originalPrepareEvidenceBatch>
  ) => {
    prepareEvidenceBatchCalls++;
    events.push("batch-start");
    if (!seedPromise) {
      seedPromise = summaries.seedNative(
        seeds,
        identity.legacyInstance,
        () => true,
        () => {},
      );
    }
    return originalPrepareEvidenceBatch(...args);
  }) as typeof identity.prepareEvidenceBatch;

  const settled = Promise.withResolvers<void>();
  const reconciler = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory, roster) =>
        identity.evidenceRequest(directory, roster),
      reconcileEvidence: (facts) => identity.reconcileEvidence(facts),
      reconcileEvidenceBatch: async (batch, current = () => true) => {
        while (current()) {
          const change = await identity.serializePreparation(
            "background",
            async () => {
              if (!current()) return undefined;
              const plan = await identity.prepareEvidenceBatch(batch, {
                current,
              });
              if (!plan || !identity.isPreparedLearnCurrent(plan)) {
                return undefined;
              }
              return await runServingTurn(() => {
                if (!current() || !identity.isPreparedLearnCurrent(plan)) {
                  return undefined;
                }
                const applied = identity.finishPreparedLearn(plan);
                summaries.evidence(applied);
                committedBatches++;
                return applied;
              });
            },
            current,
          );
          if (change) return change;
        }
        return undefined;
      },
    },
    (input) =>
      Promise.resolve({
        directory: input.directory,
        directoryPresent: false,
        repository: {
          checkout: input.directory,
          root: canonical,
          present: false,
          evidence: "worktree-metadata",
        },
      }),
    () => {},
    () => settled.resolve(),
  );

  try {
    reconciler.roster(worktrees);
    await settled.promise;
    assert(seedPromise, "expected seedNative to start during evidence drain");
    await seedPromise;

    assertEquals(
      prepareLearnCalls,
      1,
      `expected seedNative to complete on attempt 1 with 0 livelock retries, got ${prepareLearnCalls}`,
    );
    assert(
      committedBatches > 2,
      `expected multiple evidence batches (> 2), got ${committedBatches}`,
    );
    assertEquals(
      prepareEvidenceBatchCalls,
      committedBatches,
      `expected 0 aborted prepareEvidenceBatch retries (${prepareEvidenceBatchCalls} calls vs ${committedBatches} commits)`,
    );
    const seedIndex = events.indexOf("seed-start");
    assert(
      seedIndex >= 0 && seedIndex <= 1,
      `expected foreground seedNative to run immediately after at most 1 in-flight batch (index <= 1), got index ${seedIndex} in ${
        JSON.stringify(events)
      }`,
    );

    for (const wt of worktrees) {
      assertEquals(identity.availability(wt), "removed");
      assertEquals(identity.archived(wt), true);
      assertEquals(identity.topology(wt)?.canonicalRoot, canonical);
      const summary = summaries.values.get(wt);
      assertEquals(summary?.availability, "removed");
      assertEquals(summary?.archived, true);
      assertEquals(summary?.presentation?.name, "Mono");
      assertEquals(summary?.topology?.canonicalRoot, canonical);
    }
  } finally {
    await reconciler.close();
  }
});
