// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  HydrationSettings,
  ProjectSummary,
  SessionListPage,
  SessionStructure,
  TaskRecord,
} from "@otk/protocol";
import {
  type CachedProject,
  createMemoryCacheStorage,
  LocalCache,
} from "../local-cache.ts";
import { isNonRetryableAuthFailure, RequestFailure } from "../failures.ts";
import {
  deliveredProjectTasks,
  type HydrationRpc,
  isProjectSessionsFresh,
  isProjectTasksFresh,
  MetadataHydrator,
  planNextHydrationStep,
  projectScopesKey,
  sessionsHydrationStamp,
  tasksAttemptStamp,
  taskSessionsStamp,
} from "../metadata-hydrator.ts";

const defaultSettings: HydrationSettings = {
  recentSessionsPerProject: 10,
  tasksPageSize: 50,
};

function summary(
  directory: string,
  overrides: Partial<ProjectSummary> = {},
): ProjectSummary {
  return {
    directory,
    status: "none",
    sessionCount: 5,
    unseenCount: 0,
    lastActivity: 1000,
    authority: "current",
    taskVersion: 1,
    ...overrides,
  };
}

function cachedProject(
  directory: string,
  overrides: Partial<CachedProject> = {},
): CachedProject {
  return {
    directory,
    tasks: [],
    recentSessions: [],
    taskVersion: 1,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 1000,
    sessionCount: 5,
    scopesKey: directory,
    recentLimit: 10,
    savedAt: 1,
    ...overrides,
  };
}

function fakePrincipalStore() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function listPage(items: SessionStructure[]): SessionListPage {
  return {
    items,
    older: null,
    load: {
      id: "load",
      scope: { kind: "project-sessions", directory: "/p", parentID: null },
      boundary: { kind: "page", limit: 10 },
      generation: "g",
      revision: 1,
      state: "complete",
    },
  };
}

Deno.test("freshness predicates cover all 9 Review Section 4 mutation edge cases without SHA-256", () => {
  const baseSummary = summary("/p", {
    taskVersion: 3,
    lastActivity: 500,
    sessionCount: 4,
    scopes: ["/p", "/p-wt"],
  });
  const baseCached = cachedProject("/p", {
    taskVersion: 3,
    lastActivity: 500,
    sessionCount: 4,
    scopesKey: projectScopesKey(baseSummary),
  });

  // Baseline fresh.
  assertEquals(
    isProjectTasksFresh(baseCached, baseSummary, defaultSettings),
    true,
  );
  assertEquals(
    isProjectSessionsFresh(baseCached, baseSummary, defaultSettings),
    true,
  );

  // 1-5. Task rename, reorder, create/delete, move, close/reopen all bump taskVersion:
  // tasks become stale while sessions remain fresh!
  const bumpedTask = { ...baseSummary, taskVersion: 4 };
  assertEquals(
    isProjectTasksFresh(baseCached, bumpedTask, defaultSettings),
    false,
  );
  assertEquals(
    isProjectSessionsFresh(baseCached, bumpedTask, defaultSettings),
    true,
  );

  // 6a. Session deletion decreasing lastActivity (<= bug would falsely return true!).
  const deletedNewest = { ...baseSummary, lastActivity: 400, sessionCount: 3 };
  assertEquals(
    isProjectSessionsFresh(baseCached, deletedNewest, defaultSettings),
    false,
  );

  // 6b. Non-newest session deletion keeping lastActivity identical but decreasing sessionCount.
  const deletedOlder = { ...baseSummary, lastActivity: 500, sessionCount: 3 };
  assertEquals(
    isProjectSessionsFresh(baseCached, deletedOlder, defaultSettings),
    false,
  );

  // 7. Worktree scope topology change invalidates sessions even if lastActivity/count match.
  const worktreeChanged = { ...baseSummary, scopes: ["/p", "/p-wt", "/p-wt2"] };
  assertEquals(
    isProjectSessionsFresh(baseCached, worktreeChanged, defaultSettings),
    false,
  );

  // 8. Hydration setting changes invalidate their matching half only.
  assertEquals(
    isProjectTasksFresh(baseCached, baseSummary, { tasksPageSize: 25 }),
    false,
  );
  assertEquals(
    isProjectSessionsFresh(baseCached, baseSummary, {
      recentSessionsPerProject: 20,
    }),
    false,
  );

  // A longer list, cached when the user opened the project, covers the need.
  assertEquals(
    isProjectSessionsFresh(
      { ...baseCached, recentLimit: 20 },
      baseSummary,
      defaultSettings,
    ),
    true,
  );

  // 9. JS null coercion guard: null lastActivity or sessionCount is NEVER fresh (0 <= n bug).
  assertEquals(
    isProjectSessionsFresh(
      cachedProject("/p", { lastActivity: 0, sessionCount: 0 }),
      summary("/p", { lastActivity: null, sessionCount: 0 }),
      defaultSettings,
    ),
    false,
  );
  assertEquals(
    isProjectSessionsFresh(
      cachedProject("/p", { lastActivity: 100, sessionCount: 0 }),
      summary("/p", { lastActivity: 100, sessionCount: null }),
      defaultSettings,
    ),
    false,
  );
  // Incomplete task pages are never fresh.
  assertEquals(
    isProjectTasksFresh(
      { ...baseCached, tasksComplete: false },
      baseSummary,
      defaultSettings,
    ),
    false,
  );
});

