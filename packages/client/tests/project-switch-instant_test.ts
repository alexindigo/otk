// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  DEFAULT_PREFS,
  entityKey,
  type EntityState,
  type IndexEntry,
  type ProjectRecord,
  projectSessionHierarchy,
  type ProjectSummary,
  type SessionStructure,
  type TaskDestination,
  type TaskRecord,
} from "@otk/protocol";
import {
  collectOpenedSessionMarks,
  createInbox,
  mergeRetainedOpenedMarks,
  openedMarkMap,
} from "../inbox.ts";
import {
  createMemoryCacheStorage,
  LocalCache,
  type LocalCacheOptions,
  selectCachedProjectPreview,
} from "../local-cache.ts";
import {
  createCurrentClient,
  createDrafts,
  createIndex,
  createInputGuard,
  createServerResources,
  createSession,
  createSessionActions,
  createShellNavigation,
  createState,
  projectOpenedSessions,
  selectWarmProjectDirectories,
  sessionBelongsToProjectPreview,
  shouldShowProjectTabs,
  SidecarConnection,
  type SidecarState,
} from "../mod.ts";
import {
  createTaskNavigation,
  resolveActiveTaskPath,
} from "../task-navigation.ts";
import { shellEntry, shellTask } from "./shell-fixture.ts";

const settled = (turns = 6): Promise<void> =>
  (async () => {
    for (let i = 0; i < turns; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  })();

function namedEntry(
  id: string,
  directory: string,
  title: string,
  parentID?: string,
): IndexEntry {
  return { ...shellEntry(id, directory, parentID), title };
}

function projectRecord(
  directory: string,
  lastVisit: number,
): ProjectRecord {
  return { directory, added: true, inactive: false, lastVisit };
}

function sessionEntity(
  id: string,
  opened: boolean,
  openedAt?: number,
): EntityState {
  return {
    kind: "session",
    id,
    state: "none",
    previous: "none",
    counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    ...(opened
      ? { opened: true, ...(openedAt !== undefined ? { openedAt } : {}) }
      : {}),
  };
}

function projectSummary(
  directory: string,
  lastActivity: number,
): ProjectSummary {
  return {
    directory,
    status: "none",
    sessionCount: 2,
    unseenCount: 0,
    lastActivity,
    authority: "current",
    taskVersion: 1,
    hasSessions: true,
    scopes: [directory],
    topology: {
      repoID: `repo:${directory}`,
      leafDirectory: directory,
      canonicalRoot: directory,
    },
  };
}

function makeNavFixture(options: {
  initialHash?: string;
  localCacheOptions?: (id: string) => LocalCacheOptions;
} = {}) {
  const sidecarStore = createState<{ list: SidecarState[] }>({
    list: [{
      id: "local",
      baseUrl: "http://127.0.0.1:1502",
      label: "This server",
      status: "connected",
      harness: "connected",
      capabilities: ["history", "models"],
      connectionVersion: 1,
    }],
  });
  let indexRev = 0;
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  connection.send = () => {};
  connection.rpc.call =
    (() => Promise.resolve(undefined)) as SidecarConnection["rpc"]["call"];
  const index = createIndex();
  const sidecars = {
    state: sidecarStore.state,
    subscribe: sidecarStore.subscribe,
    connection: () => connection,
    start() {},
    stop() {},
    add: () => Promise.resolve("added" as const),
    remove() {},
  };
  const resources = createServerResources({
    index,
    localCacheOptions: options.localCacheOptions,
    sidecars: () => sidecars,
  });
  const session = createSession(
    () => connection,
    (id, sessionID) => resources.entry(id, sessionID),
  );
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
    environment: { location, history, listen: () => () => {} },
  });
  navigation.start();
  return {
    connection,
    resources,
    session,
    navigation,
    entries(id: string, rows: IndexEntry[]) {
      resources.receive(id, {
        t: "index.snapshot",
        epoch: connection.viewEpoch,
        rev: ++indexRev,
        entries: rows,
      });
    },
    stop() {
      navigation.stop();
      session.stop();
      resources.stop();
      connection.stop();
    },
  };
}

