// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  Message,
  ProgramsFrame,
  ProjectOrderFrame,
  ProjectSummary,
  ServerFrame,
  SessionListInput,
  SessionListPage,
  SessionStructure,
  TaskDestination,
  TaskRecord,
} from "@otk/protocol";
import { projectSessionHierarchy } from "@otk/protocol";
import { createInbox } from "../inbox.ts";
import {
  type CachedProject,
  createMemoryCacheStorage,
  LocalCache,
  mergeCachedProjectSessions,
  patchCachedProject,
  selectCachedSessionPreview,
  toPlainCacheValue,
} from "../local-cache.ts";
import { createPrograms } from "../programs.ts";
import { createProjectOrder } from "../project-order.ts";
import { createSession } from "../session.ts";
import { createServerResources } from "../server-resources.ts";
import { createIndex } from "../index.ts";
import { createState } from "../state.ts";
import { SidecarConnection } from "../connection.ts";
import type { ClientSidecars, SidecarState } from "../sidecars.ts";
import { RequestLifetimes } from "../request-lifetime.ts";
import { cachedProjectSessionRows } from "../session-lists.ts";
import { createShellNavigation } from "../shell-navigation.ts";
import { createDrafts } from "../drafts.ts";
import { createInputGuard } from "../input-guard.ts";
import { createSessionActions } from "../session-actions.ts";
import { createCurrentClient } from "../current.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";
import { DEFAULT_PREFS } from "@otk/protocol";

