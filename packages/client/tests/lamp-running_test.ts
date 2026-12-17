// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  entityKey,
  type EntityState,
  type InboxSnapshot,
  type IndexMetadata,
  taskEntityID,
  type TaskRecord,
} from "@otk/protocol";
import {
  combinedLamp,
  createEntityStateStore,
  createTabs,
  createTaskNavigation,
  entityWorking,
  lampRunning,
  presentedEntity,
} from "@otk/client";

const zeroCounts = { blocked: 0, working: 0, finished: 0, unseen: 0 };

function makeEntity(
  kind: EntityState["kind"],
  id: string,
  state: EntityState["state"],
  extra: Partial<EntityState> = {},
): EntityState {
  return {
    kind,
    id,
    state,
    previous: state,
    counts: {
      blocked: state === "blocked" ? 1 : 0,
      working: state === "working" ? 1 : 0,
      finished: state === "finished" ? 1 : 0,
      unseen: state === "finished" ? 1 : 0,
    },
    ...extra,
  };
}

Deno.test("entityWorking reflects authoritative running work without counting terminal-only dependencies or paused blockers", () => {
  assertEquals(entityWorking(undefined), false);
  assertEquals(
    entityWorking(
      makeEntity("task", "task/1", "blocked", {
        counts: { blocked: 1, working: 1, finished: 0, unseen: 0 },
      }),
    ),
    true,
  );
  assertEquals(
    entityWorking(
      makeEntity("project", "/p", "finished", {
        counts: { blocked: 0, working: 2, finished: 1, unseen: 1 },
      }),
    ),
    true,
  );
  assertEquals(
    entityWorking(
      makeEntity("checkout", "/p", "blocked", {
        counts: { ...zeroCounts, blocked: 1 },
        liveWork: true,
      }),
    ),
    true,
  );
  assertEquals(
    entityWorking(
      makeEntity("task", "task/2", "blocked", {
        counts: { ...zeroCounts, blocked: 1 },
        dependencies: 2,
      }),
    ),
    false,
  );
  assertEquals(
    entityWorking(
      makeEntity("session", "s1", "blocked", {
        counts: { ...zeroCounts, blocked: 1 },
        evidence: {
          work: true,
          permissions: 1,
          questions: 0,
          descendants: { ...zeroCounts },
        },
      }),
    ),
    false,
  );
  assertEquals(
    entityWorking(
      makeEntity("session", "s2", "blocked", {
        counts: { ...zeroCounts, blocked: 1 },
        evidence: {
          work: false,
          permissions: 1,
          questions: 0,
          descendants: { ...zeroCounts, working: 1 },
        },
      }),
    ),
    true,
  );
  assertEquals(
    entityWorking(
      makeEntity("session", "s3", "none", {
        counts: { ...zeroCounts },
        dependencies: 1,
        terminals: { count: 1, running: 1 },
        evidence: {
          work: false,
          permissions: 0,
          questions: 0,
          descendants: { ...zeroCounts },
        },
      }),
    ),
    false,
  );
});

Deno.test("lampRunning reads both EntityLamp publications and EntityStateStore with stale fence", () => {
  assertEquals(lampRunning(undefined), false);
  assertEquals(lampRunning({ state: "blocked" }), false);
  assertEquals(lampRunning({ state: "blocked", working: true }), true);
  assertEquals(lampRunning({ state: "working", working: true }), true);

  const key = entityKey("project", "/p");
  let values: Record<string, EntityState> = {
    [key]: makeEntity("project", "/p", "finished", {
      counts: { blocked: 0, working: 1, finished: 1, unseen: 1 },
    }),
  };
  const store = createEntityStateStore({ read: () => values });
  try {
    assertEquals(lampRunning(store, key), true);
    assertEquals(lampRunning(store, undefined), false);
    assertEquals(lampRunning(undefined, key), false);

    store.stale(true);
    assertEquals(lampRunning(store, key), false);
    store.stale(false);
    assertEquals(lampRunning(store, key), true);

    values = {
      [key]: makeEntity("project", "/p", "finished", {
        counts: { blocked: 0, working: 0, finished: 1, unseen: 1 },
      }),
    };
    store.observe([key], "live");
    assertEquals(lampRunning(store, key), false);
  } finally {
    store.stop();
  }
});