Deno.test("MetadataHydrator issues 0 RPCs when reload/restart shows unchanged taskVersion and session stamps", async () => {
  const storage = createMemoryCacheStorage();
  const principals = fakePrincipalStore();
  const cache1 = new LocalCache("http://localhost:1502", {
    storage,
    principalStore: principals,
    now: () => 10,
  });
  cache1.setPrincipal("alice");
  const sA = summary("/a", {
    taskVersion: 2,
    lastActivity: 900,
    sessionCount: 3,
  });
  const sB = summary("/b", {
    taskVersion: 1,
    lastActivity: 800,
    sessionCount: 2,
  });
  await cache1.saveProject(cachedProject("/a", {
    taskVersion: 2,
    lastActivity: 900,
    sessionCount: 3,
    taskSessions: { t1: [] },
  }));
  await cache1.saveProject(cachedProject("/b", {
    taskVersion: 1,
    lastActivity: 800,
    sessionCount: 2,
  }));

  // Simulate page reload with a fresh LocalCache + MetadataHydrator instance.
  const cache2 = new LocalCache("http://localhost:1502", {
    storage,
    principalStore: principals,
    now: () => 20,
  });
  await cache2.loadProject("/a");
  await cache2.loadProject("/b");

  const calls: string[] = [];
  const rpc: HydrationRpc = {
    taskSessions: (id) => {
      calls.push(`taskSessions:${id}`);
      return Promise.resolve([]);
    },
    projectSessions: (dir) => {
      calls.push(`projectSessions:${dir}`);
      return Promise.resolve(listPage([]));
    },
    projectTasks: (dir) => {
      calls.push(`projectTasks:${dir}`);
      return Promise.resolve([]);
    },
  };
  const hydrator = new MetadataHydrator({
    cache: cache2,
    rpc,
    settings: defaultSettings,
  });
  hydrator.sync({
    currentDirectory: "/a",
    summaries: { "/a": sA, "/b": sB },
    tasks: [{
      id: "t1",
      directory: "/a",
      name: "Open",
      order: 0,
      sessions: ["tstv1-1"],
    }],
  });
  await hydrator.drain();
  assertEquals(calls, []);
  hydrator.stop();
});

Deno.test("hydration waits for the active session, then reads only projects whose watermarks moved", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const options = { storage, principalStore, now: () => 1 };
  const before = new LocalCache("http://localhost:1502", options);
  before.setPrincipal("alice");
  for (const directory of ["/same", "/opened", "/moved"]) {
    await before.saveProject(cachedProject(directory, {
      recentLimit: directory === "/opened" ? 20 : 10,
    }));
  }
  // A page load: nothing is in memory yet.
  const calls: string[] = [];
  const hydrator = new MetadataHydrator({
    cache: new LocalCache("http://localhost:1502", options),
    settings: defaultSettings,
    foregroundBusy: true,
    rpc: {
      taskSessions: () => Promise.reject(new Error("unexpected")),
      projectSessions: (directory) => {
        calls.push(`sessions:${directory}`);
        return Promise.resolve(listPage([]));
      },
      projectTasks: (directory) => {
        calls.push(`tasks:${directory}`);
        return Promise.resolve([]);
      },
    },
  });
  try {
    hydrator.sync({
      summaries: {
        "/same": summary("/same"),
        "/opened": summary("/opened"),
        "/moved": summary("/moved", { lastActivity: 2000, sessionCount: 6 }),
      },
      tasks: [],
    });
    assertEquals(hydrator.inFlightKey, undefined);
    await hydrator.drain();
    assertEquals(calls, []);

    hydrator.setForegroundBusy(false);
    await hydrator.drain();
    assertEquals(calls, ["sessions:/moved"]);

    // Selecting another session pauses the next step, not the plan.
    hydrator.setForegroundBusy(true);
    hydrator.sync({
      summaries: { "/same": summary("/same", { taskVersion: 2 }) },
    });
    await hydrator.drain();
    assertEquals(calls, ["sessions:/moved"]);
    hydrator.setForegroundBusy(false);
    await hydrator.drain();
    assertEquals(calls, ["sessions:/moved", "tasks:/same"]);
  } finally {
    hydrator.stop();
  }
});

