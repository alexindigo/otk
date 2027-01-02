// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { savedProjectReactivation } from "../../../core/features/inbox.ts";
import {
  EVIDENCE_BATCH_SIZE,
  EVIDENCE_BATCH_WINDOW_MS,
  ProjectEvidenceReconciler,
  projectWatchEvent,
  rosterDirectoriesChanged,
  sameEvidenceRequest,
  settledEvidence,
  shouldFlushEvidenceBatch,
} from "../../../core/index/project-evidence.ts";

Deno.test("pending Git evidence defers only saved reactivation", () => {
  assertEquals(savedProjectReactivation("pending", false), "defer");
});
Deno.test("settled grouped clone keeps the saved inactive setting", () => {
  assertEquals(savedProjectReactivation("known", true), "keep");
});
Deno.test("settled standalone project can reactivate its saved setting", () => {
  assertEquals(savedProjectReactivation("known", false), "reactivate");
});
Deno.test("unavailable Git evidence never authorizes a saved write", () => {
  assertEquals(savedProjectReactivation("unavailable", false), "keep");
});
Deno.test("confirmed no Git or no remote is known, not a failed observation", () => {
  const directory = "/repo";
  const git = {
    checkout: directory,
    root: directory,
    present: true,
    evidence: "git",
  } as const;
  assertEquals(settledEvidence(undefined), "unavailable");
  assertEquals(settledEvidence({ directory, repository: git }), "unavailable");
  assertEquals(settledEvidence({ directory, repository: null }), "known");
  assertEquals(
    settledEvidence({ directory, repository: { ...git, remote: null } }),
    "known",
  );
});
Deno.test("project evidence watch includes exact checkout, restored root and common config", () => {
  const directory = "/src/repo.work";
  const common = "/src/repo/.git";
  assertEquals(
    projectWatchEvent(directory, directory, directory + "/.git"),
    true,
  );
  assertEquals(
    projectWatchEvent(directory, directory, directory + "/README.md"),
    false,
  );
  assertEquals(projectWatchEvent(directory, "/src", directory), true);
  assertEquals(projectWatchEvent(directory, "/src", "/src/other"), false);
  assertEquals(projectWatchEvent(directory, common, common + "/config"), true);
  assertEquals(projectWatchEvent(directory, common, common + "/index"), false);
});

Deno.test("recovery hints invalidate evidence without adding a roster row", async () => {
  const directory = await Deno.makeTempDir();
  let canonical: string | undefined;
  let settled = Promise.withResolvers<void>();
  const reads: (string | undefined)[] = [];
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => ({ directory, canonical }),
      reconcileEvidence: () => ({ repos: new Set(), directories: new Set() }),
    },
    (input) => {
      reads.push(input.canonical);
      return Promise.resolve({
        directory,
        directoryPresent: true,
        repository: null,
      });
    },
    (error) => settled.reject(error),
    () => settled.resolve(),
  );
  try {
    owner.roster([directory]);
    await settled.promise;
    const before = reads.length;
    settled = Promise.withResolvers<void>();
    canonical = directory + "-main";
    owner.roster([directory], false);
    await settled.promise;
    assertEquals(reads.slice(before), [canonical]);
  } finally {
    await owner.close();
    await Deno.remove(directory);
  }
});

Deno.test("rosterDirectoriesChanged detects membership changes independent of rank order", () => {
  assertEquals(
    rosterDirectoriesChanged(new Set(["/a", "/b"]), new Set(["/b", "/a"])),
    false,
  );
  assertEquals(
    rosterDirectoriesChanged(new Set(["/a", "/b"]), new Set(["/a", "/c"])),
    true,
  );
  assertEquals(
    rosterDirectoriesChanged(new Set(["/a"]), new Set(["/a", "/b"])),
    true,
  );
});

