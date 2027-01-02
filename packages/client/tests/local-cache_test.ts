// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  CatalogAgent,
  DirectoryCatalog,
  Message,
  ModelCatalog,
  ProjectSummary,
} from "@otk/protocol";
import {
  manualEnvironment,
  MemoryStorage,
} from "../../../tests/support/manual-environment.ts";
import { onBrowserStorageUnavailable } from "../browser-storage.ts";
import {
  buildCachedDisplayCatalog,
  buildCachedTranscript,
  type CachedProject,
  type CachedTranscript,
  createMemoryCacheStorage,
  estimateTranscriptBytes,
  fitTranscriptBodies,
  hasCachedProjectTasks,
  isProvenCachedSessionPreview,
  isTransientInboxMessage,
  joinTranscriptUse,
  LocalCache,
  type LocalCacheStorage,
  MAX_CACHED_CATALOGS,
  MAX_CACHED_TRANSCRIPT_ITEMS,
  mergeUpsertOnlyProject,
  mergeUpsertOnlyRoster,
  patchCachedProject,
  readCachedTranscript,
  selectCachedProjectPreview,
  selectCachedSessionPreview,
  selectTranscriptEvictions,
  selectWarmTranscripts,
  stripTransientInboxMessages,
  toRetainedDisplayCatalog,
  TRANSCRIPT_SNAPSHOT_SCHEMA,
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

Deno.test("LocalCache saves compact transcript previews without changing the live messages", async () => {
  const cache = new LocalCache("http://example.test", {
    storage: createMemoryCacheStorage(),
    principalStore: fakePrincipalStore(),
  });
  cache.setPrincipal("alice");
  const huge = "x".repeat(2 * 1024 * 1024);
  const source = { kind: "native", payload: huge };
  const time = { start: 1, end: 2 };
  const input = "🙂".repeat(2_000);
  const outputContent = { kind: "text", text: "small result" } as const;
  const fileSummary = {
    path: "/edited",
    oldPath: "/original",
    status: "moved",
    additions: 1,
    deletions: 1,
  } as const;
  const file = {
    ...fileSummary,
    patch: huge,
    oldText: huge,
    newText: huge,
    hunks: [{
      oldStart: 1,
      oldLines: 1,
      newStart: 1,
      newLines: 1,
      lines: [{ kind: "add" as const, text: huge }],
    }],
  };
  const read = {
    tool: "read",
    callID: "read",
    path: "/read",
    loaded: ["/read"],
    status: "completed",
    time,
    source,
    output: "read preview",
    outputContent: { kind: "blocks", blocks: [{ b: "code", text: huge }] },
  } satisfies Extract<
    import("@otk/protocol").ToolCall,
    { tool: "read" }
  >;
  const external = {
    tool: "external",
    callID: "external",
    name: "test",
    summary: "Test target",
    status: "completed",
    time,
    input,
    output: huge,
    outputContent,
    outputItems: [huge],
  } as const;
  const attachment = {
    kind: "file",
    id: "attachment",
    name: "file.png",
    mime: "image/png",
    dataBase64: huge,
    url: `data:image/png;base64,${huge}`,
  } as const;
  const message: Message = {
    role: "assistant",
    id: "message",
    sessionID: "session",
    time: { created: 1, completed: 2 },
    source,
    agent: "build",
    model: { provider: "test", model: "test" },
    tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0.05,
    interrupted: false,
    parts: [
      {
        kind: "text",
        id: "body",
        source,
        synthetic: false,
        blocks: [{ b: "paragraph", inline: [{ i: "text", text: "answer" }] }],
      },
      { kind: "tool", id: "read", source, call: read },
      { kind: "tool", id: "external", call: external },
      {
        kind: "tool",
        id: "patch",
        call: {
          tool: "patch",
          callID: "patch",
          status: "completed",
          time,
          files: [file],
        },
      },
      {
        kind: "tool",
        id: "write",
        call: {
          tool: "write",
          callID: "write",
          status: "completed",
          time,
          path: "/written",
          content: huge,
          diagnostics: [],
        },
      },
      attachment,
    ],
  };
  await cache.saveTranscript("session", [message]);
  const entry = cache.transcript("session");
  assert(entry);
  const [preview] = entry.items;
  assert(preview.role === "assistant");
  assertEquals(preview.source, undefined);
  assertEquals(preview.time, message.time);
  assertEquals(preview.cost, message.cost);
  const [body, readPart, externalPart, patchPart, writePart, filePart] =
    preview.parts;
  assert(body.kind === "text" && message.parts[0].kind === "text");
  assertEquals(body.source, undefined);
  assertEquals(body.blocks, message.parts[0].blocks);
  assert(readPart.kind === "tool" && readPart.call.tool === "read");
  assertEquals(readPart.source, undefined);
  assertEquals(readPart.call.source, undefined);
  assertEquals(readPart.call.outputContent, undefined);
  assertEquals(readPart.call.path, "/read");
  assertEquals(readPart.call.time, time);
  assertEquals(readPart.call.output, "read preview");
  assert(externalPart.kind === "tool" && externalPart.call.tool === "external");
  assertEquals(externalPart.call.summary, "Test target");
  assertEquals(externalPart.call.outputContent, outputContent);
  assertEquals("outputItems" in externalPart.call, false);
  assertEquals(externalPart.call.outputTruncated, true);
  assertEquals(externalPart.call.input, `${"🙂".repeat(1023)}...`);
  assertEquals(externalPart.call.output, `${"x".repeat(4093)}...`);
  assert(patchPart.kind === "tool" && patchPart.call.tool === "patch");
  assertEquals(patchPart.call.files, [{ ...fileSummary, hunks: [] }]);
  assert(writePart.kind === "tool" && writePart.call.tool === "write");
  assertEquals(writePart.call.path, "/written");
  assertEquals(writePart.call.content, `${"x".repeat(4093)}...`);
  assertEquals(filePart, {
    kind: "file",
    id: "attachment",
    name: "file.png",
    mime: "image/png",
  });
  assertEquals(entry.bytes, estimateTranscriptBytes(entry.items));
  assertEquals(message.source, source);
  assertEquals(read.outputContent.blocks[0].text, huge);
  assertEquals(external.input, input);
  assertEquals(file.hunks[0].lines[0].text, huge);
});

Deno.test("transcript eviction retains the newest entry over budget unless caching is disabled", () => {
  const entries = [
    { key: "new", bytes: 200, viewedAt: 2 },
    { key: "old", bytes: 50, viewedAt: 1 },
  ];
  assertEquals(selectTranscriptEvictions(entries, 10, 100), ["old"]);
  assertEquals(selectTranscriptEvictions(entries, 0, 100), ["old", "new"]);
});

Deno.test("loading a transcript reads only that session, once, within the active namespace", async () => {
  const origin = "http://example.test";
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const writer = new LocalCache(origin, { storage, principalStore });
  const otherServer = new LocalCache("http://other.test", {
    storage,
    principalStore,
  });
  otherServer.setPrincipal("alice");
  await otherServer.saveTranscript("foreign-server", [msg("foreign-server")]);
  writer.setPrincipal("bob");
  await writer.saveTranscript("foreign-principal", [msg("foreign-principal")]);
  writer.setPrincipal("alice");
  for (const id of ["a", "b"]) await writer.saveTranscript(id, [msg(id)]);

  const reads: string[] = [];
  const reloaded = new LocalCache(origin, {
    principalStore,
    storage: {
      ...storage,
      get<T>(store: "sidebar" | "transcripts", key: readonly string[]) {
        reads.push(`${store}:${key.at(-1)}`);
        return storage.get<T>(store, key);
      },
    },
  });
  const [first, joined] = await Promise.all([
    reloaded.loadTranscript("a"),
    reloaded.loadTranscript("a"),
  ]);
  assertEquals(first?.items, [msg("a")]);
  assertEquals(joined, first);
  assertEquals(reloaded.transcript("a")?.items, [msg("a")]);
  assertEquals(reads, ["transcripts:a"]);
  assertEquals(reloaded.transcript("b"), undefined);
  assertEquals(await reloaded.loadTranscript("foreign-principal"), undefined);
  assertEquals(await reloaded.loadTranscript("foreign-server"), undefined);
});

Deno.test("a slow stored read cannot replace a live save, undo a deletion or cross principals", async () => {
  const storage = createMemoryCacheStorage();
  const origin = "http://example.test";
  const principalStore = fakePrincipalStore();
  const writer = new LocalCache(origin, { storage, principalStore });
  writer.setPrincipal("alice");
  for (const id of ["shared", "deleted", "private"]) {
    await writer.saveTranscript(id, [msg("before")]);
  }
  const release = Promise.withResolvers<void>();
  const cache = new LocalCache(origin, {
    principalStore,
    storage: {
      ...storage,
      async get<T>(store: "sidebar" | "transcripts", key: readonly string[]) {
        const value = await storage.get<T>(store, key);
        await release.promise;
        return value;
      },
    },
  });
  const shared = cache.loadTranscript("shared");
  const deleted = cache.loadTranscript("deleted");
  await cache.saveTranscript("shared", [msg("live")]);
  await cache.deleteTranscript("deleted");
  release.resolve();
  assertEquals((await shared)?.items, [msg("live")]);
  assertEquals(cache.transcript("shared")?.items, [msg("live")]);
  assertEquals(await deleted, undefined);
  assertEquals(cache.transcript("deleted"), undefined);

  const stale = cache.loadTranscript("private");
  cache.setPrincipal("bob");
  cache.setPrincipal("alice");
  assertEquals(await stale, undefined);
  assertEquals(cache.transcript("private"), undefined);
});

Deno.test("warming loads recent transcripts one at a time and stops while the active session is busy", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  let now = 0;
  const writer = new LocalCache("http://example.test", {
    storage,
    principalStore,
    now: () => ++now,
  });
  writer.setPrincipal("alice");
  for (const id of ["oldest", "older", "newer", "newest"]) {
    await writer.saveTranscript(id, [msg(id)]);
  }
  const reads: string[] = [];
  let running = 0, idle = true;
  const cache = new LocalCache("http://example.test", {
    principalStore,
    storage: {
      ...storage,
      async get<T>(store: "sidebar" | "transcripts", key: readonly string[]) {
        assertEquals(++running, 1);
        reads.push(key.at(-1)!);
        const value = await storage.get<T>(store, key);
        running--;
        if (reads.length === 1) idle = false;
        return value;
      },
    },
  });
  const limits = { sessions: 3, bytes: 1_000_000 };
  await cache.warmTranscripts(() => idle, limits);
  assertEquals(reads, ["newest"]);
  await cache.warmTranscripts(() => idle, limits);
  assertEquals(reads, ["newest"]);
  idle = true;
  await cache.warmTranscripts(() => idle, limits);
  assertEquals(reads, ["newest", "newer", "older"]);
  assertEquals(cache.transcript("newer")?.items, [msg("newer")]);
  assertEquals(cache.transcript("oldest"), undefined);
});