Deno.test("MetadataHydrator enforces single-concurrency D148 order, reprioritizes on project switch without duplication, and pages tasks", async () => {
  const storage = createMemoryCacheStorage();
  const cache = new LocalCache("http://localhost:1502", {
    storage,
    principalStore: fakePrincipalStore(),
    now: () => 100,
  });
  cache.setPrincipal("alice");

  // Verify pure priority order: current open task -> lightweight project task pages -> other recent sessions (lastActivity DESC).
  const summaries = {
    "/cur": summary("/cur", { taskVersion: 1, lastActivity: 100 }),
    "/hot": summary("/hot", { taskVersion: 1, lastActivity: 500 }),
    "/warm": summary("/warm", { taskVersion: 1, lastActivity: 300 }),
  };
  const tasks: TaskRecord[] = [
    {
      id: "t-closed",
      directory: "/cur",
      name: "Closed",
      order: 0,
      sessions: ["tstv1-c"],
      closed: true,
    },
    {
      id: "t-open",
      directory: "/cur",
      name: "Open",
      order: 1,
      sessions: ["tstv1-o"],
    },
    {
      id: "t-hot",
      directory: "/hot",
      name: "Hot task",
      order: 0,
      sessions: ["tstv1-h"],
    },
  ];
  assertEquals(
    planNextHydrationStep({
      currentDirectory: "/cur",
      summaries,
      tasks,
      cached: () => undefined,
      settings: { recentSessionsPerProject: 10, tasksPageSize: 2 },
    }),
    { kind: "task-sessions", directory: "/cur", taskID: "t-open" },
  );

  // Drive live single-concurrency queue with a gate on the first call to test project switch reprioritization.
  let active = 0;
  let maxActive = 0;
  const order: string[] = [];
  const firstStarted = Promise.withResolvers<void>();
  const firstGate = Promise.withResolvers<void>();
  const rpc: HydrationRpc = {
    async taskSessions(taskID) {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`taskSessions:${taskID}`);
      if (taskID === "t-open") {
        firstStarted.resolve();
        await firstGate.promise;
      }
      active--;
      return [{
        id: `tstv1-${taskID}`,
        directory: taskID === "t-hot" ? "/hot" : "/cur",
        title: taskID,
        timeCreated: 1,
      }];
    },
    projectSessions(directory, limit) {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`projectSessions:${directory}:${limit}`);
      active--;
      return Promise.resolve(listPage([{
        id: `tstv1-recent-${directory}`,
        directory,
        title: "Recent",
        timeCreated: 2,
      }]));
    },
    projectTasks(directory, cursor, limit) {
      active++;
      maxActive = Math.max(maxActive, active);
      order.push(`projectTasks:${directory}:${cursor ?? "start"}:${limit}`);
      active--;
      if (directory === "/hot" && cursor === undefined) {
        return Promise.resolve([
          { id: "h1", directory: "/hot", name: "H1", order: 0, sessions: [] },
          { id: "h2", directory: "/hot", name: "H2", order: 1, sessions: [] },
        ]);
      }
      if (directory === "/hot" && cursor === "1:h2") {
        return Promise.resolve([
          { id: "h3", directory: "/hot", name: "H3", order: 2, sessions: [] },
        ]);
      }
      return Promise.resolve([]);
    },
  };

  const hydrator = new MetadataHydrator({
    cache,
    rpc,
    settings: { recentSessionsPerProject: 10, tasksPageSize: 2 },
  });
  hydrator.sync({ currentDirectory: "/cur", summaries, tasks });
  await firstStarted.promise;
  assertEquals(hydrator.inFlightKey, "task-sessions:t-open");
  assertEquals(active, 1);

  // Switch current project to /hot while t-open is in flight:
  // does NOT start a second concurrent RPC or duplicate t-open; once t-open settles,
  // t-hot runs next before other projects' recent sessions!
  hydrator.setCurrentDirectory("/hot");
  assertEquals(hydrator.inFlightKey, "task-sessions:t-open");
  assertEquals(maxActive, 1);

  firstGate.resolve();
  await hydrator.drain();

  assertEquals(maxActive, 1);
  assertEquals(order, [
    "taskSessions:t-open",
    "taskSessions:t-hot",
    // Task pages: current project (/hot) first with 2-page cursor continuation, then /warm, then /cur
    "projectTasks:/hot:start:2",
    "projectTasks:/hot:1:h2:2",
    "projectTasks:/warm:start:2",
    "projectTasks:/cur:start:2",
    // Other projects' recent sessions ordered by lastActivity DESC (/warm=300 before /cur=100)
    "projectSessions:/warm:10",
    "projectSessions:/cur:10",
  ]);
  assertEquals(cache.project("/hot")?.tasks.map((t) => t.id), [
    "h1",
    "h2",
    "h3",
  ]);
  assertEquals(cache.project("/hot")?.tasksComplete, true);
  assertEquals(cache.project("/hot")?.tasksCursor, null);
  hydrator.stop();
});

function task(id: string, directory: string, order = 0): TaskRecord {
  return { id, directory, name: id, order, sessions: [] };
}

Deno.test("deliveredProjectTasks covers the snapshot view and untouched projects only", () => {
  const summaries = {
    "/view": summary("/view", { taskVersion: 3, scopes: ["/view", "/wt"] }),
    "/empty": summary("/empty", { taskVersion: 0 }),
    "/zero-with-task": summary("/zero-with-task", { taskVersion: 0 }),
    "/touched": summary("/touched", { taskVersion: 2 }),
    "/unversioned": summary("/unversioned", { taskVersion: undefined }),
  };
  const tasks = [
    task("v1", "/view"),
    task("w1", "/wt", 1),
    task("z1", "/zero-with-task"),
    task("t1", "/touched"),
  ];
  assertEquals(deliveredProjectTasks({ summaries, tasks, covered: "/view" }), [
    { directory: "/view", taskVersion: 3, tasks: [tasks[0], tasks[1]] },
    { directory: "/empty", taskVersion: 0, tasks: [] },
  ]);
  assertEquals(deliveredProjectTasks({ summaries, tasks }), [
    { directory: "/empty", taskVersion: 0, tasks: [] },
  ]);
});

