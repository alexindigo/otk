// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { NativeDirectoryFact } from "@otk/contract";
import type { ProjectSeed } from "@otk/harness";
import { createReportBridge } from "../../../../core/reports/bridge.ts";
import { TranscriptPublication } from "../../../../core/transcript-publication.ts";

Deno.test("OC2I7 directory seeds project topology only from a unique native owner and component-bounded roots", function testDirectorySeedTopology() {
  const seeds: ProjectSeed[] = [];
  const bridge = createReportBridge({
    publication: new TranscriptPublication({
      replayops: 30,
      replaybytes: 30000,
    }),
    now: () => 10,
    startGeneration: () => 1,
    diagnostic: () => {},
    sink: {
      connection() {},
      indexReset() {},
      indexUpsert() {},
      indexRemove() {},
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      projectSeeds(rows) {
        seeds.push(...rows);
      },
    },
  });
  const { stream } = bridge.open({});
  const identity = {
    source: "native",
    repoID: "repo",
    canonicalRoot: "/repo",
    inventory: [
      { directory: "/tree", kind: "worktree" },
      { directory: "/tree/nested", kind: "worktree" },
    ],
  };
  const nested: NativeDirectoryFact = {
    directory: "/tree/nested/src",
    sessions: 1,
    updated: 9,
    owners: ["repo"],
    identity: [identity],
  };
  bridge.projects({
    stream,
    upsert: [{ id: "repo", topology: "opaque fingerprint", updated: 2 }],
    directories: {
      complete: { authority: "current" },
      items: [
        nested,
        {
          ...nested,
          directory: "/repo",
          identity: [{ ...identity, inventory: [] }],
        },
        { ...nested, directory: "/tree/nested-extra" },
        { ...nested, directory: "/repo-extra" },
        {
          ...nested,
          directory: "/repo/partial",
          identity: [{ ...identity, inventory: undefined }],
        },
        {
          ...nested,
          directory: "/tree/missing-root",
          identity: [{ ...identity, canonicalRoot: undefined }],
        },
        { ...nested, directory: "/tree/missing-identity", identity: undefined },
        { ...nested, directory: "/tree/mismatch", owners: ["other"] },
        { ...nested, directory: "/tree/shared", owners: ["repo", "other"] },
        {
          ...nested,
          directory: "/tree/ambiguous",
          identity: [identity, { ...identity, source: "other" }],
        },
      ],
    },
  });
  const [leaf, root, bounded, ...unknown] = seeds;
  assertEquals(leaf.directory, "/tree/nested/src");
  assertEquals([leaf.hasSessions, leaf.sessionCount, leaf.lastActivity], [
    true,
    1,
    9,
  ]);
  assertEquals(leaf.topology, {
    repoID: "repo",
    canonicalRoot: "/repo",
    leafDirectory: "/tree/nested",
    parentDirectory: "/repo",
  });
  assertEquals(root.topology, {
    repoID: "repo",
    canonicalRoot: "/repo",
    leafDirectory: "/repo",
  });
  assertEquals(bounded.topology?.leafDirectory, "/tree");
  assertEquals(unknown.length, 7);
  for (const seed of unknown) assertEquals("topology" in seed, false);
});