Deno.test("2.379 collectOpenedSessionMarks, openedMarkMap, and mergeRetainedOpenedMarks preserve non-live projects while respecting live closes", () => {
  const collected = collectOpenedSessionMarks({
    [entityKey("session", "s1")]: sessionEntity("s1", true, 10),
    [entityKey("session", "s2")]: sessionEntity("s2", true),
    [entityKey("session", "s3")]: sessionEntity("s3", false),
  });
  assertEquals(collected, { s1: 10, s2: null });

  const retained = new Map([
    ["/proj-a", openedMarkMap({ a1: 1 })],
    ["/proj-b", openedMarkMap({ b1: 10, b2: 20, bClosed: 30 })],
  ]);
  const merged = mergeRetainedOpenedMarks({
    retained,
    liveScope: "/proj-a",
    targetLeaf: "/proj-b",
    entities: {
      [entityKey("session", "bClosed")]: sessionEntity("bClosed", false),
    },
  });
  assertEquals([...merged.entries()], [
    ["b1", { openedAt: 10 }],
    ["b2", { openedAt: 20 }],
  ]);

  const skippedLive = mergeRetainedOpenedMarks({
    retained,
    liveScope: "/proj-b",
    targetLeaf: "/proj-b",
    entities: {},
  });
  assertEquals(skippedLive.size, 0);
});

Deno.test("2.379 task navigation recovers task membership from fallback records before index arrives", () => {
  const records = new Map([
    ["root-1", { title: "Root One", directory: "/b" }],
    ["child-1", { title: "Child One", parentID: "root-1", directory: "/b" }],
    ["grand-1", { title: "Grand One", parentID: "child-1", directory: "/b" }],
  ]);
  const task = shellTask("t1", ["root-1", "root-2"], "/b");
  const path = resolveActiveTaskPath({
    routeID: "child-1",
    activePath: [],
    hasTask: !!task,
    opened: new Map([
      ["root-1", { openedAt: 1 }],
      ["child-1", { openedAt: 2 }],
    ]),
    parentOf: (id) => records.get(id)?.parentID,
  });
  assertEquals(path.map((item) => [item.id, item.helper, item.depth]), [
    ["root-1", false, 0],
    ["child-1", true, 1],
  ]);
  const model = createInbox({ call: () => Promise.resolve(true) as never });
  try {
    const navigation = createTaskNavigation(() => task, createState, {
      entry: () => undefined,
      record: (_project, id) => records.get(id),
      entities: () => model.entities,
      opened: () =>
        new Map([
          ["root-1", { openedAt: 1 }],
          ["grand-1", { openedAt: 2 }],
        ]),
    });
    navigation.accept({
      sidecarId: "local",
      directory: "/b",
      kind: "task",
      taskID: task.id,
      member: "grand-1",
    });
    assertEquals(navigation.current().crumbs.map((row) => row.key), [
      "root-1",
      "grand-1",
    ]);
  } finally {
    model.stop();
  }
});

Deno.test("2.379 shouldShowProjectTabs shows known tabs immediately even while membershipPending", () => {
  assertEquals(shouldShowProjectTabs(true, 0), false);
  assertEquals(shouldShowProjectTabs(true, 2), true);
  assertEquals(shouldShowProjectTabs(false, 0), true);
});

Deno.test("2.379 selectWarmProjectDirectories and projectOpenedSessions scope background warming and persistence cleanly", () => {
  const dirs = selectWarmProjectDirectories(
    {
      projects: [
        projectRecord("/old", 10),
        projectRecord("/hot", 50),
      ],
      summaries: {
        "/old": projectSummary("/old", 100),
        "/hot": projectSummary("/hot", 500),
        "/mid": projectSummary("/mid", 300),
      },
    },
    new Set(["/hot"]),
  );
  assertEquals(dirs, ["/mid", "/old"]);

  const openTask = shellTask("t-open", ["r1"], "/b");
  const closedTask: TaskRecord = {
    ...shellTask("t-closed", ["r-closed"], "/b"),
    closed: true as const,
  };
  const records = new Map([
    ["r1", { directory: "/b" }],
    ["h1", { directory: "/other-worktree", parentID: "r1" }],
    ["r-closed", { directory: "/b" }],
    ["other-proj", { directory: "/a" }],
  ]);
  const opened = projectOpenedSessions({
    scopes: new Set(["/b"]),
    tasks: [openTask, closedTask],
    entities: {
      [entityKey("session", "r1")]: sessionEntity("r1", true, 10),
      [entityKey("session", "h1")]: sessionEntity("h1", true, 20),
      [entityKey("session", "r-closed")]: sessionEntity("r-closed", true, 30),
      [entityKey("session", "other-proj")]: sessionEntity(
        "other-proj",
        true,
        40,
      ),
    },
    entry: () => undefined,
    record: (id) => records.get(id),
  });
  assertEquals(opened, { r1: 10, h1: 20 });
});