Deno.test("MetadataHydrator sends no tasks.list for task lists an inbox snapshot delivered", async () => {
  const cache = new LocalCache("http://localhost:1503", {
    storage: createMemoryCacheStorage(),
    principalStore: fakePrincipalStore(),
    now: () => 10,
  });
  cache.setPrincipal("alice");
  const calls: string[] = [];
  const rpc: HydrationRpc = {
    taskSessions: (id) => {
      calls.push(`taskSessions:${id}`);
      return Promise.resolve([]);
    },
    projectSessions: (dir) => {
      calls.push(`projectSessions:${dir}`);
      return Promise.resolve(listPage([]));
    },
    projectTasks: (dir) => {
      calls.push(`projectTasks:${dir}`);
      return Promise.resolve([]);
    },
  };
  const hydrator = new MetadataHydrator({
    cache,
    rpc,
    settings: defaultSettings,
  });
  const summaries = {
    "/core": summary("/core", { taskVersion: 0 }),
    "/view": summary("/view", { taskVersion: 4 }),
  };
  const delivered = [task("v1", "/view")];
  hydrator.deliver(
    summaries,
    deliveredProjectTasks({ summaries, tasks: delivered, covered: "/view" }),
  );
  hydrator.sync({ summaries, tasks: delivered, currentDirectory: "/view" });
  await hydrator.drain();
  assertEquals(calls.filter((call) => call.startsWith("projectTasks")), []);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(cache.project("/view")?.tasks.map((t) => t.id), ["v1"]);
  assertEquals(cache.project("/view")?.tasksComplete, true);
  assertEquals(cache.project("/view")?.taskVersion, 4);
  assertEquals(cache.project("/core")?.tasks, []);
  assertEquals(cache.project("/core")?.tasksPageSize, 50);

  // A later task mutation is no longer covered by the delivered snapshot.
  hydrator.sync({
    summaries: { ...summaries, "/view": summary("/view", { taskVersion: 5 }) },
  });
  await hydrator.drain();
  assertEquals(calls.filter((call) => call.startsWith("projectTasks")), [
    "projectTasks:/view",
  ]);
  hydrator.stop();
});

Deno.test("sessionsHydrationStamp ignores churning counts while historyPending and restores full stamp once clear", () => {
  const s1 = summary("/other", { lastActivity: 100, sessionCount: 1 });
  const s2 = summary("/other", { lastActivity: 900, sessionCount: 20 });
  const sScope = summary("/other", {
    lastActivity: 900,
    sessionCount: 20,
    scopes: ["/other", "/other-wt"],
  });
  assertEquals(
    sessionsHydrationStamp(s1, defaultSettings, true),
    sessionsHydrationStamp(s2, defaultSettings, true),
  );
  assertEquals(
    sessionsHydrationStamp(s2, defaultSettings, true) !==
      sessionsHydrationStamp(sScope, defaultSettings, true),
    true,
  );
  assertEquals(
    sessionsHydrationStamp(s1, defaultSettings, false) !==
      sessionsHydrationStamp(s2, defaultSettings, false),
    true,
  );
  assertEquals(
    sessionsHydrationStamp(s2, defaultSettings, true) !==
      sessionsHydrationStamp(s2, defaultSettings, false),
    true,
  );
});

Deno.test("tasksAttemptStamp keys attempts by taskVersion, tasksPageSize, and cursor", () => {
  const v1 = summary("/p", { taskVersion: 1 });
  const v2 = summary("/p", { taskVersion: 2 });
  assertEquals(
    tasksAttemptStamp(v1, defaultSettings, undefined),
    JSON.stringify([1, 50, null]),
  );
  assertEquals(
    tasksAttemptStamp(v1, defaultSettings, "0:t1") !==
      tasksAttemptStamp(v1, defaultSettings, undefined),
    true,
  );
  assertEquals(
    tasksAttemptStamp(v1, defaultSettings, undefined) !==
      tasksAttemptStamp(v2, defaultSettings, undefined),
    true,
  );
  assertEquals(
    tasksAttemptStamp(v1, { tasksPageSize: 25 }, undefined) !==
      tasksAttemptStamp(v1, defaultSettings, undefined),
    true,
  );
});

