// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  Message,
  ProjectSummary,
  ServerFrame,
  SessionListPage,
  TaskDestination,
  TaskRecord,
} from "@otk/protocol";
import {
  type CachedProject,
  createMemoryCacheStorage,
  LocalCache,
  type LocalCacheStorage,
  patchCachedProject,
} from "../local-cache.ts";
import {
  canPersistProjectOpenedSessions,
  createServerResources,
  resolveSnapshotDeliveredDirectory,
  selectEagerCacheDirectories,
  shouldApplyCachedProject,
} from "../server-resources.ts";
import { createIndex } from "../index.ts";
import { createState } from "../state.ts";
import { SidecarConnection } from "../connection.ts";
import type { ClientSidecars, SidecarState } from "../sidecars.ts";
import { createSession } from "../session.ts";
import { createShellNavigation } from "../shell-navigation.ts";
import { createDrafts } from "../drafts.ts";
import { createInputGuard } from "../input-guard.ts";
import { createSessionActions } from "../session-actions.ts";
import { createCurrentClient } from "../current.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";

function fakePrincipalStore(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function cachedMsg(id: string, text: string, sessionID: string): Message {
  return {
    id,
    sessionID,
    role: "assistant",
    time: { created: 1, completed: 2 },
    parts: [{ id: `${id}-p`, type: "text", text }],
  } as unknown as Message;
}

function summary(
  directory: string,
  overrides: Partial<ProjectSummary> = {},
): ProjectSummary {
  return {
    directory,
    status: "none",
    sessionCount: 2,
    unseenCount: 0,
    lastActivity: 100,
    authority: "current",
    taskVersion: 1,
    hasSessions: true,
    ...overrides,
  };
}

function welcomeFrame(principal: string): ServerFrame {
  return {
    t: "welcome",
    protocol: 34,
    messages: fixtureMessagePolicy,
    requests: { ...fixtureRequests(), principal },
    sidecar: {
      version: "test",
      build: "test",
      instance: "test",
      harness: { kind: "test", version: "test", url: "" },
    },
  };
}

async function flush(turns = 16) {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function createOfflineFixture(options: {
  storage: LocalCacheStorage;
  principalStore: ReturnType<typeof fakePrincipalStore>;
  initialHash?: string;
  connected?: boolean;
}) {
  const calls: [string, string, unknown][] = [];
  const store = createState<{ list: SidecarState[] }>({
    list: [{
      id: "local",
      baseUrl: "http://127.0.0.1:1502",
      label: "This server",
      status: options.connected ? "connected" : "connecting",
      harness: options.connected ? "connected" : "connecting",
      capabilities: ["history", "models"],
      connectionVersion: options.connected ? 1 : 0,
    }],
  });
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  connection.rpc.call = ((
    method: string,
    params: unknown,
  ) => {
    calls.push(["local", method, params]);
    if (
      method === "sessions.list" || method === "tasks.destination" ||
      method === "navigation.default" || method === "tasks.list"
    ) {
      return new Promise<
        SessionListPage | TaskDestination | null | TaskRecord[]
      >(() => {});
    }
    return Promise.resolve(undefined);
  }) as SidecarConnection["rpc"]["call"];
  connection.send = () => {};

  const index = createIndex();
  let receive!: (id: string, frame: ServerFrame) => boolean | void;
  const sidecars: ClientSidecars = {
    state: store.state,
    subscribe: store.subscribe,
    connection: () => connection,
    start() {},
    stop() {},
    add: () => Promise.resolve("added"),
    remove() {},
  };
  const resources = createServerResources({
    index,
    localCacheOptions: () => ({
      storage: options.storage,
      principalStore: options.principalStore,
      now: () => 500,
    }),
    sidecars(listener) {
      receive = listener;
      return sidecars;
    },
  });
  const session = createSession(
    () => connection,
    (id, sessionID) => resources.entry(id, sessionID),
    undefined,
    undefined,
    true,
    (id) => resources.indexChanges(id),
    undefined,
    (id) => resources.inbox(id).entities,
    undefined,
    undefined,
    undefined,
    (id) => resources.localCache?.(id),
  );
  resources.observe({
    frame(id, frame, accepted) {
      if (accepted) session.receive(id, frame);
    },
  });
  const drafts = createDrafts();
  const current = createCurrentClient(
    () => session.state.selection,
    () => connection,
  );
  const actions = createSessionActions({ resources, session, current });
  const guard = createInputGuard({
    drafts,
    key: actions.key,
    confirm: () => true,
  });
  const location = {
    hash: options.initialHash ?? "",
    search: "",
    pathname: "/",
  };
  const history = {
    state: null as unknown,
    pushState(state: unknown, _title: string, url?: string | URL | null) {
      history.state = state;
      if (typeof url === "string") location.hash = url;
    },
    replaceState(state: unknown, _title: string, url?: string | URL | null) {
      history.state = state;
      if (typeof url === "string") location.hash = url;
    },
    go() {},
  };
  const navigation = createShellNavigation({
    resources,
    actions,
    guard,
    drafts,
    session,
    presence: () => ({ focused: true, visible: true }),
    confirm: () => true,
    forkReplyTime: () => "now",
    environment: {
      location,
      history,
      listen: () => () => {},
    },
  });

  return {
    resources,
    session,
    navigation,
    store,
    connection,
    calls,
    location,
    receive: (frame: ServerFrame) => receive("local", frame),
    stop() {
      navigation.stop();
      session.stop();
      resources.stop();
    },
  };
}

Deno.test("2.471: pure server-resources helpers (resolveSnapshotDeliveredDirectory, canPersistProjectOpenedSessions, shouldApplyCachedProject, selectEagerCacheDirectories)", () => {
  assertEquals(
    resolveSnapshotDeliveredDirectory({
      taskDirectory: null,
      epoch: 5,
      viewDirectoryEpoch: 5,
      viewDirectory: "/p",
    }),
    undefined,
  );
  assertEquals(
    resolveSnapshotDeliveredDirectory({
      taskDirectory: "/repo",
      epoch: 5,
      viewDirectoryEpoch: 5,
      viewDirectory: "/wt",
    }),
    "/repo",
  );
  assertEquals(
    resolveSnapshotDeliveredDirectory({
      taskDirectory: "/repo",
      epoch: 4,
      viewDirectoryEpoch: 5,
      viewDirectory: "/repo",
    }),
    undefined,
  );
  assertEquals(
    resolveSnapshotDeliveredDirectory({
      taskDirectory: undefined,
      epoch: 5,
      viewDirectoryEpoch: 5,
      viewDirectory: "/p",
    }),
    "/p",
  );

  assertEquals(
    canPersistProjectOpenedSessions({ ready: true, hasLiveScope: true }),
    true,
  );
  assertEquals(
    canPersistProjectOpenedSessions({ ready: true, hasLiveScope: false }),
    false,
  );
  assertEquals(
    canPersistProjectOpenedSessions({ ready: false, hasLiveScope: true }),
    false,
  );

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
  const withTasks: CachedProject = {
    ...placeholder,
    tasks: [{
      id: "t1",
      directory: "/p",
      name: "One",
      order: 0,
      sessions: ["s1"],
    }],
    taskVersion: 1,
    tasksComplete: true,
  };
  assertEquals(
    shouldApplyCachedProject(undefined, new Set(), new Set()),
    false,
  );
  assertEquals(
    shouldApplyCachedProject(placeholder, new Set(), new Set()),
    true,
  );
  assertEquals(
    shouldApplyCachedProject(placeholder, new Set(["/p"]), new Set()),
    false,
  );
  assertEquals(
    shouldApplyCachedProject(withTasks, new Set(["/p"]), new Set()),
    true,
  );
  assertEquals(
    shouldApplyCachedProject(withTasks, new Set(["/p"]), new Set(["/p"])),
    false,
  );

  // selectEagerCacheDirectories consults sessionDirectory when projectLocations points elsewhere.
  const eager = selectEagerCacheDirectories({
    sidecarId: "local",
    roster: {
      projects: [
        { directory: "/p1", added: true, inactive: false, lastVisit: 10 },
        { directory: "/p2", added: true, inactive: false, lastVisit: 50 },
      ],
      summaries: { "/p1": summary("/p1"), "/p2": summary("/p2") },
      projectLocations: [
        { sidecarId: "local", directory: "/p2", sessionID: "tstv1-other" },
      ],
    },
    hash: "#/local/tstv1-target",
    sessionDirectory: (id) => (id === "tstv1-target" ? "/p1" : undefined),
  });
  assertEquals(eager, ["/p1"]);
});

Deno.test("2.471: direct #/local/<sessionID> offline reload outside projectLocations restores sidebar, tasks, opened tabs/crumbs, and transcript", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore({
    "otk.cache.principal.v1:http://127.0.0.1:1502": "alice",
  });
  const seed = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  const taskAlpha: TaskRecord = {
    id: "t-alpha",
    directory: "/proj",
    name: "Alpha",
    order: 0,
    sessions: ["tstv1-a1", "tstv1-a2"],
  };
  const taskBeta: TaskRecord = {
    id: "t-beta",
    directory: "/proj",
    name: "Beta",
    order: 1,
    sessions: ["tstv1-b1"],
  };
  await seed.saveRoster({
    projects: [{
      directory: "/proj",
      added: true,
      inactive: false,
      lastVisit: 100,
    }],
    summaries: { "/proj": summary("/proj", { taskVersion: 2 }) },
    projectOrder: {
      t: "projects.order",
      revision: 1,
      projects: [{ id: "p-proj", directories: ["/proj"] }],
    },
    programs: {
      t: "programs",
      revision: 1,
      auto: false,
      programs: [],
      members: {},
    },
    // projectLocations remembers tstv1-b1, NOT tstv1-a2!
    projectLocations: [{
      sidecarId: "local",
      directory: "/proj",
      sessionID: "tstv1-b1",
    }],
  });
  await seed.saveProject(
    patchCachedProject("/proj", undefined, {
      tasks: [taskAlpha, taskBeta],
      recentSessions: [
        {
          id: "tstv1-a1",
          directory: "/proj",
          title: "Alpha One",
          timeCreated: 1,
        },
        {
          id: "tstv1-a2",
          directory: "/proj",
          title: "Alpha Two",
          timeCreated: 2,
        },
        {
          id: "tstv1-b1",
          directory: "/proj",
          title: "Beta One",
          timeCreated: 3,
        },
      ],
      openedSessions: { "tstv1-a1": 10, "tstv1-a2": 20 },
      taskVersion: 2,
      tasksPageSize: 50,
      tasksComplete: true,
    }),
  );
  await seed.saveSessions([
    {
      id: "tstv1-a1",
      directory: "/proj",
      title: "Alpha One",
      time: { created: 1, updated: 1 },
    },
    {
      id: "tstv1-a2",
      directory: "/proj",
      title: "Alpha Two",
      time: { created: 2, updated: 2 },
    },
  ]);
  await seed.saveTranscript("tstv1-a2", [
    cachedMsg("m1", "Cached Alpha Two reply", "tstv1-a2"),
  ], {
    info: {
      id: "tstv1-a2",
      projectID: "p",
      directory: "/proj",
      title: "Alpha Two",
      archived: false,
      time: { created: 2, updated: 2 },
    },
  });

  const fx = createOfflineFixture({
    storage,
    principalStore,
    initialHash: "#/local/tstv1-a2",
    connected: false,
  });
  try {
    fx.navigation.start();
    await flush();

    // Sidebar projects restored
    assertEquals(
      fx.resources.projects(1000).map((row) => row.directory),
      ["/proj"],
    );
    // Task strip has both tasks, with owning taskAlpha selected
    const projectSel = { sidecarId: "local", directory: "/proj" };
    assertEquals(
      fx.resources.inbox("local").projectTasks("/proj")?.map((t) => t.id),
      ["t-alpha", "t-beta"],
    );
    const follow = fx.navigation.taskNavigation.follow();
    assertEquals(follow?.kind, "task");
    if (follow?.kind === "task") {
      assertEquals(follow.taskID, "t-alpha");
      assertEquals(follow.member, "tstv1-a2");
    }
    // Opened session tabs/crumbs restored for BOTH tstv1-a1 and tstv1-a2
    const navView = fx.navigation.taskNavigation.current([]);
    assertEquals(
      navView.crumbs.map((c) => [c.key, c.current]),
      [["tstv1-a1", false], ["tstv1-a2", true]],
    );
    // Cached transcript restored
    assertEquals(
      fx.session.state.content.messages.map((m) => m.id),
      ["m1"],
    );
    assertEquals(
      fx.resources.tabs(projectSel).tabs().map((t) => t.id),
      ["t-alpha", "t-beta"],
    );
  } finally {
    fx.stop();
  }
});

Deno.test("2.471: offline reload with absent cache.roster (including worktree task via cachedDirectory) restores without stalling", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore({
    "otk.cache.principal.v1:http://127.0.0.1:1502": "alice",
  });
  const seed = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  // Intentionally DO NOT save roster! Only project + session + transcript exist.
  const wtTask: TaskRecord = {
    id: "t-wt",
    directory: "/wt",
    name: "Worktree Feature",
    order: 0,
    sessions: ["tstv1-wt"],
  };
  await seed.saveProject(
    patchCachedProject("/repo", undefined, {
      tasks: [wtTask],
      recentSessions: [{
        id: "tstv1-wt",
        directory: "/wt",
        title: "WT Session",
        timeCreated: 1,
      }],
      openedSessions: { "tstv1-wt": 10 },
      taskVersion: 1,
      tasksPageSize: 50,
      tasksComplete: true,
      scopesKey: "/repo\0/wt",
    }),
  );
  await seed.saveSessions([{
    id: "tstv1-wt",
    directory: "/repo",
    title: "WT Session",
    time: { created: 1, updated: 1 },
  }]);
  await seed.saveTranscript("tstv1-wt", [
    cachedMsg("m-wt", "Worktree cached reply", "tstv1-wt"),
  ], {
    info: {
      id: "tstv1-wt",
      projectID: "p",
      directory: "/repo",
      title: "WT Session",
      archived: false,
      time: { created: 1, updated: 1 },
    },
  });

  const fx = createOfflineFixture({
    storage,
    principalStore,
    initialHash: "#/local/tstv1-wt",
    connected: false,
  });
  try {
    fx.navigation.start();
    await flush();
    const follow = fx.navigation.taskNavigation.follow();
    assertEquals(follow?.kind, "task");
    if (follow?.kind === "task") assertEquals(follow.taskID, "t-wt");
    assertEquals(
      fx.resources.inbox("local").projectTasks("/repo")?.map((t) => t.id),
      ["t-wt"],
    );
    assertEquals(fx.session.state.content.messages.map((m) => m.id), ["m-wt"]);
  } finally {
    fx.stop();
  }
});

