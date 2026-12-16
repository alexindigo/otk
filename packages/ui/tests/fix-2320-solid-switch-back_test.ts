// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type ClientSidecars,
  createCurrentClient,
  createDrafts,
  createIndex,
  createInputGuard,
  createServerResources,
  createSession,
  createSessionActions,
  createShellNavigation,
  SidecarConnection,
  type SidecarState,
} from "@otk/client";
import {
  DEFAULT_PREFS,
  entityKey,
  type IndexEntry,
  projectSessionHierarchy,
  type ProjectSummary,
  type ServerFrame,
  type TaskDestination,
  type TaskRecord,
} from "@otk/protocol";
import { createEffect, createRoot, flush as solidFlush } from "solid-js";
import { solidState } from "../state/binding.ts";

function summary(directory: string): ProjectSummary {
  return {
    directory,
    status: "none",
    sessionCount: 1,
    unseenCount: 0,
    lastActivity: 100,
    authority: "current",
    scopes: [directory],
    topology: {
      repoID: `repo:${directory}`,
      leafDirectory: directory,
      canonicalRoot: directory,
    },
  };
}

function entry(id: string, directory: string, tasks: TaskRecord[]): IndexEntry {
  const base: IndexEntry = {
    id,
    directory,
    title: id,
    projectID: `repo:${directory}`,
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle",
    digest: { state: "digesting", revision: 0, turns: {} },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  return {
    ...base,
    hierarchy: projectSessionHierarchy([base], tasks).get(id),
  };
}

function task(id: string, sessionID: string, directory: string): TaskRecord {
  return { id, name: id, directory, order: 0, sessions: [sessionID] };
}

async function settleSolid(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i++) {
    solidFlush();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function verifySolidSwitchBack(): Promise<void> {
  const projectA = { sidecarId: "local", directory: "/alpha" };
  const projectB = { sidecarId: "local", directory: "/beta" };
  const taskA = task("t-a", "tstv1-a", "/alpha");
  const taskB = task("t-b", "tstv1-b", "/beta");
  const rowA = entry("tstv1-a", "/alpha", [taskA]);
  const rowB = entry("tstv1-b", "/beta", [taskB]);

  const sidecarStore = solidState<{ list: SidecarState[] }>({
    list: [{
      id: "local",
      baseUrl: "http://127.0.0.1:1502",
      label: "Local",
      status: "connected",
      harness: "connected",
      capabilities: ["history", "models"],
      connectionVersion: 1,
    }],
  });
  let viewEpoch = 1;
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  Object.defineProperty(connection, "viewEpoch", {
    get: () => viewEpoch,
    configurable: true,
  });
  connection.view = () => {
    viewEpoch++;
  };
  connection.send = () => {};
  connection.rpc.call = ((method: string, params: unknown) => {
    if (method === "tasks.destination") {
      const { sessionID } = params as { sessionID: string };
      const isA = sessionID === rowA.id;
      return Promise.resolve({
        directory: isA ? "/alpha" : "/beta",
        hierarchy: isA ? rowA.hierarchy! : rowB.hierarchy!,
        task: isA ? taskA : taskB,
      });
    }
    return Promise.resolve(null);
  }) as SidecarConnection["rpc"]["call"];

  const index = createIndex(solidState);
  let receive!: (id: string, frame: ServerFrame) => boolean | void;
  const sidecars: ClientSidecars = {
    state: sidecarStore.state,
    subscribe: sidecarStore.subscribe,
    connection: () => connection,
    start() {},
    stop() {
      connection.stop();
    },
    add: () => Promise.resolve("added"),
    remove() {},
  };
  const resources = createServerResources({
    index,
    factory: solidState,
    sidecars(listener) {
      receive = listener;
      return sidecars;
    },
  });
  const session = createSession(
    () => connection,
    (id, sessionID) => resources.entry(id, sessionID),
    solidState,
    undefined,
    false,
    (id) => resources.indexChanges(id),
    undefined,
    (id) => resources.inbox(id).entities,
  );
  resources.observe({
    frame(id, frame, accepted) {
      if (accepted) session.receive(id, frame);
    },
  });
  const drafts = createDrafts(solidState);
  const current = createCurrentClient(
    () => session.state.selection,
    () => connection,
  );
  const actions = createSessionActions({
    resources,
    session,
    current,
    factory: solidState,
  });
  const guard = createInputGuard({
    drafts,
    key: actions.key,
    confirm: () => true,
  });
  const location = { hash: "", search: "", pathname: "/" };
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
    factory: solidState,
    presence: () => ({ focused: true, visible: true }),
    confirm: () => true,
    forkReplyTime: () => "now",
    environment: {
      location,
      history,
      listen: () => () => {},
    },
  });

  const summaries = {
    "/alpha": summary("/alpha"),
    "/beta": summary("/beta"),
  };
  const projects = [
    { directory: "/alpha", added: true, inactive: false, lastVisit: 2 },
    { directory: "/beta", added: true, inactive: false, lastVisit: 1 },
  ];
  const openedEntities = {
    [entityKey("session", rowA.id)]: {
      kind: "session" as const,
      id: rowA.id,
      state: "none" as const,
      previous: "none" as const,
      counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      opened: true as const,
      openedAt: 1,
    },
    [entityKey("session", rowB.id)]: {
      kind: "session" as const,
      id: rowB.id,
      state: "none" as const,
      previous: "none" as const,
      counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      opened: true as const,
      openedAt: 2,
    },
  };

  let rev = 0;
  let inboxRev = 0;
  const scopeSnapshot = (
    proj: typeof projectA,
    tasks: TaskRecord[],
    entries: IndexEntry[],
  ) => {
    resources.scope(proj);
    receive("local", {
      t: "inbox.snapshot",
      epoch: viewEpoch,
      generation: "g-solid",
      revision: ++inboxRev,
      inbox: {
        projects,
        tasks,
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries,
        entities: openedEntities,
      },
    });
    receive("local", {
      t: "index.snapshot",
      epoch: viewEpoch,
      rev: ++rev,
      entries,
    });
  };

  const destA: TaskDestination = {
    directory: "/alpha",
    hierarchy: rowA.hierarchy!,
    task: taskA,
  };
  const destB: TaskDestination = {
    directory: "/beta",
    hierarchy: rowB.hierarchy!,
    task: taskB,
  };

  try {
    receive("local", {
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: {
          ...DEFAULT_PREFS.shellLayout,
          projectLocations: [
            { sidecarId: "local", directory: "/alpha", sessionID: rowA.id },
            { sidecarId: "local", directory: "/beta", sessionID: rowB.id },
          ],
        },
      },
    });
    navigation.start();

    // 1. Visit A -> retain /alpha projectTasks and settle on tstv1-a.
    scopeSnapshot(projectA, [taskA], [rowA]);
    resources.projectSession = () =>
      Promise.resolve({ destination: rowA.id, taskDestination: destA });
    navigation.openProject(projectA);
    await settleSolid();
    assertEquals(session.state.selection?.sessionID, rowA.id);

    // 2. Switch A -> B (history keeps rowA initially).
    resources.projectSession = () =>
      Promise.resolve({ destination: rowB.id, taskDestination: destB });
    navigation.openProject(projectB);
    await settleSolid();
    scopeSnapshot(projectB, [taskB], [rowA, rowB]);
    await settleSolid();
    assertEquals(session.state.selection?.sessionID, rowB.id);

    // 3. Switch B -> A(1), then A -> B where o.index evicts rowA (history.back lost #/local/tstv1-a).
    resources.projectSession = () =>
      Promise.resolve({ destination: rowA.id, taskDestination: destA });
    navigation.openProject(projectA);
    await settleSolid();
    assertEquals(session.state.selection?.sessionID, rowA.id);

    resources.projectSession = () =>
      Promise.resolve({ destination: rowB.id, taskDestination: destB });
    navigation.openProject(projectB);
    await settleSolid();
    scopeSnapshot(projectB, [taskB], [rowB]);
    await settleSolid();
    assertEquals(session.state.selection?.sessionID, rowB.id);
    assertEquals(resources.metadataEntry("local", rowA.id), undefined);

    // 4. Switch B -> A(2) while navigation.default is held in-flight under REAL solidState!
    // Before the fix, SolidJS v2 createStore pending-backing reads still saw rowB in
    // session.state.selection, skipped cachedProjectPreview, and flashed "Loading sessions...".
    const heldDefault = Promise.withResolvers<
      { destination: string | null; taskDestination?: TaskDestination }
    >();
    resources.projectSession = () => heldDefault.promise;
    navigation.openProject(projectA);
    await settleSolid();

    assertEquals(
      session.state.selection?.sessionID,
      rowA.id,
      "B->A(2) under real solidState must paint cachedProjectPreview immediately",
    );
    assertEquals(
      navigation.state.destinationLoad,
      undefined,
      "B->A(2) under real solidState must not commit destinationLoad=loading",
    );
    assertEquals(navigation.destinationLoad(), undefined);
    assertEquals(navigation.pane().session?.sessionID, rowA.id);

    heldDefault.resolve({ destination: rowA.id, taskDestination: destA });
    await settleSolid();
    assertEquals(session.state.selection?.sessionID, rowA.id);
    assertEquals(navigation.destinationLoad(), undefined);

    // 5. Clicking the already-active project under real solidState must not blank selection.
    scopeSnapshot(projectA, [taskA], [rowA]);
    await settleSolid();
    const heldSame = Promise.withResolvers<
      { destination: string | null; taskDestination?: TaskDestination }
    >();
    resources.projectSession = () => heldSame.promise;
    navigation.openProject(projectA);
    await settleSolid();
    assertEquals(
      session.state.selection?.sessionID,
      rowA.id,
      "same-project re-click under real solidState must preserve selection",
    );
    assertEquals(navigation.destinationLoad(), undefined);
    heldSame.resolve({ destination: rowA.id, taskDestination: destA });
    await settleSolid();

    // 6. Cold disconnected project route with an effect tracking destinationLoad -> observeView
    // must settle without re-triggering loadDestination in an infinite microtask loop.
    sidecarStore.update((draft) => {
      draft.list[0].status = "connecting";
      draft.list[0].harness = "connecting";
    });
    await settleSolid();
    let effectRuns = 0;
    const stopEffect = createRoot((dispose) => {
      createEffect(
        () => {
          void navigation.state.destinationLoad;
          const proj = navigation.state.project;
          return proj && !session.state.selection
            ? {
              selected: undefined,
              directory: proj.directory,
              loading: false,
              settings: false,
              connected: false,
              finish: 0,
            }
            : undefined;
        },
        (view) => {
          if (!view) return;
          effectRuns++;
          if (effectRuns > 10) {
            throw new Error(
              "Infinite destinationLoad -> observeView effect loop",
            );
          }
          navigation.observeView(view);
        },
      );
      return dispose;
    });
    try {
      navigation.openProject({
        sidecarId: "local",
        directory: "/cold-uncached",
      });
      await settleSolid(10);
      assertEquals(navigation.state.destinationLoad?.phase, "loading");
      assertEquals(effectRuns <= 3, true);
    } finally {
      stopEffect();
    }
  } finally {
    navigation.stop();
    session.stop();
    resources.stop();
    connection.stop();
  }
}

if (import.meta.main) {
  await createRoot(async (dispose) => {
    try {
      await verifySolidSwitchBack();
    } finally {
      dispose();
    }
  });
} else {
  Deno.test("2.320 R11 solidState B->A -> A->B -> B->A(2) switch-back with index eviction never flashes destinationLoad", async () => {
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}