Deno.test("MetadataHydrator hydrates other project sessions once while historyPending and reconciles once when cleared", async () => {
  const cache = new LocalCache("http://localhost:1504", {
    storage: createMemoryCacheStorage(),
    principalStore: fakePrincipalStore(),
    now: () => 10,
  });
  cache.setPrincipal("alice");
  cache.setHistoryPending(true);
  const calls: string[] = [];
  const rpc: HydrationRpc = {
    taskSessions: () => Promise.resolve([]),
    projectSessions: (dir) => {
      calls.push(`projectSessions:${dir}`);
      return Promise.resolve(listPage([]));
    },
    projectTasks: () => Promise.resolve([]),
  };
  const hydrator = new MetadataHydrator({
    cache,
    rpc,
    settings: defaultSettings,
    historyPending: true,
  });
  const baseCur = summary("/cur", {
    taskVersion: 0,
    lastActivity: 1000,
    sessionCount: 1,
  });
  const initialOther = summary("/other", {
    taskVersion: 0,
    lastActivity: 100,
    sessionCount: 1,
  });
  const initialSummaries = { "/cur": baseCur, "/other": initialOther };
  hydrator.deliver(
    initialSummaries,
    deliveredProjectTasks({
      summaries: initialSummaries,
      tasks: [],
      covered: "/cur",
    }),
  );
  // Simulate 20 incremental v2-historical-publication chunks updating sessionCount/lastActivity.
  for (let i = 1; i <= 20; i++) {
    const other = summary("/other", {
      taskVersion: 0,
      lastActivity: 100 + i * 10,
      sessionCount: i,
    });
    hydrator.sync({
      currentDirectory: "/cur",
      summaries: { "/cur": baseCur, "/other": other },
      tasks: [],
      historyPending: true,
    });
    await hydrator.drain();
  }
  assertEquals(calls, ["projectSessions:/other"]);

  // Transition historyPending -> false: cached stamp (110 / 1) differs from final (300 / 20),
  // so exactly 1 reconciliation sessions.list runs and then stops.
  cache.setHistoryPending(false);
  hydrator.setHistoryPending(false);
  await hydrator.drain();
  assertEquals(calls, ["projectSessions:/other", "projectSessions:/other"]);

  // Subsequent sync with unchanged final summary triggers 0 additional RPCs.
  hydrator.sync({
    currentDirectory: "/cur",
    summaries: {
      "/cur": baseCur,
      "/other": summary("/other", {
        taskVersion: 0,
        lastActivity: 300,
        sessionCount: 20,
      }),
    },
    tasks: [],
  });
  await hydrator.drain();
  assertEquals(calls, ["projectSessions:/other", "projectSessions:/other"]);
  hydrator.stop();
});

Deno.test("MetadataHydrator does not tight-loop on a rejecting tasks.list RPC", async () => {
  const cache = new LocalCache("http://localhost:1505", {
    storage: createMemoryCacheStorage(),
    principalStore: fakePrincipalStore(),
    now: () => 10,
  });
  cache.setPrincipal("alice");
  const calls: string[] = [];
  let failTasks = true;
  const rpc: HydrationRpc = {
    taskSessions: () => Promise.resolve([]),
    projectSessions: () => Promise.resolve(listPage([])),
    projectTasks: (dir) => {
      calls.push(`projectTasks:${dir}`);
      if (failTasks && calls.length < 10) {
        return Promise.reject(new Error("transient tasks.list failure"));
      }
      return Promise.resolve([]);
    },
  };
  const hydrator = new MetadataHydrator({
    cache,
    rpc,
    settings: defaultSettings,
  });
  const summaries = {
    "/cur": summary("/cur", { taskVersion: 1 }),
  };
  hydrator.sync({ currentDirectory: "/cur", summaries, tasks: [] });
  await hydrator.drain();
  assertEquals(calls, ["projectTasks:/cur"]);

  // Re-syncing the same taskVersion does not retry the failed call.
  hydrator.sync({ currentDirectory: "/cur", summaries, tasks: [] });
  await hydrator.drain();
  assertEquals(calls, ["projectTasks:/cur"]);

  // Bumping taskVersion allows a fresh attempt.
  failTasks = false;
  hydrator.sync({
    currentDirectory: "/cur",
    summaries: { "/cur": summary("/cur", { taskVersion: 2 }) },
    tasks: [],
  });
  await hydrator.drain();
  assertEquals(calls, ["projectTasks:/cur", "projectTasks:/cur"]);

  // reset() clears attempted tasks so a previously failed version can retry cleanly.
  failTasks = true;
  hydrator.sync({
    currentDirectory: "/cur",
    summaries: { "/cur": summary("/cur", { taskVersion: 3 }) },
    tasks: [],
  });
  await hydrator.drain();
  assertEquals(calls.length, 3);
  hydrator.reset();
  failTasks = false;
  hydrator.sync({
    currentDirectory: "/cur",
    summaries: { "/cur": summary("/cur", { taskVersion: 3 }) },
    tasks: [],
  });
  await hydrator.drain();
  assertEquals(calls.length, 4);
  hydrator.stop();
});

Deno.test("taskSessionsStamp keys attempts by task id and sessions list", () => {
  assertEquals(
    taskSessionsStamp({ id: "t1", sessions: ["s1", "s2"] }),
    JSON.stringify(["t1", "s1", "s2"]),
  );
  assertEquals(
    taskSessionsStamp({ id: "t1", sessions: ["s1"] }) !==
      taskSessionsStamp({ id: "t1", sessions: ["s1", "s2"] }),
    true,
  );
  assertEquals(
    taskSessionsStamp({ id: "t1", sessions: ["s1"] }) !==
      taskSessionsStamp({ id: "t2", sessions: ["s1"] }),
    true,
  );
});

