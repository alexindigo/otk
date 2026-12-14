// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { Message, ProjectSummary } from "@otk/protocol";
import {
  createMemoryCacheStorage,
  LocalCache,
  MAX_CACHED_TRANSCRIPT_ITEMS,
  mergeUpsertOnlyProject,
  mergeUpsertOnlyRoster,
  selectCachedProjectPreview,
  selectTranscriptEvictions,
} from "../local-cache.ts";

function fakePrincipalStore() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function msg(id: string, body = "x"): Message {
  return {
    id,
    sessionID: "tstv1-s",
    role: "assistant",
    time: { created: 1 },
    parts: [{ id: `${id}-p`, type: "text", text: body }],
  } as unknown as Message;
}

function summary(directory: string, taskVersion = 0): ProjectSummary {
  return {
    directory,
    status: "none",
    sessionCount: 1,
    unseenCount: 0,
    lastActivity: 100,
    authority: "current",
    taskVersion,
  };
}

Deno.test("LocalCache persists roster, project and transcript per [serverOrigin, principal] and switches namespaces on principal mismatch", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  let clock = 1000;
  const cache = new LocalCache("http://localhost:1502", {
    storage,
    principalStore,
    now: () => ++clock,
  });

  assertEquals(cache.principal, undefined);
  assertEquals(cache.setPrincipal("alice"), false);

  await cache.saveRoster({
    projects: [{
      directory: "/a",
      added: true,
      inactive: false,
      lastVisit: 1,
    }],
    summaries: { "/a": summary("/a", 2) },
    attentionWatermark: 500,
  });
  await cache.saveProject({
    directory: "/a",
    tasks: [{ id: "t1", directory: "/a", name: "One", order: 0, sessions: [] }],
    recentSessions: [],
    taskVersion: 2,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 100,
    sessionCount: 1,
    scopesKey: "/a",
    recentLimit: 10,
  });

  // Reloading creates a new LocalCache that remembers the saved principal on frame 0.
  const reloaded = new LocalCache("http://localhost:1502", {
    storage,
    principalStore,
    now: () => ++clock,
  });
  assertEquals(reloaded.principal, "alice");
  const roster = await reloaded.loadRoster();
  assertEquals(roster?.projects.map((p) => p.directory), ["/a"]);
  assertEquals(roster?.attentionWatermark, 500);
  const project = await reloaded.loadProject("/a");
  assertEquals(project?.tasks.map((t) => t.id), ["t1"]);

  // Welcome reports a different principal: clears in-memory state and isolates namespace.
  assertEquals(reloaded.setPrincipal("bob"), true);
  assertEquals(reloaded.roster, undefined);
  assertEquals(reloaded.project("/a"), undefined);
  assertEquals(await reloaded.loadRoster(), undefined);
  assertEquals(await reloaded.loadProject("/a"), undefined);
});

Deno.test("LocalCache caps transcript items at 50 and evicts oldest viewed by session count and byte budget", async () => {
  assertEquals(
    selectTranscriptEvictions(
      [
        { key: "s3", bytes: 10, viewedAt: 3 },
        { key: "s1", bytes: 10, viewedAt: 1 },
        { key: "s2", bytes: 10, viewedAt: 2 },
      ],
      2,
      100,
    ),
    ["s1"],
  );
  assertEquals(
    selectTranscriptEvictions(
      [
        { key: "s1", bytes: 60, viewedAt: 1 },
        { key: "s2", bytes: 60, viewedAt: 2 },
      ],
      10,
      100,
    ),
    ["s1"],
  );

  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  let clock = 10;
  const cache = new LocalCache("http://localhost:1502", {
    storage,
    principalStore,
    now: () => ++clock,
    maxTranscriptSessions: 2,
    maxTranscriptBytes: 10_000,
  });
  cache.setPrincipal("alice");

  const items60 = Array.from({ length: 60 }, (_, i) => msg(`m${i}`));
  await cache.saveTranscript("s1", items60);
  const saved1 = await cache.loadTranscript("s1");
  assertEquals(saved1?.items.length, MAX_CACHED_TRANSCRIPT_ITEMS);
  assertEquals(saved1?.items[0].id, "m10");
  assertEquals(saved1?.items.at(-1)?.id, "m59");

  await cache.saveTranscript("s2", [msg("a")]);
  await cache.saveTranscript("s3", [msg("b")]);
  // s1 was oldest viewed, so count cap (2) evicted s1.
  assertEquals(await cache.loadTranscript("s1"), undefined);
  assertEquals((await cache.loadTranscript("s2"))?.items.length, 1);
  assertEquals((await cache.loadTranscript("s3"))?.items.length, 1);

  // Byte-budget eviction removes s2 when s4 pushes bytes over 10_000.
  await cache.saveTranscript("s4", [msg("big", "z".repeat(9500))]);
  assertEquals(await cache.loadTranscript("s2"), undefined);
  assertEquals((await cache.loadTranscript("s4"))?.items.length, 1);
});