Deno.test("degraded Git watches do not re-queue unchanged directories on roster order ticks", async () => {
  const root = await Deno.makeTempDir();
  const missing = `${root}/missing/leaf`;
  const second = `${root}/missing/second`;
  const diagnostics: string[] = [];
  const reads: string[] = [];
  let settled = Promise.withResolvers<void>();
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => ({ directory }),
      reconcileEvidence: () => ({ repos: new Set(), directories: new Set() }),
    },
    (input) => {
      reads.push(input.directory);
      return Promise.resolve({
        directory: input.directory,
        directoryPresent: true,
        repository: null,
      });
    },
    (error) => {
      diagnostics.push(error instanceof Error ? error.message : String(error));
    },
    () => settled.resolve(),
  );
  try {
    owner.roster([missing], true);
    await settled.promise;
    assertEquals(reads, [missing]);
    assertEquals(
      diagnostics.some((m) => m.includes("Project Git watch unavailable")),
      true,
    );

    // Same directory set (rank/order tick) must NOT re-queue the degraded entry.
    settled = Promise.withResolvers<void>();
    owner.roster([missing], true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assertEquals(
      reads,
      [missing],
      "unchanged degraded directory must not be re-queued on roster tick",
    );

    // Actual directory set change re-reads the degraded entry plus the new one.
    owner.roster([missing, second], true);
    await settled.promise;
    assertEquals(reads, [missing, missing, second]);
  } finally {
    await owner.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("recheck evaluates only changed admitted directories and pass-1 watch arming reconciles facts before settlement", async () => {
  const root = await Deno.makeTempDir();
  const dirA = `${root}/a`;
  const dirB = `${root}/b`;
  await Deno.mkdir(dirA);
  await Deno.mkdir(dirB);
  let canonicalA: string | undefined;
  const requested: string[] = [];
  const reconciled: { directory: string; state: string }[] = [];
  const pass2Gate = Promise.withResolvers<void>();
  const pass1Done = Promise.withResolvers<void>();
  let readsA = 0;
  let settled = Promise.withResolvers<void>();
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => {
        requested.push(directory);
        return {
          directory,
          ...(directory === dirA && canonicalA
            ? { canonical: canonicalA }
            : {}),
        };
      },
      reconcileEvidence: (facts) => {
        reconciled.push({
          directory: facts.directory,
          state: owner.state(facts.directory),
        });
        if (facts.directory === dirA && readsA === 1) {
          pass1Done.resolve();
        }
        return { repos: new Set(), directories: new Set() };
      },
    },
    async (input) => {
      if (input.directory === dirA) {
        readsA++;
        if (readsA === 2) await pass2Gate.promise;
      }
      return {
        directory: input.directory,
        directoryPresent: true,
        repository: null,
      };
    },
    (error) => settled.reject(error),
    () => settled.resolve(),
  );
  try {
    owner.roster([dirA, dirB]);
    await pass1Done.promise;
    // Pass-1 reconciled facts immediately while keeping state "pending" until pass 2 settles.
    assertEquals(
      reconciled.some((r) => r.directory === dirA && r.state === "pending"),
      true,
    );
    assertEquals(owner.state(dirA), "pending");

    pass2Gate.resolve();
    await settled.promise;
    assertEquals(owner.state(dirA), "known");
    assertEquals(owner.state(dirB), "known");

    // recheck with unchanged request only inspects dirA (not dirB) and queues nothing.
    requested.length = 0;
    const readsBefore = readsA;
    owner.recheck(new Set([dirA, `${root}/unadmitted`]));
    assertEquals(requested, [dirA]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assertEquals(readsA, readsBefore);

    // recheck with changed request inspects only dirA and re-reads only dirA.
    requested.length = 0;
    settled = Promise.withResolvers<void>();
    canonicalA = `${root}/main`;
    owner.recheck(new Set([dirA]));
    assertEquals(requested, [dirA]);
    await settled.promise;
    assertEquals(readsA, readsBefore + 1);
  } finally {
    pass2Gate.resolve();
    await owner.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("sameEvidenceRequest and shouldFlushEvidenceBatch enforce exact equality and batch boundaries", () => {
  assertEquals(
    sameEvidenceRequest(
      { directory: "/a", canonical: "/m", candidates: ["/c1", "/c2"] },
      { directory: "/a", canonical: "/m", candidates: ["/c1", "/c2"] },
    ),
    true,
  );
  assertEquals(
    sameEvidenceRequest({ directory: "/a" }, {
      directory: "/a",
      candidates: [],
    }),
    true,
  );
  assertEquals(
    sameEvidenceRequest(
      { directory: "/a", canonical: "/m" },
      { directory: "/a", canonical: "/n" },
    ),
    false,
  );
  assertEquals(
    sameEvidenceRequest(
      { directory: "/a", candidates: ["/c1"] },
      { directory: "/a", candidates: ["/c2"] },
    ),
    false,
  );
  assertEquals(
    sameEvidenceRequest(
      { directory: "/a", candidates: ["/c1"] },
      { directory: "/a", candidates: ["/c1", "/c2"] },
    ),
    false,
  );

  assertEquals(shouldFlushEvidenceBatch(0, 100, true), false);
  assertEquals(shouldFlushEvidenceBatch(1, 0, false), false);
  assertEquals(shouldFlushEvidenceBatch(1, 0, true), true);
  assertEquals(shouldFlushEvidenceBatch(EVIDENCE_BATCH_SIZE, 0, false), true);
  assertEquals(
    shouldFlushEvidenceBatch(1, EVIDENCE_BATCH_WINDOW_MS, false),
    true,
  );
  assertEquals(
    shouldFlushEvidenceBatch(
      EVIDENCE_BATCH_SIZE - 1,
      EVIDENCE_BATCH_WINDOW_MS - 1,
      false,
    ),
    false,
  );
});

Deno.test("batched #drain combines directories into bounded reconcileEvidenceBatch calls and flushes pass-1 before pass-2 gate", async () => {
  const root = await Deno.makeTempDir();
  const dirs = Array.from({ length: 130 }, (_, i) => `${root}/d${i}`);
  // Create only d0 on disk so d0 triggers watch arming (pass-1 -> pass-2),
  // while missing directories stay degraded and complete in a single pass.
  await Deno.mkdir(dirs[0]);
  const batches: number[] = [];
  const pass1Seen = Promise.withResolvers<void>();
  const pass2Gate = Promise.withResolvers<void>();
  let d0Reads = 0;
  const settled = Promise.withResolvers<void>();
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => ({ directory }),
      reconcileEvidence: () => ({ repos: new Set(), directories: new Set() }),
      reconcileEvidenceBatch: (batch) => {
        batches.push(batch.length);
        if (batch.some((item) => item.directory === dirs[0]) && d0Reads === 1) {
          assertEquals(owner.state(dirs[0]), "pending");
          pass1Seen.resolve();
        }
        return { repos: new Set(), directories: new Set() };
      },
    },
    async (input) => {
      if (input.directory === dirs[0]) {
        d0Reads++;
        if (d0Reads === 2) await pass2Gate.promise;
      }
      return {
        directory: input.directory,
        directoryPresent: input.directory === dirs[0],
        repository: null,
      };
    },
    () => {},
    () => settled.resolve(),
  );
  try {
    owner.roster(dirs);
    await pass1Seen.promise;
    assertEquals(owner.state(dirs[0]), "pending");
    pass2Gate.resolve();
    await settled.promise;
    // 130 directories + 1 pass-2 read -> bounded batch commits, far below 130.
    assert(
      batches.length <= Math.ceil(dirs.length / EVIDENCE_BATCH_SIZE) + 4,
      `expected bounded batch count, got ${batches.length} (${batches})`,
    );
    assert(
      batches.some((n) => n > 1),
      `expected multi-item batches: ${batches}`,
    );
    for (const dir of dirs) assertEquals(owner.state(dir), "known");
  } finally {
    pass2Gate.resolve();
    await owner.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("flushBatch retries only fresh items when mid-batch invalidation returns undefined without double-applying", async () => {
  const root = await Deno.makeTempDir();
  const dirA = `${root}/missing/a`;
  const dirB = `${root}/missing/b`;
  let canonicalA: string | undefined;
  const committed: string[][] = [];
  let attempt = 0;
  const settled = Promise.withResolvers<void>();
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => ({
        directory,
        ...(directory === dirA && canonicalA ? { canonical: canonicalA } : {}),
      }),
      reconcileEvidence: () => ({ repos: new Set(), directories: new Set() }),
      reconcileEvidenceBatch: (batch, current) => {
        attempt++;
        if (attempt === 1) {
          // Simulate mid-slice invalidation of dirA only.
          canonicalA = `${root}/main`;
          owner.recheck(new Set([dirA]));
          assertEquals(current?.(), false);
          return undefined;
        }
        committed.push(batch.map((f) => f.directory));
        return { repos: new Set(), directories: new Set() };
      },
    },
    (input) =>
      Promise.resolve({
        directory: input.directory,
        directoryPresent: false,
        repository: null,
      }),
    () => {},
    () => settled.resolve(),
  );
  try {
    owner.roster([dirA, dirB]);
    await settled.promise;
    // Retry 1 commits only the still-fresh dirB; then the re-queued dirA commits once.
    assertEquals(committed, [[dirB], [dirA]]);
    assertEquals(owner.state(dirA), "known");
    assertEquals(owner.state(dirB), "known");
  } finally {
    await owner.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("external recheck during tail flushBatch keeps entry pending and prevents premature settled()", async () => {
  const root = await Deno.makeTempDir();
  const dirA = `${root}/missing/a`;
  let canonicalA: string | undefined;
  let reads = 0;
  let settledCalls = 0;
  const settled = Promise.withResolvers<void>();
  const flushStarted = Promise.withResolvers<void>();
  const releaseFlush = Promise.withResolvers<void>();
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => ({
        directory,
        ...(canonicalA ? { canonical: canonicalA } : {}),
      }),
      reconcileEvidence: () => ({ repos: new Set(), directories: new Set() }),
      reconcileEvidenceBatch: async () => {
        if (reads === 1) {
          flushStarted.resolve();
          await releaseFlush.promise;
        }
        return { repos: new Set(), directories: new Set() };
      },
    },
    (input) => {
      reads++;
      return Promise.resolve({
        directory: input.directory,
        directoryPresent: false,
        repository: null,
      });
    },
    () => {},
    () => {
      settledCalls++;
      settled.resolve();
    },
  );
  try {
    owner.roster([dirA]);
    await flushStarted.promise;
    // Queue a fresh read externally while tail flushBatch() is awaiting.
    canonicalA = `${root}/changed`;
    owner.recheck(new Set([dirA]));
    assertEquals(owner.state(dirA), "pending");
    releaseFlush.resolve();
    await settled.promise;
    assertEquals(reads, 2);
    assertEquals(settledCalls, 1);
    assertEquals(owner.state(dirA), "known");
  } finally {
    releaseFlush.resolve();
    await owner.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("flushBatch failure on size-triggered and tail flushes reports diagnostics and settles every fresh batch entry as unavailable", async () => {
  const root = await Deno.makeTempDir();
  // Create EVIDENCE_BATCH_SIZE * 2 + 3 missing directories (degraded single-pass):
  // batch 1 fails on mid-drain flush, middle batch(es) succeed, and the final
  // tail flush fails. Track per-directory outcome dynamically so timing-based
  // window flushes remain deterministic.
  const total = EVIDENCE_BATCH_SIZE * 2 + 3;
  const dirs = Array.from({ length: total }, (_, i) => `${root}/missing/d${i}`);
  const diagnostics: string[] = [];
  const failedDirs = new Set<string>();
  const succeededDirs = new Set<string>();
  let flushedCount = 0;
  let batchCalls = 0;
  let expectedFailures = 0;
  let settledCalls = 0;
  const settled = Promise.withResolvers<void>();
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => ({ directory }),
      reconcileEvidence: () => ({ repos: new Set(), directories: new Set() }),
      reconcileEvidenceBatch: (batch) => {
        batchCalls++;
        flushedCount += batch.length;
        const isFirst = batchCalls === 1;
        const isTail = flushedCount === total;
        if (isFirst || isTail) {
          expectedFailures++;
          for (const item of batch) failedDirs.add(item.directory);
          throw new Error(`batch save failed (#${batchCalls})`);
        }
        for (const item of batch) succeededDirs.add(item.directory);
        return { repos: new Set(), directories: new Set() };
      },
    },
    (input) =>
      Promise.resolve({
        directory: input.directory,
        directoryPresent: false,
        repository: null,
      }),
    (error) => {
      diagnostics.push(error instanceof Error ? error.message : String(error));
    },
    () => {
      settledCalls++;
      settled.resolve();
    },
  );
  try {
    owner.roster(dirs);
    await settled.promise;
    assertEquals(settledCalls, 1);
    assert(
      batchCalls >= 3,
      `expected mid-drain, succeeding, and tail batches, got ${batchCalls}`,
    );
    assert(failedDirs.size > 0 && succeededDirs.size > 0);
    const saveFailures = diagnostics.filter((m) =>
      m.startsWith("batch save failed (#")
    );
    assertEquals(saveFailures.length, expectedFailures);
    for (const dir of failedDirs) {
      assertEquals(
        owner.state(dir),
        "unavailable",
        `${dir} must settle as unavailable after failed batch commit`,
      );
    }
    for (const dir of succeededDirs) {
      assertEquals(
        owner.state(dir),
        "known",
        `${dir} must settle as known after succeeded batch commit`,
      );
    }
  } finally {
    await owner.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("flushBatch breaks and marks entries unavailable instead of spinning when reconcileEvidenceBatch returns undefined while items remain fresh", async () => {
  const root = await Deno.makeTempDir();
  const dirs = [
    `${root}/missing/a`,
    `${root}/missing/b`,
    `${root}/missing/c`,
  ];
  let calls = 0;
  const settled = Promise.withResolvers<void>();
  const owner = new ProjectEvidenceReconciler(
    {
      evidenceRequest: (directory) => ({ directory }),
      reconcileEvidence: () => ({ repos: new Set(), directories: new Set() }),
      reconcileEvidenceBatch: (_batch, current) => {
        calls++;
        assertEquals(current?.(), true);
        return undefined;
      },
    },
    (input) =>
      Promise.resolve({
        directory: input.directory,
        directoryPresent: false,
        repository: null,
      }),
    () => {},
    () => settled.resolve(),
  );
  try {
    owner.roster(dirs);
    await settled.promise;
    assertEquals(
      calls,
      1,
      `expected exactly 1 reconcileEvidenceBatch call without spinning, got ${calls}`,
    );
    for (const dir of dirs) {
      assertEquals(owner.state(dir), "unavailable");
    }
  } finally {
    await owner.close();
    await Deno.remove(root, { recursive: true });
  }
});
