// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertObjectMatch } from "@std/assert";
import type { NativeProjectListResult } from "@otk/contract";
import { type ProjectSeed, runServingTurn } from "@otk/harness";
import { IndexStore } from "../../../../core/index/store.ts";
import { ProjectSummaries } from "../../../../core/index/project-summaries.ts";
import { createReportBridge } from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

function reportedProjects(
  readProjects?: () => Promise<NativeProjectListResult>,
) {
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    () => {},
  );
  const seeds: ProjectSeed[] = [];
  const index = new IndexStore();
  index.observe(function updateSummary(entry) {
    summaries.entry(entry);
  });
  const publication = new TranscriptPublication({
    replayops: 30,
    replaybytes: 30000,
  });
  const bridge = createReportBridge({
    publication,
    now: () => 10,
    startGeneration: () => 1,
    diagnostic: () => {},
    readProjects,
    sink: {
      index,
      connection() {},
      indexReset() {},
      indexUpsert(row) {
        index.upsertMetadata(row);
      },
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      projectAuthority: (authority) => summaries.authority(authority),
      projectSeeds(rows) {
        seeds.push(...rows);
        summaries.seed(rows);
      },
      projectMetadata: (project, origin) => summaries.metadata(project, origin),
      projectDirectoryAuthority: (directory, authority) =>
        summaries.directoryAuthority(
          directory,
          authority,
          summaries.identity.legacyInstance,
        ),
    },
  });
  const { stream } = bridge.open({});
  return { bridge, stream, summaries, seeds, index };
}

Deno.test("unknown directory population keeps identity, and a scoped refresh does not settle other directories", function testScopedPopulation() {
  const { bridge, stream, seeds } = reportedProjects();
  const identity = [{
    source: "native",
    repoID: "repo",
    canonicalRoot: "/work",
  }];
  bridge.projects({
    stream,
    directoryScope: ["/work", "/known"],
    directories: {
      items: [
        {
          directory: "/work",
          owners: ["repo"],
          identity,
          sessions: 7,
          updated: 1,
          populationUnknown: true,
        },
        { directory: "/known", sessions: 0, owners: [] },
        { directory: "/other", sessions: 1, owners: [] },
      ],
      complete: { authority: "current" },
    },
  });
  const [unknown, known, other] = seeds;
  assertEquals([
    unknown.hasSessions,
    unknown.sessionCount,
    unknown.lastActivity,
    unknown.authority,
  ], [undefined, null, null, "unknown"]);
  assertObjectMatch(unknown.identities![0], identity[0]);
  assertEquals([known.hasSessions, known.sessionCount, known.authority], [
    false,
    0,
    "current",
  ]);
  assertEquals(other.authority, "unknown");
});

Deno.test("reported directory population retains exact checkout identity and known empty worktrees", function testDirectoryPopulation() {
  const { bridge, stream, seeds, summaries, index } = reportedProjects();
  const identity = {
    source: "native",
    repoID: "repo",
    canonicalRoot: "/repo",
    inventory: [{ directory: "/tree", kind: "worktree" as const }],
  };
  bridge.projects({
    stream,
    upsert: [{ id: "repo", name: "Repo", updated: 1, topology: "inventory" }],
    directories: {
      complete: { authority: "current" },
      items: [
        {
          directory: "/repo",
          sessions: 45,
          updated: 9,
          owners: ["repo"],
          identity: [{ ...identity, recordedRoot: "/repo" }],
        },
        {
          directory: "/tree/nested",
          sessions: 1,
          updated: 42,
          owners: ["repo"],
          identity: [{ ...identity, recordedRoot: "/tree" }],
        },
        {
          directory: "/tree",
          sessions: 0,
          owners: ["repo"],
          identity: [{ ...identity, recordedRoot: "/tree" }],
        },
        { directory: "/unassigned", sessions: 1, updated: 2, owners: [] },
      ],
    },
  });
  const byScope = new Map(seeds.map((seed) => [seed.directory, seed]));
  const nested = byScope.get("/tree/nested")!, empty = byScope.get("/tree")!;
  assertEquals([
    nested.hasSessions,
    nested.sessionCount,
    nested.lastActivity,
    nested.authority,
  ], [true, 1, 42, "current"]);
  assertEquals([empty.hasSessions, empty.sessionCount, empty.lastActivity], [
    false,
    0,
    null,
  ]);
  assertEquals(byScope.get("/repo")?.sessionCount, 45);
  assertEquals(
    index.snapshotEntries().length,
    0,
    "startup cannot hydrate idle population",
  );
  const leaf = summaries.identity.leaf("/tree/nested");
  assertEquals(leaf, "/tree");
  assertObjectMatch(summaries.identity.topology(leaf)!, {
    repoID: "repo",
    canonicalRoot: "/repo",
    leafDirectory: "/tree",
    parentDirectory: "/repo",
  });
  assertEquals(summaries.identity.topology("/tree")?.leafDirectory, "/tree");
  const root = summaries.identity.topology("/repo")!;
  assertEquals([
    root.repoID,
    root.canonicalRoot,
    root.leafDirectory,
    root.parentDirectory,
  ], ["repo", "/repo", "/repo", undefined]);
  assertEquals(summaries.values.get("/unassigned")?.sessionCount, 1);
  assertEquals(summaries.values.get("/unassigned")?.authority, "current");
});