Deno.test("2.379 selectCachedProjectPreview prefers opened sessions over closed task anchors", () => {
  const task = shellTask("t1", ["s-closed", "s-open"], "/b");
  const preview = selectCachedProjectPreview({
    directory: "/b",
    tasks: [task],
    recentSessions: [],
    openedSessions: { "s-open": 50 },
    taskVersion: 1,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 50,
    sessionCount: 2,
    scopesKey: "/b",
    recentLimit: 10,
    savedAt: 100,
  });
  assertEquals(preview?.sessionID, "s-open");
  assertEquals(preview?.destination.task?.id, "t1");
});

Deno.test("2.379 LocalCache.warmProjects stops while foreground is busy and resumes when idle", async () => {
  const storage = createMemoryCacheStorage();
  const principals = new Map<string, string>([
    ["otk.cache.principal.v1:http://127.0.0.1:1502", "user-1"],
  ]);
  const principalStore = {
    getItem: (k: string) => principals.get(k) ?? null,
    setItem: (k: string, v: string) => {
      principals.set(k, v);
    },
  };
  const writer = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  await writer.saveProject({
    directory: "/b",
    tasks: [shellTask("tb", ["sb1"], "/b")],
    recentSessions: [],
    openedSessions: { sb1: 10 },
    taskVersion: 1,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 100,
    sessionCount: 1,
    scopesKey: "/b",
    recentLimit: 10,
  });

  const reader = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 200,
  });
  const warmed: string[] = [];
  await reader.warmProjects(
    ["/b"],
    () => false,
    (p) => warmed.push(p.directory),
  );
  assertEquals(warmed, []);
  assertEquals(reader.project("/b"), undefined);

  await reader.warmProjects(
    ["/b"],
    () => true,
    (p) => warmed.push(p.directory),
  );
  assertEquals(warmed, ["/b"]);
  assertEquals(reader.project("/b")?.openedSessions, { sb1: 10 });
});

Deno.test("2.379 durable task and opened roster survive transcript eviction and reload", async () => {
  const storage = createMemoryCacheStorage();
  const options: LocalCacheOptions = {
    storage,
    principalStore: {
      getItem: () => "user-1",
      setItem() {},
    },
    maxTranscriptSessions: 1,
    now: () => 100,
  };
  const writer = new LocalCache("http://127.0.0.1:1502", options);
  await writer.saveProject({
    directory: "/krtek",
    tasks: [{
      ...shellTask("task-app", ["s-app"], "/krtek"),
      name: "app",
    }],
    recentSessions: [{
      id: "s-app",
      directory: "/krtek",
      title: "Port krtek desktop to QML",
      timeCreated: 10,
    }],
    openedSessions: { "s-app": 10 },
    taskVersion: 1,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 100,
    sessionCount: 1,
    scopesKey: "/krtek",
    recentLimit: 10,
  });
  await writer.saveTranscript("s-app", []);
  await writer.saveTranscript("s-other", []);
  assertEquals(await writer.loadTranscript("s-app"), undefined);
  writer.close();
  const reader = new LocalCache("http://127.0.0.1:1502", options);
  const cached = await reader.loadProject("/krtek");
  assertEquals(cached?.tasks[0]?.name, "app");
  assertEquals(cached?.openedSessions, { "s-app": 10 });
  assertEquals(
    selectCachedProjectPreview(cached)?.destination.task?.id,
    "task-app",
  );
  reader.close();
});