Deno.test("2.471: loadRoster completing BEFORE loadSessions keeps unresolved session queued until learnSessions drains requestedCacheSessions", async () => {
  const base = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore({
    "otk.cache.principal.v1:http://127.0.0.1:1502": "alice",
  });
  const seed = new LocalCache("http://127.0.0.1:1502", {
    storage: base,
    principalStore,
    now: () => 100,
  });
  const t1: TaskRecord = {
    id: "t-queued",
    directory: "/proj-late",
    name: "Late Project Task",
    order: 0,
    sessions: ["tstv1-late"],
  };
  await seed.saveRoster({
    projects: [
      {
        directory: "/proj-other",
        added: true,
        inactive: false,
        lastVisit: 500,
      },
      { directory: "/proj-late", added: true, inactive: false, lastVisit: 10 },
    ],
    summaries: {
      "/proj-other": summary("/proj-other", { lastActivity: 500 }),
      "/proj-late": summary("/proj-late", { lastActivity: 10 }),
    },
    // projectLocations has NO entry for tstv1-late.
    projectLocations: [],
  });
  await seed.saveProject(
    patchCachedProject("/proj-late", undefined, {
      tasks: [t1],
      recentSessions: [{
        id: "tstv1-late",
        directory: "/proj-late",
        title: "Late Session",
        timeCreated: 1,
      }],
      openedSessions: { "tstv1-late": 10 },
      taskVersion: 1,
      tasksPageSize: 50,
      tasksComplete: true,
    }),
  );
  await seed.saveSessions([{
    id: "tstv1-late",
    directory: "/proj-late",
    title: "Late Session",
    time: { created: 1, updated: 1 },
  }]);

  // Gate listSessions so loadRoster() finishes strictly BEFORE loadSessions().
  const listSessionsGate = Promise.withResolvers<void>();
  const storage: LocalCacheStorage = {
    get: base.get,
    put: base.put,
    del: base.del,
    listTranscriptMeta: base.listTranscriptMeta,
    putSessions: base.putSessions,
    listCatalogs: base.listCatalogs,
    close: base.close,
    async listSessions(origin, principal) {
      await listSessionsGate.promise;
      return await base.listSessions!(origin, principal);
    },
  };

  const fx = createOfflineFixture({
    storage,
    principalStore,
    initialHash: "#/local/tstv1-late",
    connected: false,
  });
  try {
    fx.navigation.start();
    await flush(6);
    // Roster finished, /proj-late was NOT loaded yet because tstv1-late was still unknown.
    assertEquals(
      fx.resources.localCache?.("local").project("/proj-late"),
      undefined,
    );
    // Now release listSessions -> learnSessions drains requestedCacheSessions -> loads /proj-late!
    listSessionsGate.resolve();
    await flush();
    assertEquals(
      fx.resources.inbox("local").projectTasks("/proj-late")?.map((t) => t.id),
      ["t-queued"],
    );
    const follow = fx.navigation.taskNavigation.follow();
    assertEquals(follow?.kind, "task");
    if (follow?.kind === "task") assertEquals(follow.taskID, "t-queued");
  } finally {
    fx.stop();
  }
});