Deno.test("combinedLamp propagates working flag when any composed scope has running work", () => {
  const k1 = entityKey("task", "discovered//a");
  const k2 = entityKey("task", "discovered//b");
  const values: Record<string, EntityState> = {
    [k1]: makeEntity("task", "discovered//a", "blocked", {
      counts: { blocked: 1, working: 0, finished: 0, unseen: 0 },
    }),
    [k2]: makeEntity("task", "discovered//b", "working", {
      counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
    }),
  };
  const store = createEntityStateStore({ read: () => values });
  try {
    assertEquals(combinedLamp(store, [k1, k2]), {
      state: "blocked",
      working: true,
    });
    assertEquals(combinedLamp(store, [k1]), { state: "blocked" });
    store.stale(true);
    assertEquals(combinedLamp(store, [k1, k2]), { state: "none" });
  } finally {
    store.stop();
  }
});

Deno.test("createTabs and createTaskNavigation propagate lamp.working reactively when state stays non-green", () => {
  const row: IndexMetadata = {
    id: "root",
    directory: "/p",
    projectID: "p",
    title: "Root",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle",
    hierarchy: {
      familyID: "root",
      anchorID: "root",
      projectDirectory: "/p",
      ancestry: "complete",
      rootID: "root",
      rootDirectory: "/p",
      taskID: "t1",
      taskDirectory: "/p",
      mandatory: true,
      followParent: false,
      membership: {
        kind: "assigned",
        taskID: "t1",
        taskDirectory: "/p",
        rootID: "root",
      },
    },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const taskID = taskEntityID("task", "t1");
  const taskKey = entityKey("task", taskID);
  const discKey = entityKey("task", taskEntityID("discovered", "/p"));
  const sessionKey = entityKey("session", "root");
  const task: TaskRecord = {
    id: "t1",
    directory: "/p",
    name: "Mixed task",
    sessions: ["root"],
    order: 0,
  };
  const entitiesMap: Record<string, EntityState> = {
    [taskKey]: makeEntity("task", taskID, "finished", {
      counts: { blocked: 0, working: 1, finished: 1, unseen: 1 },
    }),
    [discKey]: {
      ...makeEntity("task", taskEntityID("discovered", "/p"), "blocked", {
        counts: { blocked: 1, working: 1, finished: 0, unseen: 0 },
      }),
      discovered: {
        roots: 1,
        members: 2,
        roster: [{
          id: "disc1",
          directory: "/p",
          title: "Discovered",
          timeCreated: 1,
          timeUpdated: 1,
        }],
      },
    },
    [sessionKey]: makeEntity("session", "root", "finished", {
      counts: { blocked: 0, working: 0, finished: 1, unseen: 1 },
      evidence: {
        work: false,
        permissions: 0,
        questions: 0,
        descendants: { blocked: 0, working: 1, finished: 0, unseen: 0 },
      },
    }),
  };
  const inbox: InboxSnapshot = {
    projects: [],
    tasks: [task],
    seen: {},
    finishes: {},
    pathTemplates: [],
    entities: entitiesMap,
  };
  const store = createEntityStateStore({ read: () => entitiesMap });
  const tabs = createTabs(() => Promise.reject(new Error("unused")));
  const nav = createTaskNavigation(() => task, undefined, {
    entry: () => ({ title: "Root" }),
    entities: () => store,
    opened: () => new Map([["root", {}]]),
  });
  try {
    store.observe("all", "live");
    tabs.update({ directory: "/p", entries: [row], inbox, entities: store });
    assertEquals(tabs.taskTabs()[0].lamp, { state: "finished", working: true });
    assertEquals(tabs.discovered()?.lamp, { state: "blocked", working: true });
    assertEquals(tabs.taskMembers("t1")[0].lamp, {
      state: "finished",
      working: true,
    });

    nav.accept({
      sidecarId: "local",
      directory: "/p",
      kind: "task",
      taskID: "t1",
      member: "root",
    });
    assertEquals(nav.current().crumbs[0].lamp, {
      state: "finished",
      working: true,
    });

    // Drop working count to 0 while keeping state === "finished" / "blocked"
    entitiesMap[taskKey] = makeEntity("task", taskID, "finished", {
      counts: { blocked: 0, working: 0, finished: 1, unseen: 1 },
    });
    entitiesMap[discKey] = {
      ...entitiesMap[discKey],
      counts: { blocked: 1, working: 0, finished: 0, unseen: 0 },
    };
    entitiesMap[sessionKey] = presentedEntity("session", "root", "finished");
    store.observe([taskKey, discKey, sessionKey], "live");

    assertEquals(tabs.taskTabs()[0].lamp, { state: "finished" });
    assertEquals(tabs.discovered()?.lamp, { state: "blocked" });
    assertEquals(nav.current().crumbs[0].lamp, { state: "finished" });
  } finally {
    tabs.stop();
    store.stop();
  }
});