Deno.test("2.379 switching back B -> A -> B shows ALL active tasks and ALL active sessions in selected task immediately while navigation.default is in flight", async () => {
  const f = makeNavFixture();
  const projectA = { sidecarId: "local", directory: "/alpha" };
  const projectB = { sidecarId: "local", directory: "/beta" };
  const rowA = namedEntry("tstv1-a1", "/alpha", "Alpha Main");
  const rowB1 = namedEntry("tstv1-b1", "/beta", "Beta Root 1");
  const rowB1Child = namedEntry(
    "tstv1-b1c",
    "/beta",
    "Beta Helper 1",
    rowB1.id,
  );
  const rowB2 = namedEntry("tstv1-b2", "/beta", "Beta Root 2");
  const rowB3 = namedEntry("tstv1-b3", "/beta", "Beta Task 2 Root");
  const taskA = shellTask("task-a", [rowA.id], "/alpha");
  const taskB1 = {
    ...shellTask("task-b1", [rowB1.id, rowB2.id], "/beta"),
    name: "Task B1",
    order: 0,
  };
  const taskB2 = {
    ...shellTask("task-b2", [rowB3.id], "/beta"),
    name: "Task B2",
    order: 1,
  };
  const bHierarchy = projectSessionHierarchy(
    [rowB1, rowB1Child, rowB2, rowB3],
    [taskB1, taskB2],
  );
  const aHierarchy = projectSessionHierarchy([rowA], [taskA]);

  try {
    f.resources.receive("local", {
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: {
          ...DEFAULT_PREFS.shellLayout,
          projectLocations: [
            { sidecarId: "local", directory: "/beta", sessionID: rowB1.id },
          ],
        },
      },
    });
    f.resources.scope(projectB);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      epoch: f.resources.sidecars.connection("local").viewEpoch,
      generation: "g-2379",
      revision: 1,
      inbox: {
        ...f.resources.inbox("local").state.inbox,
        tasks: [taskB1, taskB2],
        entities: {
          [entityKey("session", rowB1.id)]: sessionEntity(rowB1.id, true, 10),
          [entityKey("session", rowB1Child.id)]: sessionEntity(
            rowB1Child.id,
            true,
            15,
          ),
          [entityKey("session", rowB2.id)]: sessionEntity(rowB2.id, true, 20),
          [entityKey("session", rowB3.id)]: sessionEntity(rowB3.id, true, 30),
        },
      },
    });
    f.entries("local", [
      { ...rowB1, hierarchy: bHierarchy.get(rowB1.id)! },
      { ...rowB1Child, hierarchy: bHierarchy.get(rowB1Child.id)! },
      { ...rowB2, hierarchy: bHierarchy.get(rowB2.id)! },
      { ...rowB3, hierarchy: bHierarchy.get(rowB3.id)! },
    ]);

    f.resources.projectSession = () =>
      Promise.resolve({
        destination: rowA.id,
        taskDestination: {
          directory: "/alpha",
          hierarchy: aHierarchy.get(rowA.id)!,
          task: taskA,
        },
      });
    f.navigation.openProject(projectA);
    await settled();
    f.resources.scope(projectA);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      epoch: f.resources.sidecars.connection("local").viewEpoch,
      generation: "g-2379",
      revision: 2,
      inbox: {
        ...f.resources.inbox("local").state.inbox,
        tasks: [taskA],
        entities: {
          [entityKey("session", rowA.id)]: sessionEntity(rowA.id, true, 40),
        },
      },
    });
    f.entries("local", [{ ...rowA, hierarchy: aHierarchy.get(rowA.id)! }]);
    assertEquals(f.resources.metadataEntry("local", rowB1.id), undefined);
    assertEquals(f.resources.metadataEntry("local", rowB1Child.id), undefined);
    assertEquals(f.resources.metadataEntry("local", rowB2.id), undefined);

    const heldDefault = Promise.withResolvers<
      { destination: string | null; taskDestination?: TaskDestination }
    >();
    f.resources.projectSession = () => heldDefault.promise;
    f.navigation.openProject(projectB);

    assertEquals(f.navigation.destinationLoad(), undefined);
    assertEquals(f.session.state.selection?.sessionID, rowB1.id);
    const tabsB = f.resources.tabs(projectB);
    tabsB.update(f.resources.tabSnapshot(projectB));
    assertEquals(tabsB.membershipPending(), false);
    assertEquals(
      tabsB.taskTabs().map((tab) => tab.id),
      [taskB1.id, taskB2.id],
    );
    const navView = tabsB.taskNavigation();
    assertEquals(navView.task?.id, taskB1.id);
    assertEquals(
      navView.crumbs.map((crumb) => [crumb.key, crumb.title]),
      [
        [rowB1.id, "Beta Root 1"],
        [rowB1Child.id, "Beta Helper 1"],
        [rowB2.id, "Beta Root 2"],
      ],
    );

    heldDefault.resolve({
      destination: rowB1.id,
      taskDestination: {
        directory: "/beta",
        hierarchy: bHierarchy.get(rowB1.id)!,
        task: taskB1,
      },
    });
    await settled();
    assertEquals(f.navigation.destinationLoad(), undefined);
  } finally {
    f.stop();
  }
});