Deno.test("selectWarmTranscripts keeps the newest entries inside both limits", () => {
  const entries = [
    { key: "old", bytes: 10, viewedAt: 1 },
    { key: "huge", bytes: 500, viewedAt: 3 },
    { key: "new", bytes: 10, viewedAt: 4 },
    { key: "mid", bytes: 10, viewedAt: 2 },
  ];
  assertEquals(selectWarmTranscripts(entries, { sessions: 2, bytes: 100 }), [
    "new",
    "mid",
  ]);
  assertEquals(selectWarmTranscripts(entries, { sessions: 9, bytes: 15 }), [
    "new",
  ]);
});

Deno.test("joinTranscriptUse treats entries without a recorded size as oldest", () => {
  assertEquals(
    joinTranscriptUse(["a", "b"], [
      { key: "b", bytes: 7, viewedAt: 9 },
      { key: "gone", bytes: 7, viewedAt: 9 },
    ]),
    [{ key: "a", bytes: 0, viewedAt: 0 }, { key: "b", bytes: 7, viewedAt: 9 }],
  );
});

const position = {
  clock: { epoch: "e1", seq: 4 },
  version: { generation: 0, revision: 1 },
};
const info = {
  id: "s",
  directory: "/p",
  projectID: "p",
  title: "Saved title",
  archived: false,
  time: { created: 1, updated: 2 },
};
const facts = {
  info,
  latestPrompt: { id: "m1", agent: "build" },
  questionTurns: [{ turnID: "m1", firstID: "m1", lastID: "m2", calls: ["q"] }],
  digests: { m1: "d1", m2: "d2", gone: "d3" },
  resume: {
    position,
    first: "m1",
    older: "before:m1",
    boundaries: [{ turnID: "m1", complete: true }],
  },
};