Deno.test("rejected project metadata coalesces inventory reads and installs them as current", async function testPlacementRepair() {
  let reads = 0;
  const pending = Promise.withResolvers<NativeProjectListResult>();
  const { bridge, stream, summaries } = reportedProjects(function read() {
    reads++;
    return pending.promise;
  });
  const update = {
    stream,
    origin: "event",
    upsert: [{ id: "repo", name: "Renamed", updated: 2, topology: "changed" }],
  } as const;
  bridge.projects({ ...update, upsert: [...update.upsert] });
  bridge.projects({ ...update, upsert: [...update.upsert] });
  await Promise.resolve();
  assertEquals(reads, 1);
  pending.resolve({
    projects: [...update.upsert],
    directories: [{ directory: "/repo", owners: ["repo"], sessions: 1 }],
  });
  await pending.promise;
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(summaries.values.get("/repo")?.presentation?.name, "Renamed");
  assertEquals(summaries.values.get("/repo")?.authority, "current");
});

Deno.test("rejected placement without a list invalidates only that directory", function testUnknownScope() {
  const { bridge, stream, summaries } = reportedProjects();
  bridge.projects({
    stream,
    upsert: [{ id: "repo", updated: 1, topology: "before" }],
    directories: {
      complete: { authority: "current" },
      items: [
        { directory: "/repo", owners: ["repo"], sessions: 1 },
        { directory: "/other", owners: [], sessions: 1 },
      ],
    },
  });
  bridge.projects({
    stream,
    origin: "edit",
    upsert: [{ id: "repo", updated: 2, topology: "after" }],
  });
  assertEquals(summaries.values.get("/repo")?.authority, "unknown");
  assertEquals(summaries.values.get("/other")?.authority, "current");
});

Deno.test("a rejected project edit marks a shared directory unknown without branding its other owner", function testSharedDirectoryAuthority() {
  const { bridge, stream, summaries } = reportedProjects();
  bridge.projects({
    stream,
    directories: {
      complete: { authority: "current" },
      items: [
        { directory: "/shared", owners: ["a", "b"], sessions: 2 },
        { directory: "/unrelated", owners: [], sessions: 1 },
      ],
    },
  });
  assertEquals(summaries.values.get("/shared")?.presentation, undefined);
  bridge.projects({
    stream,
    origin: "edit",
    upsert: [{ id: "a", name: "A", updated: 2, topology: "new" }],
  });
  assertEquals(summaries.values.get("/shared")?.authority, "unknown");
  assertEquals(summaries.values.get("/shared")?.sessionCount, 2);
  assertEquals(summaries.values.get("/unrelated")?.authority, "current");
});

Deno.test("unchanged seedNative batch skips dirty leaf republishing and prepares in bounded slices", async function testUnchangedSeedNativeFastNoop() {
  const published: string[] = [];
  const summaries = new ProjectSummaries(
    () => ({ seen: 0, finish: 0 }),
    (summary) => {
      published.push(summary.directory);
    },
  );
  const seeds: ProjectSeed[] = Array.from({ length: 200 }, (_, i) => ({
    directory: `/repo-${i}`,
    presentation: { id: `p-${i}`, name: `Repo ${i}` },
    nativeProject: { updated: 10, topology: `["/repo-${i}",false,[]]` },
    identities: [{
      source: "native",
      repoID: `p-${i}`,
      canonicalRoot: `/repo-${i}`,
      recordedRoot: `/repo-${i}`,
      inventory: [{ directory: `/repo-${i}`, kind: "checkout" }],
    }],
    hasSessions: true,
    sessionCount: 3,
    lastActivity: 100,
    authority: "current",
  }));
  await summaries.seedNative(seeds, "host", () => true, () => {});
  published.length = 0;
  let prepareSlices = 0;
  await summaries.seedNative(
    seeds,
    "host",
    () => true,
    () => {},
    (name) => {
      if (name === "index:seed-prepare-end") {
        prepareSlices++;
      }
    },
  );
  assertEquals(
    published,
    [],
    "unchanged seeds must not republish all 200 leaves",
  );
  assertEquals(
    prepareSlices <= 2,
    true,
    `expected <= 2 prepare slices for unchanged batch, got ${prepareSlices}`,
  );
});

Deno.test("native seed cancellation between install slices stops before hierarchy publication", async function testCancelSeedInstall() {
  const seeds: ProjectSeed[] = Array.from({ length: 512 }, (_, i) => ({
    directory: `/cancelled/${i}`,
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 10,
    authority: "current",
  }));
  for (const retire of ["cancel", "evict"] as const) {
    const { summaries } = reportedProjects();
    const instance = summaries.identity.legacyInstance;
    const events: string[] = [];
    let current = true;
    let cancellation: Promise<void> | undefined;
    summaries.seed(seeds.map((seed) => ({ ...seed, lastActivity: 5 })));
    await summaries.seedNative(
      seeds,
      instance,
      () => current,
      () => events.push("hierarchy"),
      (name) => {
        if (name !== "index:seed-install-end") return;
        events.push("slice");
        cancellation ??= runServingTurn(() => {
          events.push(retire);
          if (retire === "evict") summaries.evictInstance(instance);
          else current = false;
        });
      },
    );
    await cancellation;
    assertEquals(events, ["slice", retire]);
    assertEquals(
      [...summaries.values.values()].map((row) => row.lastActivity),
      retire === "evict" ? [] : seeds.map(() => 5),
    );

    await summaries.seedNative(seeds, instance, () => true, () => {});
    assertEquals(
      [...summaries.values.values()].map((row) => row.lastActivity),
      seeds.map(() => 10),
    );
  }
});