Deno.test("2.471: offline helper session without ?root= upgrades cleanly into kind: task", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore({
    "otk.cache.principal.v1:http://127.0.0.1:1502": "alice",
  });
  const seed = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  const task: TaskRecord = {
    id: "t-parent",
    directory: "/proj",
    name: "Parent Task",
    order: 0,
    sessions: ["tstv1-root"],
  };
  await seed.saveRoster({
    projects: [{
      directory: "/proj",
      added: true,
      inactive: false,
      lastVisit: 10,
    }],
    summaries: { "/proj": summary("/proj", { taskVersion: 1 }) },
  });
  await seed.saveProject(
    patchCachedProject("/proj", undefined, {
      tasks: [task],
      recentSessions: [],
      openedSessions: { "tstv1-root": 10, "tstv1-helper": 20 },
      taskVersion: 1,
      tasksPageSize: 50,
      tasksComplete: true,
    }),
  );
  await seed.saveSessions([
    {
      id: "tstv1-helper",
      directory: "/proj",
      parentID: "tstv1-root",
      title: "Helper Session",
      time: { created: 2, updated: 2 },
    },
  ]);

  const fx = createOfflineFixture({
    storage,
    principalStore,
    initialHash: "#/local/tstv1-helper",
    connected: false,
  });
  try {
    fx.navigation.start();
    await flush();
    const follow = fx.navigation.taskNavigation.follow();
    assertEquals(follow?.kind, "task");
    if (follow?.kind === "task") {
      assertEquals(follow.taskID, "t-parent");
      assertEquals(follow.member, "tstv1-helper");
    }
  } finally {
    fx.stop();
  }
});