Deno.test("a saved transcript keeps its facts, digests and position across a reload", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const options = { storage, principalStore, now: () => 77 };
  const cache = new LocalCache("http://example.test", options);
  cache.setPrincipal("alice");
  await cache.saveTranscript("s", [msg("m1"), msg("m2")], facts);
  const reloaded = await new LocalCache("http://example.test", options)
    .loadTranscript("s");
  assertEquals(reloaded?.schema, TRANSCRIPT_SNAPSHOT_SCHEMA);
  assertEquals(reloaded?.savedAt, 77);
  assertEquals(reloaded?.items, [msg("m1"), msg("m2")]);
  assertEquals(reloaded?.info, info);
  assertEquals(reloaded?.latestPrompt, facts.latestPrompt);
  assertEquals(reloaded?.questionTurns, facts.questionTurns);
  // Only bodies that are still here can be named to the server.
  assertEquals(reloaded?.digests, { m1: "d1", m2: "d2" });
  assertEquals(reloaded?.resume, facts.resume);
});

Deno.test("fitTranscriptBodies shortens the largest body first and leaves the rest whole", () => {
  const tool = (id: string, size: number) =>
    ({
      ...msg(id),
      parts: [{
        kind: "tool",
        id: `${id}-t`,
        call: {
          tool: "external",
          callID: id,
          name: "t",
          status: "completed",
          output: "x".repeat(size),
        },
      }],
    }) as unknown as Message;
  const items = [tool("small", 6_000), tool("big", 60_000)];
  assertEquals(fitTranscriptBodies(items, 100_000).compacted, new Set());
  const fitted = fitTranscriptBodies(items, 20_000);
  assertEquals(fitted.compacted, new Set(["big"]));
  assertEquals(fitted.items[0], items[0]);
  assertEquals(fitted.bytes, estimateTranscriptBytes(fitted.items));
  assert(fitted.bytes < 20_000);

  // A shortened body can never be continued from or named as exact.
  const entry = buildCachedTranscript(
    "s",
    [tool("m1", 3 * 1024 * 1024), msg("m2")],
    facts,
    1,
  );
  assertEquals(entry.resume, undefined);
  assertEquals(entry.digests, { m2: "d2" });
  assertEquals(entry.info, info);
});

Deno.test("a window cut below its proven start cannot be continued from", () => {
  const items = Array.from({ length: 60 }, (_, i) => msg(`m${i}`));
  const entry = buildCachedTranscript("s", items, facts, 1);
  assertEquals(entry.items[0].id, "m10");
  assertEquals(entry.resume, undefined);
});