Deno.test("LocalCache enforces upsert-only writes while historyPending is true and resumes pruning once clear", async () => {
  const storage = createMemoryCacheStorage();
  const cache = new LocalCache("http://localhost:1502", {
    storage,
    principalStore: fakePrincipalStore(),
    now: () => 42,
  });
  cache.setPrincipal("alice");

  await cache.saveRoster({
    projects: [
      { directory: "/a", added: true, inactive: false, lastVisit: 1 },
      { directory: "/b", added: true, inactive: false, lastVisit: 1 },
    ],
    summaries: { "/a": summary("/a", 1), "/b": summary("/b", 1) },
  });
  await cache.saveProject({
    directory: "/a",
    tasks: [
      { id: "t1", directory: "/a", name: "Keep", order: 0, sessions: [] },
      { id: "t2", directory: "/a", name: "Old", order: 1, sessions: [] },
    ],
    recentSessions: [],
    taskVersion: 1,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 100,
    sessionCount: 2,
    scopesKey: "/a",
    recentLimit: 10,
  });

  // Pure upsert-only helpers preserve existing entries not in incoming.
  const mergedRoster = mergeUpsertOnlyRoster(cache.roster, {
    projects: [{ directory: "/c", added: true, inactive: false, lastVisit: 2 }],
    summaries: { "/c": summary("/c", 0) },
    savedAt: 50,
  });
  assertEquals(
    mergedRoster.projects.map((p) => p.directory).sort(),
    ["/a", "/b", "/c"],
  );
  const mergedProject = mergeUpsertOnlyProject(cache.project("/a"), {
    directory: "/a",
    tasks: [{
      id: "t1",
      directory: "/a",
      name: "Updated",
      order: 0,
      sessions: [],
    }],
    recentSessions: [],
    taskVersion: 2,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 101,
    sessionCount: 2,
    scopesKey: "/a",
    recentLimit: 10,
    savedAt: 50,
  });
  assertEquals(mergedProject.tasks.map((t) => [t.id, t.name]), [
    ["t1", "Updated"],
    ["t2", "Old"],
  ]);

  // While historyPending is true, partial writes and deletes never prune.
  cache.setHistoryPending(true);
  await cache.saveRoster({
    projects: [{ directory: "/a", added: true, inactive: false, lastVisit: 5 }],
    summaries: { "/a": summary("/a", 2) },
  });
  await cache.deleteProject("/a");
  assertEquals(cache.roster?.projects.map((p) => p.directory).sort(), [
    "/a",
    "/b",
  ]);
  assertEquals(cache.project("/a")?.tasks.length, 2);

  // Once historyPending clears, full writes and deletes prune normally.
  cache.setHistoryPending(false);
  await cache.saveRoster({
    projects: [{ directory: "/a", added: true, inactive: false, lastVisit: 6 }],
    summaries: { "/a": summary("/a", 2) },
  });
  assertEquals(cache.roster?.projects.map((p) => p.directory), ["/a"]);
  await cache.deleteProject("/a");
  assertEquals(await cache.loadProject("/a"), undefined);
});

Deno.test("LocalCache falls back gracefully to no-op when indexedDB is unavailable", async () => {
  const cache = new LocalCache("http://localhost:1502", {
    principalStore: fakePrincipalStore(),
  });
  cache.setPrincipal("alice");
  await cache.saveRoster({ projects: [], summaries: {} });
  await cache.saveTranscript("s1", [msg("m1")]);
  assertEquals(cache.roster?.projects, []);
  assertEquals(cache.transcript("s1")?.items.length, 1);
  cache.close();
});

Deno.test("selectCachedProjectPreview chooses open preferred session or newest open task root and ignores closed tasks", () => {
  const closedTask = {
    id: "t-closed",
    directory: "/p",
    name: "Closed",
    order: 0,
    sessions: ["s-closed"],
    closed: true as const,
  };
  const openTask = {
    id: "t-open",
    directory: "/p",
    name: "Open",
    order: 1,
    sessions: ["s-old", "s-new"],
  };
  const cached = {
    directory: "/p",
    tasks: [closedTask, openTask],
    recentSessions: [
      {
        id: "s-closed",
        directory: "/p",
        title: "Closed",
        timeCreated: 100,
      },
      {
        id: "s-new",
        directory: "/p",
        title: "New",
        timeCreated: 50,
      },
      {
        id: "s-old",
        directory: "/p",
        title: "Old",
        timeCreated: 10,
      },
    ],
    taskVersion: 1,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 100,
    sessionCount: 3,
    scopesKey: "/p",
    recentLimit: 10,
    savedAt: 1,
  };
  const picked = selectCachedProjectPreview(cached);
  assertEquals(picked?.sessionID, "s-new");
  assertEquals(picked?.destination.task?.id, "t-open");
  assertEquals(picked?.destination.hierarchy.ancestry, "complete");

  const preferred = selectCachedProjectPreview(cached, "s-old");
  assertEquals(preferred?.sessionID, "s-old");
  assertEquals(preferred?.destination.task?.id, "t-open");
});