Deno.test("2.471: memory-hit application, placeholder upgrade, warmProjects memory hits, and zero synchronous re-entrancy on cached previews", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore({
    "otk.cache.principal.v1:http://127.0.0.1:1502": "alice",
  });
  const fx = createOfflineFixture({
    storage,
    principalStore,
    connected: true,
  });
  try {
    const cache = fx.resources.localCache!("local");
    await flush(4);
    await cache.saveRoster({
      projects: [
        { directory: "/p", added: true, inactive: false, lastVisit: 10 },
        { directory: "/warm", added: true, inactive: false, lastVisit: 5 },
      ],
      summaries: { "/p": summary("/p"), "/warm": summary("/warm") },
    });
    // Put a taskless placeholder directly into LocalCache memory (not yet applied to Inbox).
    await cache.saveProject(
      patchCachedProject("/p", undefined, {
        tasks: [],
        recentSessions: [{
          id: "tstv1-p",
          directory: "/p",
          title: "P",
          timeCreated: 1,
        }],
        taskVersion: -1,
        tasksComplete: false,
      }),
    );

    const syncEvents: string[] = [];
    let inPreviewCall = false;
    const stopObs = fx.resources.observe({
      sessions(_id, ids) {
        if (inPreviewCall) syncEvents.push(`sync:sessions:${ids.join(",")}`);
      },
      cache(_id, kind) {
        if (inPreviewCall) syncEvents.push(`sync:cache:${kind}`);
      },
    });
    try {
      // 1. cachedProjectPreview on memory hit applies placeholder WITHOUT synchronous observer re-entrancy.
      inPreviewCall = true;
      const projHit = fx.resources.cachedProjectPreview?.({
        sidecarId: "local",
        directory: "/p",
      });
      inPreviewCall = false;
      assert(projHit !== undefined);
      assertEquals(syncEvents, []);
      // Placeholder did NOT seed empty tasks into Inbox.
      assertEquals(fx.resources.inbox("local").projectTasks("/p"), undefined);

      // 2. cachedSessionPreview miss branch (unproven placeholder) triggers zero synchronous observer re-entrancy.
      inPreviewCall = true;
      const miss = fx.resources.cachedSessionPreview?.({
        sidecarId: "local",
        sessionID: "tstv1-p",
      });
      inPreviewCall = false;
      assertEquals(miss, undefined);
      assertEquals(syncEvents, []);

      // 3. Upgrade placeholder in memory to real tasks, then cachedSessionPreview hit applies tasks
      //    with ZERO synchronous observer re-entrancy!
      await cache.saveProject(
        patchCachedProject("/p", cache.project("/p"), {
          tasks: [{
            id: "t-upgraded",
            directory: "/p",
            name: "Upgraded",
            order: 0,
            sessions: ["tstv1-p"],
          }],
          openedSessions: { "tstv1-p": 10 },
          taskVersion: 1,
          tasksComplete: true,
        }),
      );
      inPreviewCall = true;
      const hit = fx.resources.cachedSessionPreview?.({
        sidecarId: "local",
        sessionID: "tstv1-p",
      });
      inPreviewCall = false;
      assertEquals(hit?.destination.task?.id, "t-upgraded");
      assertEquals(syncEvents, []);
      assertEquals(
        fx.resources.inbox("local").projectTasks("/p")?.map((t) => t.id),
        ["t-upgraded"],
      );
      await flush(4);

      // 4. warmProjects applies an already-in-memory unapplied project (/warm).
      await cache.saveProject(
        patchCachedProject("/warm", undefined, {
          tasks: [{
            id: "t-warm",
            directory: "/warm",
            name: "Warm Task",
            order: 0,
            sessions: ["tstv1-warm"],
          }],
          taskVersion: 1,
          tasksComplete: true,
        }),
      );
      assertEquals(
        fx.resources.inbox("local").projectTasks("/warm"),
        undefined,
      );
      // Deliver welcome + inbox.snapshot with conn.principal set to trigger warmTranscripts -> warmProjects.
      const welcome = welcomeFrame("alice");
      Object.defineProperty(fx.connection, "principal", {
        value: "alice",
        configurable: true,
      });
      fx.receive(welcome);
      fx.receive({
        t: "inbox.snapshot",
        generation: "g1",
        revision: 0,
        epoch: 0,
        taskDirectory: null,
        inbox: {
          projects: [
            { directory: "/p", added: true, inactive: false, lastVisit: 10 },
            { directory: "/warm", added: true, inactive: false, lastVisit: 5 },
          ],
          tasks: [],
          seen: {},
          finishes: {},
          pathTemplates: [],
          summaries: { "/p": summary("/p"), "/warm": summary("/warm") },
        },
      });
      await flush();
      assertEquals(
        fx.resources.inbox("local").projectTasks("/warm")?.map((t) => t.id),
        ["t-warm"],
      );
    } finally {
      stopObs();
    }
  } finally {
    fx.stop();
  }
});