function fakePrincipalStore(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function cachedMsg(id: string, text: string, sessionID = "tstv1-a"): Message {
  return {
    id,
    sessionID,
    role: "assistant",
    time: { created: 1, completed: 2 },
    parts: [{ id: `${id}-p`, type: "text", text }],
  } as unknown as Message;
}

function summary(directory: string, taskVersion = 1): ProjectSummary {
  return {
    directory,
    status: "none",
    sessionCount: 2,
    unseenCount: 0,
    lastActivity: 100,
    authority: "current",
    taskVersion,
    hasSessions: true,
  };
}

function welcomeFrame(principal: string): ServerFrame {
  return {
    t: "welcome",
    protocol: 17,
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

async function flush(turns = 12) {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function primedFixture(options: {
  storage: ReturnType<typeof createMemoryCacheStorage>;
  principalStore: ReturnType<typeof fakePrincipalStore>;
  initialHash?: string;
  connected?: boolean;
}) {
  const calls: [string, string, unknown][] = [];
  const listReads: {
    input: SessionListInput;
    intentKey: string;
    resolve(page: SessionListPage): void;
  }[] = [];
  const destinationReads: {
    sessionID: string;
    resolve(value: TaskDestination | null): void;
  }[] = [];
  const defaultReads: {
    directory: string;
    preferred?: string;
    resolve(value: {
      destination: string | null;
      remembered?: import("@otk/protocol").RememberedOutcome;
      taskDestination?: TaskDestination;
    }): void;
  }[] = [];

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
    reqOptions?: unknown,
  ) => {
    calls.push(["local", method, params]);
    if (method === "sessions.list") {
      const intentKey =
        (reqOptions as { intent?: { key: string } } | undefined)?.intent?.key ??
          "";
      return new Promise<SessionListPage>((resolve) => {
        listReads.push({
          input: params as SessionListInput,
          intentKey,
          resolve,
        });
      });
    }
    if (method === "tasks.destination") {
      return new Promise<TaskDestination | null>((resolve) => {
        destinationReads.push({
          sessionID: (params as { sessionID: string }).sessionID,
          resolve,
        });
      });
    }
    if (method === "navigation.default") {
      const p = params as { directory: string; preferred?: string };
      return new Promise((resolve) => {
        defaultReads.push({
          directory: p.directory,
          preferred: p.preferred,
          resolve,
        });
      });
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
    calls,
    listReads,
    destinationReads,
    defaultReads,
    receive: (frame: ServerFrame) => receive("local", frame),
    connect() {
      store.update((draft) => {
        draft.list[0].status = "connected";
        draft.list[0].harness = "connected";
        draft.list[0].connectionVersion =
          (draft.list[0].connectionVersion ?? 0) + 1;
      });
    },
    stop() {
      navigation.stop();
      session.stop();
      resources.stop();
    },
  };
}

Deno.test("2.318b projectOrder and programs preserve seeded preview across welcome until live frames or clearSeed", () => {
  const order = createProjectOrder();
  const cachedOrder: ProjectOrderFrame = {
    t: "projects.order",
    revision: 3,
    projects: [{ id: "proj-a", directories: ["/alpha"] }],
  };
  order.seed(cachedOrder);
  assertEquals(order.ready, false);
  assertEquals(order.hasData, true);
  assertEquals(order.slot("/alpha")?.id, "proj-a");

  // Same-principal welcome must keep seeded preview intact until live frame arrives.
  order.receive(welcomeFrame("alice"));
  assertEquals(order.ready, false);
  assertEquals(order.hasData, true);
  assertEquals(
    order.slot("/alpha")?.id,
    "proj-a",
    "seeded projectOrder must survive welcome before live projects.order",
  );

  // Principal mismatch clears seeded preview explicitly.
  order.clearSeed();
  assertEquals(order.hasData, false);
  assertEquals(order.slot("/alpha"), undefined);

  const programs = createPrograms();
  const cachedPrograms: ProgramsFrame = {
    t: "programs",
    revision: 5,
    auto: true,
    programs: [{
      id: "prog-1",
      name: "Work",
      named: true,
      origin: "user",
    }],
    members: { "proj-a": { program: "prog-1", by: "user" } },
  };
  programs.seed!(cachedPrograms);
  assertEquals(programs.ready, false);
  assertEquals(programs.hasData, true);
  assertEquals(programs.member("proj-a")?.id, "prog-1");

  programs.receive(welcomeFrame("alice"));
  assertEquals(programs.ready, false);
  assertEquals(programs.hasData, true);
  assertEquals(
    programs.member("proj-a")?.id,
    "prog-1",
    "seeded programs must survive welcome before live programs frame",
  );

  programs.clearSeed!();
  assertEquals(programs.hasData, false);
  assertEquals(programs.member("proj-a"), undefined);
});

Deno.test("2.318b inbox seeded project tasks populate projectTasks, survive welcome, and clear on clearSeed", () => {
  const inbox = createInbox({
    call: () => Promise.resolve(undefined as never),
  });
  const task: TaskRecord = {
    id: "task-a",
    directory: "/alpha",
    name: "Task A",
    order: 0,
    sessions: ["tstv1-a"],
  };
  try {
    inbox.seed!({
      projects: [{
        directory: "/alpha",
        added: true,
        inactive: false,
        lastVisit: 1,
      }],
      summaries: { "/alpha": summary("/alpha") },
      tasks: [task],
    });
    assertEquals(inbox.state.ready, false);
    assertEquals(
      inbox.projectTasks("/alpha")?.map((t) => t.id),
      ["task-a"],
      "seeded tasks must populate projectTasks before live inbox.snapshot",
    );

    // Welcome resets live transport authority without discarding seeded task preview.
    inbox.receive(welcomeFrame("alice"));
    assertEquals(inbox.state.ready, false);
    assertEquals(
      inbox.projectTasks("/alpha")?.map((t) => t.id),
      ["task-a"],
      "seeded projectTasks must survive welcome until live inbox.snapshot or clearSeed",
    );

    // Principal mismatch wipes seeded tasks cleanly.
    inbox.clearSeed!();
    assertEquals(inbox.projectTasks("/alpha"), undefined);
    assertEquals(inbox.state.inbox.tasks, []);
  } finally {
    inbox.stop();
  }
});

Deno.test("2.318b selected session paints LocalCache transcript before welcome without admitting live RPC", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const cache = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  cache.setPrincipal("alice");
  await cache.saveTranscript("tstv1-cached", [
    cachedMsg("m1", "Cached reply on cold boot", "tstv1-cached"),
  ]);

  const reloaded = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 200,
  });
  const calls: string[] = [];
  const conn = {
    attention: new RequestLifetimes(),
    subscribe() {},
    supports: () => false,
    rpc: {
      call(method: string) {
        calls.push(method);
        return new Promise(() => {});
      },
    },
  } as unknown as SidecarConnection;

  const session = createSession(
    () => conn,
    () => undefined,
    undefined,
    undefined,
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    () => reloaded,
  );
  try {
    session.open({ sidecarId: "local", sessionID: "tstv1-cached" });
    await flush();
    assertEquals(calls, [], "must not issue live RPC before welcome");
    assertEquals(
      session.state.content.messages.map((m) => m.id),
      ["m1"],
      "selected session must paint LocalCache transcript preview on frame 0",
    );
    assertEquals(session.state.catalogReady, true);
    assertEquals(session.state.loading, false);
  } finally {
    session.stop();
    reloaded.close();
    cache.close();
  }
});

Deno.test("2.318b pure helpers: patchCachedProject, mergeCachedProjectSessions, selectCachedSessionPreview, cachedProjectSessionRows", () => {
  const taskA: TaskRecord = {
    id: "t-a",
    directory: "/alpha",
    name: "Task A",
    order: 0,
    sessions: ["tstv1-a"],
  };
  const sA: SessionStructure = {
    id: "tstv1-a",
    directory: "/alpha",
    title: "Session A",
    timeCreated: 10,
  };
  const sB: SessionStructure = {
    id: "tstv1-b",
    directory: "/alpha",
    title: "Session B",
    timeCreated: 20,
  };
  const sWt: SessionStructure = {
    id: "tstv1-wt",
    directory: "/alpha-wt",
    title: "Worktree",
    timeCreated: 30,
  };

  const patched = patchCachedProject("/alpha", undefined, {
    tasks: [taskA],
    recentSessions: [sA],
  });
  assertEquals(patched.directory, "/alpha");
  assertEquals(patched.tasks.map((t) => t.id), ["t-a"]);
  assertEquals(patched.recentSessions.map((s) => s.id), ["tstv1-a"]);
  assertEquals(patched.taskVersion, -1);

  const mergedMain = mergeCachedProjectSessions(
    [sA, sWt],
    "/alpha",
    "/alpha",
    [sB, sA],
    10,
  );
  assertEquals(mergedMain.map((s) => s.id), ["tstv1-b", "tstv1-a", "tstv1-wt"]);

  const mergedWt = mergeCachedProjectSessions(
    [sA, sWt],
    "/alpha",
    "/alpha-wt",
    [{ ...sWt, title: "Worktree Updated" }],
    10,
  );
  assertEquals(mergedWt.map((s) => [s.id, s.title]), [
    ["tstv1-a", "Session A"],
    ["tstv1-wt", "Worktree Updated"],
  ]);

  const cached: CachedProject = {
    ...patched,
    recentSessions: [sA],
    taskSessions: { "t-a": [sA], "t-extra": [sB] },
    savedAt: 1,
  };
  const rows = cachedProjectSessionRows(cached, "/alpha");
  assertEquals(rows.map((r) => r.id), ["tstv1-a", "tstv1-b"]);
  assertEquals(rows[0].hierarchy?.taskID, "t-a");

  const sessionPreview = selectCachedSessionPreview([cached], "tstv1-a");
  assertEquals(sessionPreview?.sessionID, "tstv1-a");
  assertEquals(sessionPreview?.destination.task?.id, "t-a");
  assertEquals(sessionPreview?.destination.directory, "/alpha");

  const childPreview = selectCachedSessionPreview(
    [cached],
    "tstv1-child",
    [],
    "tstv1-a",
  );
  assertEquals(childPreview?.sessionID, "tstv1-child");
  assertEquals(childPreview?.destination.task?.id, "t-a");
  assertEquals(childPreview?.destination.hierarchy.rootID, "tstv1-a");

  // Proxy-wrapped values (such as SolidJS store slices) must strip cleanly before structuredClone / IDB put.
  const proxiedLocations = new Proxy(
    [
      new Proxy({
        sidecarId: "local",
        directory: "/alpha",
        sessionID: "tstv1-a",
      }, {}),
    ],
    {},
  );
  assertEquals(toPlainCacheValue({ projectLocations: proxiedLocations }), {
    projectLocations: [{
      sidecarId: "local",
      directory: "/alpha",
      sessionID: "tstv1-a",
    }],
  });
});

Deno.test("2.318b eager mount hydration paints projects, tasks, session rows, and active transcript before welcome, writes through sessions.list, and isolates principal mismatch", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const primer = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  primer.setPrincipal("alice");
  const taskA: TaskRecord = {
    id: "task-a",
    directory: "/alpha",
    name: "Task A",
    order: 0,
    sessions: ["tstv1-a"],
  };
  const sA: SessionStructure = {
    id: "tstv1-a",
    directory: "/alpha",
    title: "Session A",
    timeCreated: 10,
  };
  const sB: SessionStructure = {
    id: "tstv1-b",
    directory: "/alpha",
    title: "Session B",
    timeCreated: 20,
  };
  await primer.saveRoster({
    projects: [{
      directory: "/alpha",
      added: true,
      inactive: false,
      lastVisit: 10,
    }],
    summaries: { "/alpha": summary("/alpha", 1) },
    projectOrder: {
      t: "projects.order",
      revision: 1,
      projects: [{ id: "p-alpha", directories: ["/alpha"] }],
    },
    programs: {
      t: "programs",
      revision: 1,
      auto: false,
      programs: [],
      members: {},
    },
    projectLocations: [{
      sidecarId: "local",
      directory: "/alpha",
      sessionID: "tstv1-a",
    }],
  });
  await primer.saveProject({
    directory: "/alpha",
    tasks: [taskA],
    recentSessions: [sA, sB],
    taskVersion: 1,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 100,
    sessionCount: 2,
    scopesKey: "/alpha",
    recentLimit: 10,
  });
  await primer.saveTranscript("tstv1-a", [
    cachedMsg("m-cached", "Cached transcript line", "tstv1-a"),
  ]);
  primer.close();

  // 1. Cold reload of session URL while disconnected (before welcome).
  const f = primedFixture({
    storage,
    principalStore,
    initialHash: "#/local/tstv1-a",
    connected: false,
  });
  try {
    f.navigation.start();
    await flush();

    // Projects, tasks, session rows, and active transcript all paint BEFORE welcome.
    assertEquals(f.resources.projectsReady(), false);
    assertEquals(
      f.resources.projects(1000).map((p) => p.directory),
      ["/alpha"],
    );
    assertEquals(
      f.resources.inbox("local").projectTasks("/alpha")?.map((t) => t.id),
      ["task-a"],
    );
    const collection = f.resources.sessionCollection({
      sidecarId: "local",
      directory: "/alpha",
    });
    assertEquals(collection.state.tag, "loading");
    assertEquals(
      collection.rows.filter((r) => r.kind === "session").map((r) => r.id),
      ["tstv1-a", "tstv1-b"],
    );
    assertEquals(f.navigation.state.project?.directory, "/alpha");
    assertEquals(f.navigation.destinationLoad(), undefined);
    assertEquals(f.session.state.selection?.sessionID, "tstv1-a");
    assertEquals(
      f.session.state.content.messages.map((m) => m.id),
      ["m-cached"],
    );

    // 2. Same-principal welcome preserves all seeded previews until live frames arrive.
    f.connect();
    f.receive(welcomeFrame("alice"));
    await flush();
    // observeView during a cached session restore defers seen bookkeeping until
    // tasks.destination settles, then replays it immediately upon settlement.
    f.navigation.observeView({
      selected: { sidecarId: "local", sessionID: "tstv1-a" },
      directory: "/alpha",
      loading: false,
      settings: false,
      connected: true,
      finish: 100,
      unseen: true,
    });
    assertEquals(
      f.calls.filter((call) => call[1] === "sessions.seen"),
      [],
      "seen acknowledgement must wait for live destination settlement",
    );
    assertEquals(f.destinationReads.length, 1);
    f.destinationReads[0].resolve({
      directory: "/alpha",
      hierarchy: projectSessionHierarchy(
        [{ id: "tstv1-a", directory: "/alpha" }],
        [taskA],
      ).get("tstv1-a")!,
      task: taskA,
    });
    await flush();
    // One RPC carries two meanings: the viewed-save receipt (terminal 0) and a
    // finish acknowledgement (terminal > 0). Count meanings, not calls.
    const seenCalls = (finish: boolean) =>
      f.calls.filter((call) =>
        call[1] === "sessions.seen" &&
        ((call[2] as { terminal?: number }).terminal ?? 0) > 0 === finish
      ).map((call) => call[2]);
    assertEquals(
      seenCalls(false),
      [{ sessionID: "tstv1-a", terminal: 0 }],
      "deferred observeView must replay the viewed-save receipt immediately after live destination settles",
    );
    assertEquals(
      seenCalls(true),
      [],
      "finish acknowledgement must remain fenced while entities are stale",
    );
    // Once selectedEntity marks tstv1-a fresh on the live connection, observeView acknowledges the finish.
    f.receive({
      t: "inbox.selectedEntity",
      epoch: f.resources.sidecars.connection("local").viewEpoch,
      generation: "g-live",
      entityRevision: 1,
      sessionID: "tstv1-a",
      value: {
        kind: "session",
        id: "tstv1-a",
        state: "finished",
        previous: "working",
        terminal: 100,
        counts: { blocked: 0, working: 0, finished: 1, unseen: 1 },
      },
    });
    f.navigation.observeView({
      selected: { sidecarId: "local", sessionID: "tstv1-a" },
      directory: "/alpha",
      loading: false,
      settings: false,
      connected: true,
      finish: 100,
      unseen: true,
    });
    await flush();
    assertEquals(
      seenCalls(true).length,
      1,
      "finish acknowledgement must fire once selectedEntity makes the session fresh",
    );
    assertEquals(
      f.resources.projects(1000).map((p) => p.directory),
      ["/alpha"],
    );
    assertEquals(
      f.resources.inbox("local").projectTasks("/alpha")?.map((t) => t.id),
      ["task-a"],
    );
    assertEquals(
      f.resources.sessionCollection({
        sidecarId: "local",
        directory: "/alpha",
      }).rows.filter((r) => r.kind === "session").map((r) => r.id),
      ["tstv1-a", "tstv1-b"],
    );
    assertEquals(
      f.session.state.content.messages.map((m) => m.id),
      ["m-cached"],
    );

    // 3. Live sessions.list completion replaces seeded preview and writes through to LocalCache.
    const liveRow: SessionStructure = {
      id: "tstv1-live",
      directory: "/alpha",
      title: "Live Session",
      timeCreated: 99,
      hierarchy: projectSessionHierarchy(
        [{ id: "tstv1-live", directory: "/alpha" }],
        [taskA],
      ).get("tstv1-live"),
    };
    const latestList = f.listReads.at(-1)!;
    latestList.resolve({
      items: [liveRow],
      older: null,
      load: {
        id: latestList.intentKey,
        scope: { kind: "project-sessions", directory: "/alpha" },
        boundary: { kind: "page", limit: 20 },
        generation: "g1",
        revision: 1,
        state: "complete",
      },
    });
    await flush();
    assertEquals(
      f.resources.localCache?.("local").project("/alpha")?.recentSessions.map((
        s,
      ) => s.id),
      ["tstv1-live"],
    );
  } finally {
    f.stop();
  }

  // 4. Strict principal-mismatch isolation: reload as alice, then welcome as bob wipes everything.
  const isolated = primedFixture({
    storage,
    principalStore,
    initialHash: "#/local/tstv1-a",
    connected: false,
  });
  try {
    isolated.navigation.start();
    await flush();
    assertEquals(
      isolated.resources.projects(1000).map((p) => p.directory),
      ["/alpha"],
    );
    assertEquals(isolated.session.state.content.messages.map((m) => m.id), [
      "m-cached",
    ]);

    isolated.connect();
    isolated.receive(welcomeFrame("bob"));
    await flush();

    assertEquals(isolated.resources.projects(1000), []);
    assertEquals(
      isolated.resources.inbox("local").projectTasks("/alpha"),
      undefined,
    );
    const afterSwitch = isolated.resources.sessionCollection({
      sidecarId: "local",
      directory: "/alpha",
    });
    assertEquals(afterSwitch.rows, []);
    assertEquals(afterSwitch.state.value, undefined);
    assertEquals(isolated.session.state.content.messages, []);
    assertEquals(isolated.navigation.state.project, undefined);
    assertEquals(isolated.navigation.destinationLoad()?.phase, "loading");
  } finally {
    isolated.stop();
  }
});

