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