Deno.test("2.379 reload restores app task and Port krtek desktop to QML crumb while native reads remain held", async () => {
  const storage = createMemoryCacheStorage();
  const principals = new Map<string, string>([
    ["otk.cache.principal.v1:http://127.0.0.1:1502", "user-1"],
  ]);
  const principalStore = {
    getItem: (k: string) => principals.get(k) ?? null,
    setItem: (k: string, v: string) => {
      principals.set(k, v);
    },
  };
  const projectB = { sidecarId: "local", directory: "/beta" };
  const taskB1 = {
    ...shellTask("task-b1", ["tstv1-b1", "tstv1-b2"], "/beta"),
    name: "app",
    order: 0,
  };
  const taskB2 = {
    ...shellTask("task-b2", ["tstv1-b3"], "/beta"),
    name: "Task B2",
    order: 1,
  };
  const seedCache = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  await seedCache.saveRoster({
    projects: [projectRecord("/alpha", 200), projectRecord("/beta", 100)],
    summaries: {
      "/alpha": projectSummary("/alpha", 200),
      "/beta": projectSummary("/beta", 100),
    },
    projectLocations: [
      { sidecarId: "local", directory: "/beta", sessionID: "tstv1-b1" },
    ],
  });
  const bSessions: SessionStructure[] = [
    {
      id: "tstv1-b1",
      directory: "/beta",
      title: "Port krtek desktop to QML",
      timeCreated: 10,
    },
    {
      id: "tstv1-b1c",
      directory: "/beta",
      parentID: "tstv1-b1",
      title: "Cached Helper",
      timeCreated: 15,
    },
    {
      id: "tstv1-b2",
      directory: "/beta",
      title: "Cached Root 2",
      timeCreated: 20,
    },
  ];
  await seedCache.saveProject({
    directory: "/beta",
    tasks: [taskB1, taskB2],
    recentSessions: bSessions,
    taskSessions: { "task-b1": bSessions },
    openedSessions: { "tstv1-b1": 10, "tstv1-b1c": 15, "tstv1-b2": 20 },
    taskVersion: 1,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 100,
    sessionCount: 3,
    scopesKey: "/beta",
    recentLimit: 10,
  });

  const f = makeNavFixture({
    localCacheOptions: () => ({ storage, principalStore, now: () => 200 }),
  });
  try {
    await settled();
    assertEquals(f.resources.localCache?.("local").project("/beta"), undefined);
    f.resources.receive("local", {
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: {
          ...DEFAULT_PREFS.shellLayout,
          projectLocations: [
            { sidecarId: "local", directory: "/beta", sessionID: "tstv1-b1" },
          ],
        },
      },
    });
    const heldDefault = Promise.withResolvers<
      { destination: string | null; taskDestination?: TaskDestination }
    >();
    f.resources.projectSession = () => heldDefault.promise;

    f.navigation.openProject(projectB);
    await settled();

    assertEquals(f.navigation.destinationLoad(), undefined);
    assertEquals(f.session.state.selection?.sessionID, "tstv1-b1");
    const tabsB = f.resources.tabs(projectB);
    tabsB.update(f.resources.tabSnapshot(projectB));
    assertEquals(tabsB.membershipPending(), false);
    assertEquals(
      tabsB.taskTabs().map((tab) => tab.id),
      ["task-b1", "task-b2"],
    );
    assertEquals(tabsB.taskNavigation().task?.name, "app");
    assertEquals(f.resources.metadataEntry("local", "tstv1-b1"), undefined);
    // ProjectTabs.separateTitle suppresses the standalone label whenever this
    // selected session is present in the task's crumb strip.
    assertEquals(
      tabsB.taskNavigation().crumbs.some((crumb) =>
        crumb.key === tabsB.state.sessionID &&
        crumb.title === "Port krtek desktop to QML"
      ),
      true,
    );
    assertEquals(
      tabsB.taskNavigation().crumbs.map((c) => [c.key, c.title]),
      [
        ["tstv1-b1", "Port krtek desktop to QML"],
        ["tstv1-b1c", "Cached Helper"],
        ["tstv1-b2", "Cached Root 2"],
      ],
    );
  } finally {
    f.stop();
  }
});