Deno.test("MetadataHydrator does not tight-loop on a rejecting tasks.sessionsList RPC and retries on sessions change or reset", async () => {
  const cache = new LocalCache("http://localhost:1506", {
    storage: createMemoryCacheStorage(),
    principalStore: fakePrincipalStore(),
    now: () => 10,
  });
  cache.setPrincipal("alice");
  const calls: string[] = [];
  const delivered: string[] = [];
  let failTaskSessions = true;
  const rpc: HydrationRpc = {
    taskSessions: (id) => {
      calls.push(`taskSessions:${id}`);
      if (failTaskSessions && calls.length < 10) {
        return Promise.reject(
          new Error(
            "Session tstv1-bad belongs to unavailable instance p-dead",
          ),
        );
      }
      return Promise.resolve([{
        id: `tstv1-${id}-${calls.length}`,
        directory: "/cur",
        title: `Loaded ${id}`,
        timeCreated: 1,
      }]);
    },
    projectSessions: () => Promise.resolve(listPage([])),
    projectTasks: () => Promise.resolve([]),
  };
  const hydrator = new MetadataHydrator({
    cache,
    rpc,
    settings: defaultSettings,
    onTaskSessions: (_dir, taskID, sessions) => {
      delivered.push(`${taskID}:${sessions[0]?.id ?? "none"}`);
    },
  });
  const summaries = {
    "/cur": summary("/cur", { taskVersion: 0 }),
  };
  const t1Initial: TaskRecord = {
    id: "t1",
    directory: "/cur",
    name: "Task 1",
    order: 0,
    sessions: ["tstv1-bad"],
  };
  hydrator.sync({ currentDirectory: "/cur", summaries, tasks: [t1Initial] });
  await hydrator.drain();
  assertEquals(calls, ["taskSessions:t1"]);
  assertEquals(delivered, []);

  // Re-syncing the same task sessions list does not retry the failed call.
  hydrator.sync({ currentDirectory: "/cur", summaries, tasks: [t1Initial] });
  await hydrator.drain();
  assertEquals(calls, ["taskSessions:t1"]);

  // Changing task.sessions allows a fresh attempt and delivers the result.
  failTaskSessions = false;
  const t1Expanded: TaskRecord = {
    ...t1Initial,
    sessions: ["tstv1-bad", "tstv1-ok"],
  };
  hydrator.sync({ currentDirectory: "/cur", summaries, tasks: [t1Expanded] });
  await hydrator.drain();
  assertEquals(calls, ["taskSessions:t1", "taskSessions:t1"]);
  assertEquals(delivered, ["t1:tstv1-t1-2"]);

  // Further changing task.sessions after a successful hydration re-hydrates once.
  const t1Trimmed: TaskRecord = {
    ...t1Initial,
    sessions: ["tstv1-ok"],
  };
  hydrator.sync({ currentDirectory: "/cur", summaries, tasks: [t1Trimmed] });
  await hydrator.drain();
  assertEquals(calls, [
    "taskSessions:t1",
    "taskSessions:t1",
    "taskSessions:t1",
  ]);
  assertEquals(delivered, ["t1:tstv1-t1-2", "t1:tstv1-t1-3"]);

  // reset() clears attempted task sessions so a previously failed task retries cleanly.
  failTaskSessions = true;
  const t2: TaskRecord = {
    id: "t2",
    directory: "/cur",
    name: "Task 2",
    order: 1,
    sessions: ["tstv1-unavail"],
  };
  hydrator.sync({
    currentDirectory: "/cur",
    summaries,
    tasks: [t1Trimmed, t2],
  });
  await hydrator.drain();
  assertEquals(calls.filter((c) => c === "taskSessions:t2"), [
    "taskSessions:t2",
  ]);

  hydrator.reset();
  failTaskSessions = false;
  hydrator.sync({
    currentDirectory: "/cur",
    summaries,
    tasks: [t1Trimmed, t2],
  });
  await hydrator.drain();
  assertEquals(calls.filter((c) => c === "taskSessions:t2"), [
    "taskSessions:t2",
    "taskSessions:t2",
  ]);
  assertEquals(delivered.at(-1), "t2:tstv1-t2-5");
  hydrator.stop();
});

Deno.test("MetadataHydrator stops project-sessions hydration on non-retryable provider-auth failure until reset", async () => {
  assertEquals(
    isNonRetryableAuthFailure(
      new RequestFailure({
        code: "provider-auth",
        retry: "none",
        diagnosticID: "d1",
      }),
    ),
    true,
  );
  assertEquals(
    isNonRetryableAuthFailure(
      new RequestFailure({
        code: "provider-auth",
        retry: "new-intent",
        diagnosticID: "d2",
      }),
    ),
    false,
  );
  assertEquals(isNonRetryableAuthFailure(new Error("plain")), false);
  const cache = new LocalCache("http://localhost:1507", {
    storage: createMemoryCacheStorage(),
    principalStore: fakePrincipalStore(),
    now: () => 10,
  });
  cache.setPrincipal("alice");
  const calls: string[] = [];
  let signedOut = true;
  const rpc: HydrationRpc = {
    taskSessions: () => Promise.resolve([]),
    projectSessions: (dir) => {
      calls.push(`projectSessions:${dir}`);
      if (signedOut) {
        return Promise.reject(
          new RequestFailure({
            code: "provider-auth",
            retry: "none",
            diagnosticID: `auth-${calls.length}`,
            facts: { reason: "Sign in to provider in Settings > Providers" },
          }),
        );
      }
      return Promise.resolve(listPage([]));
    },
    projectTasks: () => Promise.resolve([]),
  };
  const hydrator = new MetadataHydrator({
    cache,
    rpc,
    settings: defaultSettings,
  });
  const summaries = {
    "/cur": summary("/cur", { taskVersion: 0, lastActivity: 300 }),
    "/p1": summary("/p1", {
      taskVersion: 0,
      lastActivity: 200,
      sessionCount: 1,
    }),
    "/p2": summary("/p2", {
      taskVersion: 0,
      lastActivity: 100,
      sessionCount: 1,
    }),
  };
  hydrator.sync({ currentDirectory: "/cur", summaries, tasks: [] });
  await hydrator.drain();
  // First project hits non-retryable provider-auth; remaining projects are not hammered.
  assertEquals(calls, ["projectSessions:/p1"]);

  // Updating summary stamps while auth is still blocked does not re-fire sessions.list.
  hydrator.sync({
    currentDirectory: "/cur",
    summaries: {
      ...summaries,
      "/p1": summary("/p1", {
        taskVersion: 0,
        lastActivity: 250,
        sessionCount: 2,
      }),
    },
    tasks: [],
  });
  await hydrator.drain();
  assertEquals(calls, ["projectSessions:/p1"]);

  // After reset (reconnect / sign-in recovery), hydration resumes cleanly.
  signedOut = false;
  hydrator.reset();
  hydrator.sync({ currentDirectory: "/cur", summaries, tasks: [] });
  await hydrator.drain();
  assertEquals(calls, [
    "projectSessions:/p1",
    "projectSessions:/p1",
    "projectSessions:/p2",
  ]);
  hydrator.stop();
});

