// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { V2Client } from "../client.ts";
import type { V2NativeDb } from "../native-db.ts";
import { type ProjectSeedSource, V2ProjectSeeds } from "../project-seeds.ts";

Deno.test("V2 project reads keep scoped emptiness distinct from unavailable population", async function scopePopulation() {
  const owner = new V2ProjectSeeds();
  const { signal } = new AbortController();
  const projects = [{
    id: "one",
    canonical: "/checkout",
    name: "Example",
    time: { created: 1, updated: 123, active: 123 },
    sandboxes: [],
  }] satisfies ProjectSeedSource["reported"];
  const client = {
    read: () => Promise.resolve([]),
  } as unknown as V2Client;
  const scope = "/checkout/src";
  const demands: (string | undefined)[] = [];
  let populated = true;
  const db: Pick<V2NativeDb, "projects" | "worktrees"> = {
    projects(after, _limit, directory) {
      demands.push(directory);
      return populated && !after
        ? [{
          directory: scope,
          projectID: "one",
          owners: [{ projectID: "one", path: "src" }],
          hasSessions: true,
          sessionCount: 2,
          lastActivity: 451,
          authority: "current",
        }]
        : [];
    },
    worktrees() {
      return [];
    },
  };
  const source: ProjectSeedSource = {
    client,
    reported: projects,
    read: (select) => select(db),
    identity: "native",
    batch: 1,
    check() {
      signal.throwIfAborted();
    },
    yieldTurn() {
      return Promise.resolve();
    },
    diagnostic(error) {
      throw error;
    },
  };
  const [first] = await owner.read(source, signal, scope);
  assertEquals(first.directory, scope);
  assertEquals(first.sessionCount, 2);
  assertEquals(first.identities?.[0]?.recordedRoot, "/checkout");
  assertEquals(demands, [scope, scope]);

  populated = false;
  const [empty] = await owner.read(source, signal, scope);
  assertEquals(empty.directory, scope);
  assertEquals(empty.sessionCount, 0);
  assertEquals(empty.authority, "current");

  const [unknown] = await owner.read(
    { ...source, read: undefined },
    signal,
    scope,
  );
  assertEquals(unknown.directory, scope);
  assertEquals(unknown.sessionCount, null);
  assertEquals(unknown.authority, "unknown");
});