Deno.test("2.318b project URL paints cached project preview from persisted projectLocations before connected/locationsReady and reconciles on live navigation.default", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const primer = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
    now: () => 100,
  });
  primer.setPrincipal("alice");
  const taskA: TaskRecord = {
    id: "task-a",
    directory: "/alpha",
    name: "Task A",
    order: 0,
    sessions: ["tstv1-preferred", "tstv1-newer"],
  };
  await primer.saveRoster({
    projects: [{
      directory: "/alpha",
      added: true,
      inactive: false,
      lastVisit: 10,
    }],
    summaries: { "/alpha": summary("/alpha", 1) },
    projectOrder: {
      t: "projects.order",
      revision: 1,
      projects: [{ id: "p-alpha", directories: ["/alpha"] }],
    },
    programs: {
      t: "programs",
      revision: 1,
      auto: false,
      programs: [],
      members: {},
    },
    projectLocations: [{
      sidecarId: "local",
      directory: "/alpha",
      sessionID: "tstv1-preferred",
    }],
  });
  await primer.saveProject({
    directory: "/alpha",
    tasks: [taskA],
    recentSessions: [
      {
        id: "tstv1-newer",
        directory: "/alpha",
        title: "Newer",
        timeCreated: 20,
      },
      {
        id: "tstv1-preferred",
        directory: "/alpha",
        title: "Preferred",
        timeCreated: 10,
      },
    ],
    taskVersion: 1,
    tasksPageSize: 50,
    tasksComplete: true,
    tasksCursor: null,
    lastActivity: 100,
    sessionCount: 2,
    scopesKey: "/alpha",
    recentLimit: 10,
  });
  primer.close();

  const f = primedFixture({
    storage,
    principalStore,
    initialHash: "#project/local/%2Falpha",
    connected: false,
  });
  try {
    f.navigation.start();
    await flush();

    // Before connected or prefs/locationsReady, persisted projectLocations picks tstv1-preferred.
    assertEquals(f.session.state.selection?.sessionID, "tstv1-preferred");
    assertEquals(f.navigation.destinationLoad(), undefined);
    assertEquals(f.defaultReads.length, 0);

    // Once connected + prefs arrive, live navigation.default runs and reconciles (e.g. empty project).
    f.connect();
    f.receive(welcomeFrame("alice"));
    f.receive({
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: {
          ...DEFAULT_PREFS.shellLayout,
          projectLocations: [],
        },
      },
    });
    await flush();
    assertEquals(f.defaultReads.length, 1);
    f.defaultReads[0].resolve({ destination: null });
    await flush();
    assertEquals(f.session.state.selection, undefined);
    assertEquals(f.navigation.state.project?.directory, "/alpha");
  } finally {
    f.stop();
  }

  // If live navigation.default returns remembered="unproven" (retain) after a
  // pre-connection cached preview, clear the unverified preview and show unavailable/Retry.
  const retained = primedFixture({
    storage,
    principalStore,
    initialHash: "#project/local/%2Falpha",
    connected: false,
  });
  try {
    retained.navigation.start();
    await flush();
    assertEquals(
      retained.session.state.selection?.sessionID,
      "tstv1-preferred",
    );
    assertEquals(retained.navigation.destinationLoad(), undefined);

    retained.connect();
    retained.receive(welcomeFrame("alice"));
    // An index.snapshot arriving before prefs must NOT trigger reconcileMembership -> remember()
    // and overwrite the server's persisted projectLocations!
    retained.receive({
      t: "index.snapshot",
      rev: 0,
      entries: [{
        id: "tstv1-preferred",
        directory: "/alpha",
        projectID: "p-alpha",
        title: "Preferred",
        status: "idle",
        archived: false,
        timeCreated: 10,
        timeUpdated: 20,
        digest: { state: "ready", revision: 1, turns: {} },
        attention: {
          permissions: 0,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
        hierarchy: projectSessionHierarchy(
          [{ id: "tstv1-preferred", directory: "/alpha" }],
          [],
        ).get("tstv1-preferred"),
      }],
    });
    retained.navigation.observeView({
      selected: { sidecarId: "local", sessionID: "tstv1-preferred" },
      directory: "/alpha",
      loading: false,
      settings: false,
      connected: true,
      finish: 100,
      unseen: true,
    });
    retained.receive({
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: {
          ...DEFAULT_PREFS.shellLayout,
          projectLocations: [{
            sidecarId: "local",
            directory: "/alpha",
            sessionID: "tstv1-missing",
          }],
        },
      },
    });
    await flush();
    assertEquals(retained.defaultReads.length, 1);
    assertEquals(retained.defaultReads[0].preferred, "tstv1-missing");
    assertEquals(
      retained.calls.filter((call) => call[1] === "layout.location"),
      [],
    );
    retained.defaultReads[0].resolve({
      destination: null,
      remembered: "unproven",
    });
    await flush();
    assertEquals(retained.session.state.selection, undefined);
    assertEquals(retained.navigation.destinationLoad()?.phase, "unavailable");
  } finally {
    retained.stop();
  }
});