Deno.test("2.379 cold uncached project switch receives tasks, opened sessions, and titles from navigation.default before bulk inbox.snapshot arrives", async () => {
  const f = makeNavFixture();
  const projectB = { sidecarId: "local", directory: "/cold-b" };
  const row1 = namedEntry("tstv1-c1", "/cold-b", "Cold Root 1");
  const row2 = namedEntry("tstv1-c2", "/cold-b", "Cold Root 2");
  const task1 = {
    ...shellTask("t-cold-1", [row1.id, row2.id], "/cold-b"),
    name: "Cold Task 1",
    order: 0,
  };
  const task2 = {
    ...shellTask("t-cold-2", [], "/cold-b"),
    name: "Cold Task 2",
    order: 1,
  };
  const hierarchy = projectSessionHierarchy([row1, row2], [task1, task2]);

  try {
    f.resources.receive("local", {
      t: "prefs",
      prefs: DEFAULT_PREFS,
    });
    const rpc = f.resources.sidecars.connection("local").rpc;
    const origCall = rpc.call.bind(rpc);
    rpc.call = ((method, params, options) => {
      if (method === "navigation.default") {
        return Promise.resolve({
          destination: row1.id,
          taskDestination: {
            directory: "/cold-b",
            hierarchy: hierarchy.get(row1.id)!,
            task: task1,
          },
          projectTasks: [task1, task2],
          openedSessions: { [row1.id]: 10, [row2.id]: 20 },
          taskSessions: [
            {
              id: row1.id,
              directory: "/cold-b",
              title: "Cold Root 1",
              timeCreated: 10,
            },
            {
              id: row2.id,
              directory: "/cold-b",
              title: "Cold Root 2",
              timeCreated: 20,
            },
          ],
        });
      }
      return origCall(method, params, options);
    }) as SidecarConnection["rpc"]["call"];

    f.navigation.openProject(projectB);
    await settled();

    assertEquals(f.navigation.destinationLoad(), undefined);
    assertEquals(f.session.state.selection?.sessionID, row1.id);
    const tabsB = f.resources.tabs(projectB);
    tabsB.update(f.resources.tabSnapshot(projectB));
    assertEquals(tabsB.membershipPending(), false);
    assertEquals(
      tabsB.taskTabs().map((tab) => tab.id),
      [task1.id, task2.id],
    );
    assertEquals(
      tabsB.taskNavigation().crumbs.map((crumb) => [crumb.key, crumb.title]),
      [
        [row1.id, "Cold Root 1"],
        [row2.id, "Cold Root 2"],
      ],
    );
  } finally {
    f.stop();
  }
});

Deno.test("2.379 closing a session removes its retained opened mark so switching back does not revive it", () => {
  const rpc = {
    call: () => Promise.resolve(true) as never,
  };
  let scope = "/b";
  const model = createInbox(
    rpc,
    undefined,
    undefined,
    () => 1,
    () => true,
    () => scope,
    () => 1,
  );
  try {
    model.receive({
      t: "inbox.snapshot",
      epoch: 1,
      generation: "g1",
      revision: 1,
      inbox: {
        projects: [],
        tasks: [shellTask("tb", ["s1", "s2"], "/b")],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: {
          [entityKey("session", "s1")]: sessionEntity("s1", true, 10),
          [entityKey("session", "s2")]: sessionEntity("s2", true, 20),
        },
      },
    });
    assert(model.openedMarks("/b").has("s2"));
    scope = "/a";
    model.receive({
      t: "inbox.snapshot",
      epoch: 1,
      generation: "g1",
      revision: 2,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: {},
      },
    });
    assert(model.openedMarks("/b").has("s1"));
    assert(model.openedMarks("/b").has("s2"));
    model.receive({
      t: "inbox.entities",
      generation: "g1",
      entityRevision: 1,
      live: true,
      entities: { "session:s2": sessionEntity("s2", false) },
    });
    assertEquals(model.openedMarks("/b").has("s1"), true);
    assertEquals(model.openedMarks("/b").has("s2"), false);
  } finally {
    model.stop();
  }
});

