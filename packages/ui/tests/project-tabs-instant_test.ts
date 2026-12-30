// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createRoot, flush } from "solid-js";
import {
  DEFAULT_PREFS,
  entityKey,
  type EntityState,
  type IndexEntry,
  projectSessionHierarchy,
  type TaskDestination,
  type TaskRecord,
} from "@otk/protocol";
import {
  createCurrentClient,
  createDrafts,
  createIndex,
  createInputGuard,
  createServerResources,
  createSession,
  createSessionActions,
  createShellNavigation,
  type ProjectSelection,
  shouldShowProjectTabs,
  SidecarConnection,
  type SidecarState,
} from "@otk/client";
import { solidState } from "../state/binding.ts";

function makeEntry(
  id: string,
  directory: string,
  title: string,
  parentID?: string,
): IndexEntry {
  return {
    id,
    directory,
    ...(parentID ? { parentID } : {}),
    title,
    projectID: "p",
    archived: false,
    timeCreated: 10,
    timeUpdated: 20,
    status: "idle",
    digest: { state: "digesting", revision: 0, turns: {} },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

function openedEntity(id: string, openedAt: number): EntityState {
  return {
    kind: "session",
    id,
    state: "none",
    previous: "none",
    counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    opened: true,
    openedAt,
  };
}

async function settleSolid(turns = 4) {
  for (let i = 0; i < turns; i++) {
    flush();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

Deno.test("2.379 under real solidState, switching projects immediately shows all active tasks and all active sessions in the selected task without destinationLoad", async () => {
  await createRoot(async (dispose) => {
    const projectA: ProjectSelection = {
      sidecarId: "local",
      directory: "/alpha",
    };
    const projectB: ProjectSelection = {
      sidecarId: "local",
      directory: "/beta",
    };
    const rowA = makeEntry("tstv1-a1", "/alpha", "Alpha Session");
    const rowB1 = makeEntry("tstv1-b1", "/beta", "Port krtek desktop to QML");
    const rowB1Child = makeEntry("tstv1-b1c", "/beta", "Beta Helper", rowB1.id);
    const rowB2 = makeEntry("tstv1-b2", "/beta", "Beta Root 2");
    const rowB3 = makeEntry("tstv1-b3", "/beta", "Beta Other Task");
    const taskA: TaskRecord = {
      id: "task-a",
      directory: "/alpha",
      name: "Alpha Task",
      order: 0,
      sessions: [rowA.id],
    };
    const taskB1: TaskRecord = {
      id: "task-b1",
      directory: "/beta",
      name: "app",
      order: 0,
      sessions: [rowB1.id, rowB2.id],
    };
    const taskB2: TaskRecord = {
      id: "task-b2",
      directory: "/beta",
      name: "Beta Task 2",
      order: 1,
      sessions: [rowB3.id],
    };
    const hA = projectSessionHierarchy([rowA], [taskA]);
    const hB = projectSessionHierarchy(
      [rowB1, rowB1Child, rowB2, rowB3],
      [taskB1, taskB2],
    );

    const sidecarStore = solidState<{ list: SidecarState[] }>({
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
    const connection = new SidecarConnection("http://127.0.0.1:1502", {
      status() {},
      frame() {},
    });
    connection.send = () => {};
    connection.rpc.call = (() =>
      Promise.resolve(undefined)) as SidecarConnection["rpc"]["call"];
    const index = createIndex(solidState);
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
      factory: solidState,
      sidecars: () => sidecars,
    });
    const session = createSession(
      () => connection,
      (id, sessionID) => resources.entry(id, sessionID),
      solidState,
    );
    const drafts = createDrafts(solidState);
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
      environment: { location, history, listen: () => () => {} },
    });

    try {
      resources.receive("local", {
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
      let inboxRev = 0;
      let indexRev = 0;
      const scopeSnapshot = (
        project: ProjectSelection,
        tasks: TaskRecord[],
        entries: IndexEntry[],
        entities: Record<string, EntityState>,
      ) => {
        resources.scope(project);
        resources.receive("local", {
          t: "inbox.snapshot",
          epoch: connection.viewEpoch,
          generation: "g-solid-2379",
          revision: ++inboxRev,
          inbox: {
            ...resources.inbox("local").state.inbox,
            tasks,
            entities,
          },
        });
        resources.receive("local", {
          t: "index.snapshot",
          epoch: connection.viewEpoch,
          rev: ++indexRev,
          entries,
        });
      };

      // 1. Live on B with 2 active tasks and 3 active sessions in Task B1.
      scopeSnapshot(
        projectB,
        [taskB1, taskB2],
        [
          { ...rowB1, hierarchy: hB.get(rowB1.id)! },
          { ...rowB1Child, hierarchy: hB.get(rowB1Child.id)! },
          { ...rowB2, hierarchy: hB.get(rowB2.id)! },
          { ...rowB3, hierarchy: hB.get(rowB3.id)! },
        ],
        {
          [entityKey("session", rowB1.id)]: openedEntity(rowB1.id, 10),
          [entityKey("session", rowB1Child.id)]: openedEntity(
            rowB1Child.id,
            15,
          ),
          [entityKey("session", rowB2.id)]: openedEntity(rowB2.id, 20),
        },
      );
      await settleSolid();

      // 2. Switch B -> A and evict B from index + inbox.snapshot.
      resources.projectSession = () =>
        Promise.resolve({
          destination: rowA.id,
          taskDestination: {
            directory: "/alpha",
            hierarchy: hA.get(rowA.id)!,
            task: taskA,
          },
        });
      navigation.openProject(projectA);
      await settleSolid();
      scopeSnapshot(
        projectA,
        [taskA],
        [{ ...rowA, hierarchy: hA.get(rowA.id)! }],
        { [entityKey("session", rowA.id)]: openedEntity(rowA.id, 30) },
      );
      await settleSolid();

      // 3. Switch A -> B with navigation.default held in flight.
      const held = Promise.withResolvers<
        { destination: string | null; taskDestination?: TaskDestination }
      >();
      resources.projectSession = () => held.promise;
      navigation.openProject(projectB);
      await settleSolid();

      assertEquals(navigation.destinationLoad(), undefined);
      assertEquals(session.state.selection?.sessionID, rowB1.id);
      const tabsB = resources.tabs(projectB);
      tabsB.update(resources.tabSnapshot(projectB));
      assertEquals(
        shouldShowProjectTabs(tabsB.membershipPending(), tabsB.tabs().length),
        true,
      );
      assertEquals(
        tabsB.taskTabs().map((tab) => tab.id),
        [taskB1.id, taskB2.id],
      );
      assertEquals(
        tabsB.taskNavigation().crumbs.map((c) => [c.key, c.title]),
        [
          [rowB1.id, "Port krtek desktop to QML"],
          [rowB1Child.id, "Beta Helper"],
          [rowB2.id, "Beta Root 2"],
        ],
      );
      assertEquals(tabsB.taskNavigation().task?.name, "app");
      assertEquals(
        tabsB.taskNavigation().crumbs.some((crumb) =>
          crumb.key === tabsB.state.sessionID
        ),
        true,
      );
    } finally {
      navigation.stop();
      session.stop();
      resources.stop();
      connection.stop();
      dispose();
    }
  });
});