Deno.test("readCachedTranscript paints older entries, and rejects damaged ones", () => {
  const items = [msg("m1"), msg("m2")];
  const current = buildCachedTranscript("s", items, facts, 5);
  // Written by an earlier build: no schema, no evidence to continue from.
  assertEquals(
    readCachedTranscript({ sessionID: "s", items, bytes: 9, viewedAt: 3 }, "s"),
    { sessionID: "s", items, bytes: 9, viewedAt: 3 },
  );
  // Written by a later build: its extra meaning is unknown here.
  assertEquals(
    readCachedTranscript({ ...current, schema: 3 }, "s")?.resume,
    undefined,
  );
  assertEquals(
    readCachedTranscript({ ...current, schema: 3 }, "s")?.items,
    items,
  );
  for (
    const damaged of [
      undefined,
      "text",
      { ...current, sessionID: "other" },
      { ...current, items: undefined },
      { ...current, items: [{ id: "m1" }] },
    ]
  ) assertEquals(readCachedTranscript(damaged, "s"), undefined);
  for (
    const resume of [
      { ...facts.resume, first: "missing" },
      { ...facts.resume, older: 4 },
      { ...facts.resume, boundaries: undefined },
      { ...facts.resume, position: { ...position, clock: { epoch: "" } } },
    ]
  ) {
    const read = readCachedTranscript({ ...current, resume }, "s");
    assertEquals(read?.resume, undefined);
    assertEquals(read?.items, items);
  }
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

Deno.test("LocalCache reports principal storage failures to its own environment", () => {
  const denied = () => {
    throw new DOMException("denied", "QuotaExceededError");
  };
  for (
    const [operation, principalStore] of [
      ["read", { getItem: denied, setItem() {} }],
      ["write", { getItem: () => null, setItem: denied }],
    ] as const
  ) {
    const environment = manualEnvironment();
    const lost: string[] = [];
    onBrowserStorageUnavailable((area) => lost.push(area), environment);
    const cache = new LocalCache("http://localhost:1502", {
      storage: createMemoryCacheStorage(),
      principalStore,
      environment,
    });
    cache.setPrincipal("alice");
    assertEquals(cache.principal, "alice");
    assertEquals(lost, ["localStorage"], operation);
  }
});

Deno.test("LocalCache reads the page's principal only when no store is given", () => {
  const origin = "http://localhost:1502";
  const page = new MemoryStorage();
  const storage = createMemoryCacheStorage();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: page,
  });
  try {
    new LocalCache(origin, { storage }).setPrincipal("alice");
    assertEquals(new LocalCache(origin, { storage }).principal, "alice");
    const unavailable = new LocalCache(origin, {
      storage,
      principalStore: null,
    });
    assertEquals(unavailable.principal, undefined);
    unavailable.setPrincipal("bob");
    assertEquals(unavailable.principal, "bob");
    assertEquals(new LocalCache(origin, { storage }).principal, "alice");
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

Deno.test("LocalCache strips transient inbox messages on both save and read", async () => {
  const origin = "http://example.test";
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const committed: Message = {
    id: "m-committed",
    sessionID: "s1",
    role: "user",
    time: { created: 1 },
    parts: [],
  };
  const queuedUser: Message = {
    id: "m-queued",
    sessionID: "s1",
    role: "user",
    inbox: { delivery: "queue" },
    time: { created: 2 },
    parts: [],
  };
  const inboxSource: Message = {
    id: "m-inbox-source",
    sessionID: "s1",
    role: "context",
    source: { kind: "harness/inbox" },
    time: { created: 3 },
    parts: [],
  };

  assertEquals(isTransientInboxMessage(committed), false);
  assertEquals(isTransientInboxMessage(queuedUser), true);
  assertEquals(isTransientInboxMessage(inboxSource), true);
  assertEquals(
    stripTransientInboxMessages([committed, queuedUser, inboxSource]).map((m) =>
      m.id
    ),
    ["m-committed"],
  );

  // buildCachedTranscript drops transient inbox rows and omits resume when
  // stripped so a reload never resumes past an excluded live queue row.
  const builtWithQueue = buildCachedTranscript(
    "s1",
    [committed, queuedUser, inboxSource],
    {
      digests: {
        "m-committed": "d1",
        "m-queued": "d2",
        "m-inbox-source": "d3",
      },
      resume: {
        position,
        first: "m-committed",
        older: null,
        boundaries: [],
      },
    },
    10,
  );
  assertEquals(builtWithQueue.items.map((m) => m.id), ["m-committed"]);
  assertEquals(builtWithQueue.digests, { "m-committed": "d1" });
  assertEquals(builtWithQueue.resume, undefined);

  // Save path never persists transient inbox items.
  const writer = new LocalCache(origin, { storage, principalStore });
  writer.setPrincipal("alice");
  await writer.saveTranscript("s1", [committed, queuedUser, inboxSource]);
  assertEquals(writer.transcript("s1")?.items.map((m) => m.id), [
    "m-committed",
  ]);
  const storedAfterSave = await storage.get<CachedTranscript>("transcripts", [
    origin,
    "alice",
    "s1",
  ]);
  assertEquals(storedAfterSave?.items.map((m) => m.id), ["m-committed"]);

  // Pre-existing stale inbox rows in IndexedDB are stripped on loadTranscript and rewritten clean.
  const staleItems = [committed, queuedUser, inboxSource];
  await storage.put("transcripts", [origin, "alice", "s-stale"], {
    sessionID: "s-stale",
    items: staleItems,
    bytes: estimateTranscriptBytes(staleItems),
    viewedAt: 100,
  });
  const loader = new LocalCache(origin, { storage, principalStore });
  const loaded = await loader.loadTranscript("s-stale");
  assertEquals(loaded?.items.map((m) => m.id), ["m-committed"]);
  assertEquals(loaded?.bytes, estimateTranscriptBytes([committed]));
  const storedAfterLoad = await storage.get<CachedTranscript>("transcripts", [
    origin,
    "alice",
    "s-stale",
  ]);
  assertEquals(storedAfterLoad?.items.map((m) => m.id), ["m-committed"]);

  // Schema-2 stored entries with stale inbox rows also strip them, drop resume,
  // filter digests, and rewrite clean when warmed via warmTranscripts.
  await storage.put("transcripts", [origin, "alice", "s-warm"], {
    schema: TRANSCRIPT_SNAPSHOT_SCHEMA,
    sessionID: "s-warm",
    items: staleItems,
    digests: { "m-committed": "d1", "m-queued": "d2" },
    resume: {
      position,
      first: "m-committed",
      older: null,
      boundaries: [],
    },
    bytes: estimateTranscriptBytes(staleItems),
    viewedAt: 200,
    savedAt: 200,
  });
  const warmer = new LocalCache(origin, { storage, principalStore });
  await warmer.warmTranscripts(() => true);
  assertEquals(warmer.transcript("s-warm")?.items.map((m) => m.id), [
    "m-committed",
  ]);
  assertEquals(warmer.transcript("s-warm")?.digests, { "m-committed": "d1" });
  assertEquals(warmer.transcript("s-warm")?.resume, undefined);
  const storedAfterWarm = await storage.get<CachedTranscript>(
    "transcripts",
    [origin, "alice", "s-warm"],
  );
  assertEquals(storedAfterWarm?.items.map((m) => m.id), ["m-committed"]);
  assertEquals(storedAfterWarm?.resume, undefined);
});

Deno.test("2.453b: buildCachedDisplayCatalog, toRetainedDisplayCatalog, and LocalCache display catalog persistence", async () => {
  const models: ModelCatalog = {
    defaultState: "configured",
    default: { provider: "openai", model: "gpt-5" },
    providers: [{
      id: "openai",
      name: "OpenAI",
      models: [{
        id: "gpt-5",
        name: "GPT-5",
        variants: ["high"],
        status: "active",
        free: false,
      }],
    }],
  };
  const agents: CatalogAgent[] = [{
    id: "plan",
    name: "Plan",
    primary: true,
    mention: true,
  }];
  const liveCatalog: DirectoryCatalog = {
    directory: "/repo",
    generation: "g1",
    revision: 3,
    paths: { style: "posix", separator: "/" },
    values: {
      models: { state: "ready", revision: 3, value: models },
      agents: { state: "ready", revision: 3, value: agents },
      files: { state: "ready", revision: 3, value: [] },
    },
  };

  // Stale (generation: "") catalogs are never saved.
  assertEquals(
    buildCachedDisplayCatalog(
      "host",
      "/repo",
      { ...liveCatalog, generation: "" },
      100,
    ),
    undefined,
  );
  const built = buildCachedDisplayCatalog("host", "/repo", liveCatalog, 100)!;
  assertEquals(built, {
    target: "host",
    directory: "/repo",
    models,
    agents,
    savedAt: 100,
  });

  const retained = toRetainedDisplayCatalog(built)!;
  assertEquals(retained.generation, "");
  assertEquals(retained.revision, 0);
  assertEquals(retained.directory, "/repo");
  assertEquals(retained.values, {
    models: { state: "digesting", revision: 0, value: models },
    agents: { state: "digesting", revision: 0, value: agents },
  });
  assertEquals(toRetainedDisplayCatalog(undefined), undefined);

  // Round-trip through LocalCache storage, merging models + agents, LRU cap, and principal switch.
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  let now = 1000;
  const cache = new LocalCache("http://sidecar.test", {
    storage,
    principalStore,
    now: () => ++now,
  });
  cache.setPrincipal("alice");
  await cache.saveCatalog({ target: "host", directory: "/repo", models });
  await cache.saveCatalog({ target: "host", directory: "/repo", agents });
  assertEquals(cache.catalog("host", "/repo")?.models, models);
  assertEquals(cache.catalog("host", "/repo")?.agents, agents);

  // Fresh instance hydrates saved display catalogs via loadCatalogs().
  const reloaded = new LocalCache("http://sidecar.test", {
    storage,
    principalStore,
    now: () => ++now,
  });
  const loaded = await reloaded.loadCatalogs();
  assertEquals(loaded.length, 1);
  assertEquals(reloaded.catalog("host", "/repo")?.models, models);
  assertEquals(reloaded.catalog("host", "/repo")?.agents, agents);

  // Principal switch clears in-memory display catalogs and isolates storage.
  assertEquals(reloaded.setPrincipal("bob"), true);
  assertEquals(reloaded.catalog("host", "/repo"), undefined);
  assertEquals(await reloaded.loadCatalogs(), []);

  // Bounded LRU evicts oldest entries past MAX_CACHED_CATALOGS.
  for (let i = 0; i < MAX_CACHED_CATALOGS + 2; i++) {
    await reloaded.saveCatalog({
      target: "host",
      directory: `/dir-${i}`,
      agents,
    });
  }
  assertEquals(reloaded.catalog("host", "/dir-0"), undefined);
  assertEquals(reloaded.catalog("host", "/dir-1"), undefined);
  assert(
    reloaded.catalog("host", `/dir-${MAX_CACHED_CATALOGS + 1}`) !== undefined,
  );
});

Deno.test("2.471: hasCachedProjectTasks and isProvenCachedSessionPreview enforce complete ancestry and task inventory", () => {
  const placeholder: CachedProject = {
    directory: "/p",
    tasks: [],
    recentSessions: [],
    taskVersion: -1,
    tasksPageSize: 0,
    tasksComplete: false,
    tasksCursor: null,
    lastActivity: null,
    sessionCount: null,
    scopesKey: "/p",
    recentLimit: 0,
    savedAt: 1,
  };
  assertEquals(hasCachedProjectTasks(undefined), false);
  assertEquals(hasCachedProjectTasks(placeholder), false);
  assertEquals(
    hasCachedProjectTasks({ ...placeholder, taskVersion: 0 }),
    true,
  );
  assertEquals(
    hasCachedProjectTasks({ ...placeholder, tasksComplete: true }),
    true,
  );
  assertEquals(
    hasCachedProjectTasks({
      ...placeholder,
      tasks: [{
        id: "t1",
        directory: "/p",
        name: "T1",
        order: 0,
        sessions: ["s1"],
      }],
    }),
    true,
  );

  const task = {
    id: "t1",
    directory: "/p",
    name: "T1",
    order: 0,
    sessions: ["s-root"],
  };
  const baseNode = (
    overrides: Partial<import("@otk/protocol").SessionHierarchyNode>,
  ): import("@otk/protocol").SessionHierarchyNode => ({
    familyID: "s-root",
    rootID: "s-root",
    anchorID: "s-root",
    projectDirectory: "/p",
    ancestry: "complete",
    mandatory: false,
    followParent: true,
    membership: {
      kind: "assigned",
      taskID: "t1",
      taskDirectory: "/p",
      rootID: "s-root",
    },
    taskID: "t1",
    ...overrides,
  });
  const assignedComplete = {
    sessionID: "s-helper",
    destination: {
      directory: "/p",
      task,
      hierarchy: baseNode({}),
    },
  };
  assertEquals(
    isProvenCachedSessionPreview(assignedComplete, "s-helper", false),
    true,
  );
  assertEquals(
    isProvenCachedSessionPreview(assignedComplete, "other", true),
    false,
  );
  assertEquals(
    isProvenCachedSessionPreview(
      {
        ...assignedComplete,
        destination: {
          ...assignedComplete.destination,
          hierarchy: baseNode({ ancestry: "unresolved" }),
        },
      },
      "s-helper",
      true,
    ),
    false,
  );
  const unassignedComplete = {
    sessionID: "s-legacy",
    destination: {
      directory: "/p",
      hierarchy: baseNode({
        familyID: "s-legacy",
        rootID: "s-legacy",
        anchorID: "s-legacy",
        ancestry: "complete",
        membership: { kind: "unassigned", rootID: "s-legacy" },
        taskID: undefined,
      }),
    },
  };
  assertEquals(
    isProvenCachedSessionPreview(unassignedComplete, "s-legacy", false),
    false,
  );
  assertEquals(
    isProvenCachedSessionPreview(unassignedComplete, "s-legacy", true),
    true,
  );
  const pendingIncomplete = {
    sessionID: "s-orphan",
    destination: {
      directory: "/p",
      hierarchy: baseNode({
        familyID: "s-missing",
        rootID: undefined,
        anchorID: "s-missing",
        ancestry: "unresolved",
        membership: { kind: "pending" },
        taskID: undefined,
      }),
    },
  };
  assertEquals(
    isProvenCachedSessionPreview(pendingIncomplete, "s-orphan", true),
    false,
  );
});

Deno.test("2.471: LocalCache loadRoster principal guard, hardened loadProject/deleteProject, updateProject serialization, and warmProjects memory hits", async () => {
  const base = createMemoryCacheStorage();
  const origin = "http://localhost:1599";
  let getGate: PromiseWithResolvers<void> | undefined;
  let delGate: PromiseWithResolvers<void> | undefined;
  let putGate: PromiseWithResolvers<void> | undefined;
  let projectGets = 0;
  const storage: LocalCacheStorage = {
    async get<T>(store: "sidebar" | "transcripts", key: readonly string[]) {
      if (store === "sidebar" && key[2] === "project") {
        projectGets++;
      }
      if (getGate) await getGate.promise;
      return await base.get<T>(store, key);
    },
    async put(
      store: "sidebar" | "transcripts",
      key: readonly string[],
      value: unknown,
    ) {
      if (putGate) await putGate.promise;
      return await base.put(store, key, value);
    },
    async del(store: "sidebar" | "transcripts", key: readonly string[]) {
      if (delGate) await delGate.promise;
      return await base.del(store, key);
    },
    listTranscriptMeta: base.listTranscriptMeta,
    listSessions: base.listSessions,
    putSessions: base.putSessions,
    listCatalogs: base.listCatalogs,
    close: base.close,
  };

  // Seed principal A roster and project.
  const seed = new LocalCache(origin, {
    storage: base,
    principalStore: fakePrincipalStore(),
    now: () => 10,
  });
  seed.setPrincipal("A");
  await seed.saveRoster({
    projects: [{ directory: "/p", added: true, inactive: false, lastVisit: 1 }],
    summaries: { "/p": summary("/p", 1) },
  });
  await seed.saveProject(
    patchCachedProject("/p", undefined, {
      tasks: [{
        id: "t1",
        directory: "/p",
        name: "One",
        order: 0,
        sessions: ["s1"],
      }],
      taskVersion: 1,
      tasksComplete: true,
    }),
  );

  // 1. loadRoster aborts cleanly on principal switch without mutating #roster.
  const cache = new LocalCache(origin, {
    storage,
    principalStore: fakePrincipalStore(),
    now: () => 20,
  });
  cache.setPrincipal("A");
  getGate = Promise.withResolvers<void>();
  const rosterRead = cache.loadRoster();
  cache.setPrincipal("B");
  getGate.resolve();
  getGate = undefined;
  assertEquals(await rosterRead, undefined);
  assertEquals(cache.roster, undefined);

  // 2. loadProject deduplicates concurrent IDB reads and does not overwrite fresher saveProject.
  cache.setPrincipal("A");
  projectGets = 0;
  getGate = Promise.withResolvers<void>();
  const r1 = cache.loadProject("/p");
  const r2 = cache.loadProject("/p");
  assertEquals(projectGets, 1);
  await cache.saveProject(
    patchCachedProject("/p", undefined, {
      tasks: [{
        id: "t2",
        directory: "/p",
        name: "Fresher",
        order: 0,
        sessions: ["s2"],
      }],
      taskVersion: 2,
      tasksComplete: true,
    }),
  );
  getGate.resolve();
  getGate = undefined;
  const [v1, v2] = await Promise.all([r1, r2]);
  assertEquals(v1?.tasks.map((t) => t.id), ["t2"]);
  assertEquals(v2?.tasks.map((t) => t.id), ["t2"]);
  assertEquals(cache.project("/p")?.tasks.map((t) => t.id), ["t2"]);

  // 3. deleteProject clears in-flight loadProject started BEFORE and DURING storage.del (no resurrection).
  const cacheDel = new LocalCache(origin, {
    storage,
    principalStore: fakePrincipalStore(),
    now: () => 30,
  });
  cacheDel.setPrincipal("A");
  getGate = Promise.withResolvers<void>();
  const loadBefore = cacheDel.loadProject("/p");
  delGate = Promise.withResolvers<void>();
  const deleting = cacheDel.deleteProject("/p");
  // Let deleteProject reach storage.del, then start another loadProject during del.
  await Promise.resolve();
  await Promise.resolve();
  const loadDuring = cacheDel.loadProject("/p");
  getGate.resolve();
  getGate = undefined;
  await Promise.all([loadBefore, loadDuring]);
  delGate.resolve();
  delGate = undefined;
  await deleting;
  assertEquals(cacheDel.project("/p"), undefined);
  assertEquals(await cacheDel.loadProject("/p"), undefined);

  // 4. updateProject serializes overlapping mutations preserving sibling fields,
  // and guards principal switch during saveProject.
  const cacheUpd = new LocalCache(origin, {
    storage,
    principalStore: fakePrincipalStore(),
    now: () => 40,
  });
  cacheUpd.setPrincipal("A");
  const u1 = cacheUpd.updateProject(
    "/u",
    (existing) =>
      patchCachedProject("/u", existing, {
        tasks: [{
          id: "t-u",
          directory: "/u",
          name: "U",
          order: 0,
          sessions: ["su"],
        }],
        taskVersion: 1,
        tasksComplete: true,
      }),
  );
  const u2 = cacheUpd.updateProject(
    "/u",
    (existing) =>
      patchCachedProject("/u", existing, {
        openedSessions: { su: 100 },
      }),
  );
  await Promise.all([u1, u2]);
  assertEquals(cacheUpd.project("/u")?.tasks.map((t) => t.id), ["t-u"]);
  assertEquals(cacheUpd.project("/u")?.openedSessions, { su: 100 });

  putGate = Promise.withResolvers<void>();
  const switchedWrite = cacheUpd.updateProject(
    "/u",
    (existing) =>
      patchCachedProject("/u", existing, {
        openedSessions: { su: 200 },
      }),
  );
  await Promise.resolve();
  await Promise.resolve();
  cacheUpd.setPrincipal("B");
  putGate.resolve();
  putGate = undefined;
  assertEquals(await switchedWrite, undefined);
  assertEquals(cacheUpd.project("/u"), undefined);

  // 5. warmProjects delivers already-in-memory projects to onProject.
  const cacheWarm = new LocalCache(origin, {
    storage: base,
    principalStore: fakePrincipalStore(),
    now: () => 50,
  });
  cacheWarm.setPrincipal("A");
  await cacheWarm.saveProject(
    patchCachedProject("/mem", undefined, {
      tasks: [{
        id: "tm",
        directory: "/mem",
        name: "Mem",
        order: 0,
        sessions: [],
      }],
      taskVersion: 1,
      tasksComplete: true,
    }),
  );
  const delivered: string[] = [];
  await cacheWarm.warmProjects(["/mem"], () => true, (project) => {
    delivered.push(project.directory);
  });
  assertEquals(delivered, ["/mem"]);
});

Deno.test("2.471: selectCachedSessionPreview resolves offline helpers without ?root=, worktree tasks via cachedDirectory, and legacy sessions while rejecting incomplete/placeholder hits", () => {
  const wtTask = {
    id: "t-wt",
    directory: "/wt",
    name: "Worktree Task",
    order: 0,
    sessions: ["ses-root"],
  };
  const project: CachedProject = {
    directory: "/repo",
    tasks: [wtTask],
    recentSessions: [],
    taskVersion: 2,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 100,
    sessionCount: 3,
    scopesKey: "/repo\0/wt",
    recentLimit: 10,
    savedAt: 1,
  };
  const facts = new Map([
    [
      "ses-helper",
      {
        id: "ses-helper",
        directory: "/wt",
        parentID: "ses-root",
        title: "Helper",
        time: { created: 2, updated: 2 },
      },
    ],
    [
      "ses-orphan",
      {
        id: "ses-orphan",
        directory: "/repo",
        parentID: "ses-missing",
        title: "Orphan",
        time: { created: 3, updated: 3 },
      },
    ],
    [
      "ses-legacy-old",
      {
        id: "ses-legacy-old",
        directory: "/repo",
        title: "Legacy Older Than Recent",
        time: { created: 1, updated: 1 },
      },
    ],
  ]);

  // 1. Offline helper without ?root= resolves through seeded openTasks root and carries cachedDirectory: "/repo".
  const helperPreview = selectCachedSessionPreview(
    [project],
    "ses-helper",
    [],
    undefined,
    (id) => facts.get(id),
  );
  assertEquals(helperPreview?.sessionID, "ses-helper");
  assertEquals(helperPreview?.cachedDirectory, "/repo");
  assertEquals(helperPreview?.destination.task?.id, "t-wt");
  assertEquals(helperPreview?.destination.hierarchy.ancestry, "complete");
  assertEquals(
    helperPreview?.destination.hierarchy.membership?.kind,
    "assigned",
  );

  // 2. Worktree extraTasks match canonical project via resolveDirectory.
  const emptyCanonical: CachedProject = {
    ...project,
    tasks: [],
    tasksComplete: false,
    taskVersion: -1,
  };
  const wtExtraPreview = selectCachedSessionPreview(
    [emptyCanonical],
    "ses-helper",
    [wtTask],
    undefined,
    (id) => facts.get(id),
    (dir) => (dir === "/wt" ? "/repo" : dir),
  );
  assertEquals(wtExtraPreview?.cachedDirectory, "/repo");
  assertEquals(wtExtraPreview?.destination.task?.id, "t-wt");

  // 3. Legacy taskless session older than recentSessions resolves as unassigned when task inventory exists.
  const legacyPreview = selectCachedSessionPreview(
    [project],
    "ses-legacy-old",
    [],
    undefined,
    (id) => facts.get(id),
  );
  assertEquals(legacyPreview?.sessionID, "ses-legacy-old");
  assertEquals(legacyPreview?.cachedDirectory, "/repo");
  assertEquals(legacyPreview?.destination.task, undefined);
  assertEquals(legacyPreview?.destination.hierarchy.ancestry, "complete");
  assertEquals(
    legacyPreview?.destination.hierarchy.membership?.kind,
    "unassigned",
  );

  // 4. Unresolved helper ancestry is rejected (never misclassified as Discovered).
  assertEquals(
    selectCachedSessionPreview(
      [project],
      "ses-orphan",
      [],
      undefined,
      (id) => facts.get(id),
    ),
    undefined,
  );

  // 5. Taskless placeholder project rejects unassigned session.
  const placeholder: CachedProject = {
    ...project,
    tasks: [],
    tasksComplete: false,
    taskVersion: -1,
    recentSessions: [{
      id: "ses-legacy-old",
      directory: "/repo",
      title: "Legacy Older Than Recent",
      timeCreated: 1,
    }],
  };
  assertEquals(
    selectCachedSessionPreview(
      [placeholder],
      "ses-legacy-old",
      [],
      undefined,
      (id) => facts.get(id),
    ),
    undefined,
  );
});