Deno.test("planNextHydrationStep schedules lightweight project-tasks before heavy project-sessions while skipping delivered taskVersion=0 projects", () => {
  const summaries = {
    "/cur": summary("/cur", { taskVersion: 2, lastActivity: 100 }),
    "/empty": summary("/empty", { taskVersion: 0, lastActivity: 900 }),
    "/cold-a": summary("/cold-a", { taskVersion: 3, lastActivity: 500 }),
    "/cold-b": summary("/cold-b", { taskVersion: 1, lastActivity: 200 }),
  };
  const delivered = new Map(
    deliveredProjectTasks({ summaries, tasks: [], covered: "/cur" }).map((
      entry,
    ) => [entry.directory, entry.taskVersion]),
  );
  // /cur is covered and /empty has taskVersion=0, so /cold-a project-tasks must
  // schedule ahead of /empty or /cold-a project-sessions.
  assertEquals(
    planNextHydrationStep({
      currentDirectory: "/cur",
      summaries,
      tasks: [],
      cached: () => undefined,
      settings: defaultSettings,
      deliveredTaskVersion: (dir) => delivered.get(dir),
    }),
    {
      kind: "project-tasks",
      directory: "/cold-a",
      cursor: undefined,
      limit: 50,
    },
  );
  // Once /cold-a and /cold-b tasks are fresh, project-sessions resumes by lastActivity DESC.
  const tasksCached = (dir: string) =>
    dir === "/cold-a" || dir === "/cold-b"
      ? cachedProject(dir, {
        taskVersion: summaries[dir].taskVersion ?? 0,
        lastActivity: 0,
        sessionCount: 0,
      })
      : undefined;
  assertEquals(
    planNextHydrationStep({
      currentDirectory: "/cur",
      summaries,
      tasks: [],
      cached: tasksCached,
      settings: defaultSettings,
      deliveredTaskVersion: (dir) => delivered.get(dir),
    }),
    {
      kind: "project-sessions",
      directory: "/empty",
      limit: 10,
    },
  );
});