Deno.test("2.471: unscoped inbox.snapshot (taskDirectory: null, tasks: []) neither wipes Inbox nor poisons IndexedDB", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore({
    "otk.cache.principal.v1:http://127.0.0.1:1502": "alice",
  });
  const seed = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  const task: TaskRecord = {
    id: "t-keep",
    directory: "/proj",
    name: "Keep Me",
    order: 0,
    sessions: ["tstv1-1", "tstv1-2"],
  };
  await seed.saveRoster({
    projects: [{
      directory: "/proj",
      added: true,
      inactive: false,
      lastVisit: 10,
    }],
    summaries: { "/proj": summary("/proj", { taskVersion: 3 }) },
  });
  await seed.saveProject(
    patchCachedProject("/proj", undefined, {
      tasks: [task],
      recentSessions: [
        { id: "tstv1-1", directory: "/proj", title: "One", timeCreated: 1 },
        { id: "tstv1-2", directory: "/proj", title: "Two", timeCreated: 2 },
      ],
      openedSessions: { "tstv1-1": 10, "tstv1-2": 20 },
      taskVersion: 3,
      tasksPageSize: 50,
      tasksComplete: true,
    }),
  );
  await seed.saveSessions([
    {
      id: "tstv1-2",
      directory: "/proj",
      title: "Two",
      time: { created: 2, updated: 2 },
    },
  ]);

  const fx = createOfflineFixture({
    storage,
    principalStore,
    initialHash: "#/local/tstv1-2",
    connected: true,
  });
  try {
    fx.navigation.start();
    await flush();
    assertEquals(
      fx.resources.inbox("local").projectTasks("/proj")?.map((t) => t.id),
      ["t-keep"],
    );

    // Server sends welcome + unscoped inbox.snapshot (taskDirectory: null, tasks: []).
    Object.defineProperty(fx.connection, "principal", {
      value: "alice",
      configurable: true,
    });
    fx.receive(welcomeFrame("alice"));
    fx.receive({
      t: "inbox.snapshot",
      generation: "g-unscoped",
      revision: 0,
      epoch: 1,
      taskDirectory: null,
      inbox: {
        projects: [{
          directory: "/proj",
          added: true,
          inactive: false,
          lastVisit: 10,
        }],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: { "/proj": summary("/proj", { taskVersion: 3 }) },
      },
    });
    await flush();

    // Inbox retained tasks & opened marks stay intact.
    assertEquals(
      fx.resources.inbox("local").projectTasks("/proj")?.map((t) => t.id),
      ["t-keep"],
    );
    assertEquals(
      [...fx.resources.inbox("local").openedMarks("/proj").keys()].sort(),
      ["tstv1-1", "tstv1-2"],
    );
    // IndexedDB was NOT poisoned with empty tasks or empty openedSessions!
    const verifier = new LocalCache("http://127.0.0.1:1502", {
      storage,
      principalStore,
    });
    const storedProject = await verifier.loadProject("/proj");
    assertEquals(storedProject?.tasks.map((t) => t.id), ["t-keep"]);
    assertEquals(storedProject?.openedSessions, {
      "tstv1-1": 10,
      "tstv1-2": 20,
    });
  } finally {
    fx.stop();
  }
});