Deno.test("2.379 preview membership accepts project scopes or explicit task sessions only", () => {
  const scopes = new Set(["/beta", "/beta-worktree"]);
  const taskSessionIDs = new Set(["beta-member", "beta-reopen"]);
  assertEquals(
    sessionBelongsToProjectPreview(
      { id: "unrelated", directory: "/alpha" },
      scopes,
      taskSessionIDs,
    ),
    false,
  );
  for (const directory of scopes) {
    assertEquals(
      sessionBelongsToProjectPreview(
        { id: "scoped", directory },
        scopes,
        taskSessionIDs,
      ),
      true,
    );
  }
  for (const id of taskSessionIDs) {
    assertEquals(
      sessionBelongsToProjectPreview(
        { id, directory: "/another-checkout" },
        scopes,
        taskSessionIDs,
      ),
      true,
    );
  }
});

Deno.test("2.379 project previews reject foreign opened sessions but retain cross-checkout task members", async () => {
  const f = makeNavFixture({
    localCacheOptions: () => ({
      storage: createMemoryCacheStorage(),
      principalStore: {
        getItem: () => "user-1",
        setItem() {},
      },
    }),
  });
  const projectA = { sidecarId: "local", directory: "/alpha" };
  const projectB = { sidecarId: "local", directory: "/empty-beta" };
  const rowA = namedEntry("tstv1-foreign-a", "/alpha", "Alpha live session");
  const taskA = shellTask("task-alpha", [rowA.id], projectA.directory);
  const heldDefault = Promise.withResolvers<never>();
  try {
    await settled();
    f.resources.receive("local", { t: "prefs", prefs: DEFAULT_PREFS });
    f.resources.scope(projectA);
    f.resources.receive("local", {
      t: "inbox.snapshot",
      epoch: f.connection.viewEpoch,
      generation: "g-preview-membership",
      revision: 1,
      inbox: {
        ...f.resources.inbox("local").state.inbox,
        tasks: [taskA],
        entities: {
          [entityKey("session", rowA.id)]: sessionEntity(rowA.id, true, 10),
        },
      },
    });
    f.entries("local", [rowA]);
    const cache = f.resources.localCache?.("local");
    assert(cache);
    await cache.saveProject({
      directory: projectB.directory,
      tasks: [],
      recentSessions: [],
      taskVersion: 1,
      tasksPageSize: 50,
      tasksComplete: true,
      tasksCursor: null,
      lastActivity: 0,
      sessionCount: 0,
      scopesKey: projectB.directory,
      recentLimit: 10,
    });
    // The sidecar's live marks include A even when asking for B. Preview
    // admission must independently establish membership in B.
    assert(
      f.resources.inbox("local").openedMarks(projectB.directory).has(rowA.id),
    );
    assertEquals(f.resources.cachedProjectPreview?.(projectB), undefined);
    f.resources.projectSession = () => heldDefault.promise;
    f.navigation.openProject(projectB);
    await settled();
    assertEquals(f.session.state.selection, undefined);
    assertEquals(f.navigation.state.project?.directory, projectB.directory);

    const member = namedEntry(
      "tstv1-beta-checkout",
      "/another-checkout",
      "Beta task member",
    );
    const taskB = shellTask("task-beta", [member.id], projectB.directory);
    f.entries("local", [member]);
    const model = f.resources.inbox("local");
    model.mergeProjectTasks?.(projectB.directory, [taskB]);
    model.mergeProjectOpenedMarks?.(projectB.directory, { [member.id]: 20 });
    const preview = f.resources.cachedProjectPreview?.(projectB);
    assertEquals(preview?.selection.sessionID, member.id);
    assertEquals(preview?.destination.directory, projectB.directory);
    assertEquals(preview?.destination.task?.id, taskB.id);
    f.navigation.openProject(projectB);
    await settled();
    assertEquals(f.session.state.selection?.sessionID, member.id);
    assertEquals(f.navigation.state.project?.directory, projectB.directory);
  } finally {
    f.stop();
  }
});