Deno.test("2.471: MetadataHydrator commits via updateProject without clobbering sibling fields, respects delivered/taskVersion drift, and resets completely across principal switches", async () => {
  const storage = createMemoryCacheStorage();
  const cache = new LocalCache("http://localhost:1598", {
    storage,
    principalStore: fakePrincipalStore(),
    now: () => 100,
  });
  cache.setPrincipal("A");

  // 1. Slow partial project-tasks RPC neither clobbers sibling openedSessions nor overwrites
  // fresher deliver() (tasksComplete: true) or advances across summary.taskVersion drift.
  let tasksGate: PromiseWithResolvers<TaskRecord[]> | undefined = Promise
    .withResolvers<TaskRecord[]>();
  let tasksStarted = Promise.withResolvers<void>();
  const deliveredCallbacks: string[] = [];
  const rpcCalls: string[] = [];
  let sessionsRejectGate: PromiseWithResolvers<SessionListPage> | undefined;
  const sessionsStarted = Promise.withResolvers<void>();
  const rpc: HydrationRpc = {
    taskSessions: () => Promise.resolve([]),
    projectSessions: (dir, _limit, signal) => {
      rpcCalls.push(`projectSessions:${dir}`);
      if (sessionsRejectGate) {
        const gate = sessionsRejectGate;
        sessionsRejectGate = undefined;
        sessionsStarted?.resolve();
        return new Promise<SessionListPage>((resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(
              new RequestFailure({
                code: "provider-auth",
                retry: "none",
                diagnosticID: "stale-auth",
              }),
            );
          }, { once: true });
          gate.promise.then(resolve, reject);
        });
      }
      return Promise.resolve(listPage([]));
    },
    projectTasks: (dir) => {
      rpcCalls.push(`projectTasks:${dir}`);
      if (tasksGate) {
        const gate = tasksGate;
        tasksGate = undefined;
        tasksStarted.resolve();
        return gate.promise;
      }
      return Promise.resolve([]);
    },
  };
  const hydrator = new MetadataHydrator({
    cache,
    rpc,
    settings: { recentSessionsPerProject: 10, tasksPageSize: 2 },
    onProjectTasks: (dir, tasks) => {
      deliveredCallbacks.push(`${dir}:${tasks.map((t) => t.id).join(",")}`);
    },
  });
  const s1 = summary("/p", {
    taskVersion: 1,
    lastActivity: 100,
    sessionCount: 1,
  });
  const tLive: TaskRecord = {
    id: "t-live",
    directory: "/p",
    name: "Live",
    order: 0,
    sessions: ["s-live"],
  };
  const tStale: TaskRecord = {
    id: "t-stale",
    directory: "/p",
    name: "Stale",
    order: 0,
    sessions: ["s-stale"],
  };
  const firstTasksGate = tasksGate;
  hydrator.sync({
    currentDirectory: "/p",
    summaries: { "/p": s1 },
    tasks: [],
  });
  await tasksStarted.promise;
  // Concurrent sibling openedSessions write + fresher delivered snapshot arrive while tasks.list is in flight.
  await cache.updateProject(
    "/p",
    (existing) =>
      existing
        ? { ...existing, openedSessions: { "s-live": 50 } }
        : cachedProject("/p", {
          tasks: [],
          taskVersion: -1,
          tasksComplete: false,
          openedSessions: { "s-live": 50 },
        }),
  );
  hydrator.deliver({ "/p": s1 }, [{
    directory: "/p",
    taskVersion: 1,
    tasks: [tLive],
  }]);
  firstTasksGate.resolve([tStale, { ...tStale, id: "t-stale-2", order: 1 }]);
  await hydrator.drain();
  // Sibling openedSessions AND fresher delivered task survive; stale partial RPC did not fire callback.
  assertEquals(cache.project("/p")?.openedSessions, { "s-live": 50 });
  assertEquals(cache.project("/p")?.tasks.map((t) => t.id), ["t-live"]);
  assertEquals(cache.project("/p")?.tasksComplete, true);
  assertEquals(deliveredCallbacks, []);

  // 2. taskVersion drift during in-flight project-tasks RPC aborts commit.
  const driftGate = Promise.withResolvers<TaskRecord[]>();
  tasksGate = driftGate;
  tasksStarted = Promise.withResolvers<void>();
  const s2 = summary("/q", { taskVersion: 1 });
  hydrator.sync({
    currentDirectory: "/q",
    summaries: { "/q": s2 },
    tasks: [],
  });
  await tasksStarted.promise;
  hydrator.sync({
    currentDirectory: "/q",
    summaries: { "/q": summary("/q", { taskVersion: 2 }) },
    tasks: [],
  });
  driftGate.resolve([tStale]);
  await hydrator.drain();
  assertEquals(cache.project("/q")?.tasks, []);
  assertEquals(cache.project("/q")?.taskVersion, 2);

  // 3. cache.setPrincipal("B"); hydrator.reset(); hydrator.setSettings(...)
  // issues ZERO RPCs and ZERO writes before principal B calls sync().
  rpcCalls.length = 0;
  cache.setPrincipal("B");
  hydrator.reset();
  hydrator.setSettings({ recentSessionsPerProject: 20, tasksPageSize: 50 });
  await hydrator.drain();
  assertEquals(rpcCalls, []);
  assertEquals(cache.loadedProjects(), []);

  // 4. Principal switch + reset() during in-flight project-sessions RPC aborts old controller
  // and an old-principal auth rejection NEVER sets #authBlockedSessions for principal C.
  sessionsRejectGate = Promise.withResolvers<SessionListPage>();
  const bSummaries = {
    "/curB": summary("/curB", { taskVersion: 0 }),
    "/otherB": summary("/otherB", {
      taskVersion: 0,
      lastActivity: 500,
      sessionCount: 2,
    }),
  };
  hydrator.deliver(
    bSummaries,
    deliveredProjectTasks({
      summaries: bSummaries,
      tasks: [],
      covered: "/curB",
    }),
  );
  hydrator.sync({
    currentDirectory: "/curB",
    summaries: bSummaries,
    tasks: [],
  });
  await sessionsStarted.promise;
  cache.setPrincipal("C");
  hydrator.reset();
  await Promise.resolve();
  await Promise.resolve();
  // Now principal C syncs and MUST be able to hydrate project-sessions (not auth-blocked!).
  rpcCalls.length = 0;
  const cSummaries = {
    "/curC": summary("/curC", { taskVersion: 0 }),
    "/otherC": summary("/otherC", {
      taskVersion: 0,
      lastActivity: 500,
      sessionCount: 2,
    }),
  };
  hydrator.deliver(
    cSummaries,
    deliveredProjectTasks({
      summaries: cSummaries,
      tasks: [],
      covered: "/curC",
    }),
  );
  hydrator.sync({
    currentDirectory: "/curC",
    summaries: cSummaries,
    tasks: [],
  });
  await hydrator.drain();
  assertEquals(
    rpcCalls.includes("projectSessions:/otherC"),
    true,
  );
  hydrator.stop();
});