Deno.test("2.471: legacy taskless session offline reload (in recentSessions and older than recentSessions) resolves discovered with tasks, crumb, and transcript", async () => {
  for (const inRecent of [true, false]) {
    const storage = createMemoryCacheStorage();
    const principalStore = fakePrincipalStore({
      "otk.cache.principal.v1:http://127.0.0.1:1502": "alice",
    });
    const seed = new LocalCache("http://127.0.0.1:1502", {
      storage,
      principalStore,
      now: () => 100,
    });
    const taskAlpha: TaskRecord = {
      id: "t-alpha",
      directory: "/proj",
      name: "Alpha",
      order: 0,
      sessions: ["tstv1-task"],
    };
    await seed.saveRoster({
      projects: [{
        directory: "/proj",
        added: true,
        inactive: false,
        lastVisit: 100,
      }],
      summaries: { "/proj": summary("/proj", { taskVersion: 1 }) },
    });
    await seed.saveProject(
      patchCachedProject("/proj", undefined, {
        tasks: [taskAlpha],
        recentSessions: inRecent
          ? [{
            id: "tstv1-legacy",
            directory: "/proj",
            title: "Legacy Thread",
            timeCreated: 1,
          }]
          : [{
            id: "tstv1-task",
            directory: "/proj",
            title: "Task Thread",
            timeCreated: 5,
          }],
        taskVersion: 1,
        tasksPageSize: 50,
        tasksComplete: true,
      }),
    );
    await seed.saveSessions([{
      id: "tstv1-legacy",
      directory: "/proj",
      title: "Legacy Thread",
      time: { created: 1, updated: 1 },
    }]);
    await seed.saveTranscript("tstv1-legacy", [
      cachedMsg("m-leg", "Legacy offline reply", "tstv1-legacy"),
    ], {
      info: {
        id: "tstv1-legacy",
        projectID: "p",
        directory: "/proj",
        title: "Legacy Thread",
        archived: false,
        time: { created: 1, updated: 1 },
      },
    });

    const fx = createOfflineFixture({
      storage,
      principalStore,
      initialHash: "#/local/tstv1-legacy",
      connected: false,
    });
    try {
      fx.navigation.start();
      await flush();

      const follow = fx.navigation.taskNavigation.follow();
      assertEquals(follow?.kind, "discovered");
      assertEquals(follow?.member, "tstv1-legacy");
      // Cached tasks stay visible in tabs.tabs().
      assertEquals(
        fx.resources.tabs({ sidecarId: "local", directory: "/proj" }).tabs()
          .map((t) => t.id),
        ["t-alpha"],
      );
      // Legacy crumb renders offline in taskNavigation.current([]).
      const navView = fx.navigation.taskNavigation.current([]);
      assertEquals(
        navView.crumbs.map((c) => [c.key, c.title, c.current]),
        [["tstv1-legacy", "Legacy Thread", true]],
      );
      // Cached transcript painted.
      assertEquals(fx.session.state.content.messages.map((m) => m.id), [
        "m-leg",
      ]);
    } finally {
      fx.stop();
    }
  }
});
