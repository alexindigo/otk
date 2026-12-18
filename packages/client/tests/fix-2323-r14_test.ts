// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  ProjectSummary,
  ServerFrame,
  TaskRecord,
  ViewLease,
} from "@otk/protocol";
import {
  type ClientSidecars,
  createIndex,
  createMemoryCacheStorage,
  createServerResources,
  createState,
  LocalCache,
  MetadataHydrator,
  patchCachedProject,
  shouldFetchColdProjectTasks,
  shouldOverwriteDeliveredTasks,
  SidecarConnection,
  type SidecarState,
} from "@otk/client";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";

function fakePrincipalStore() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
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
    taskVersion: 0,
    ...overrides,
  };
}

function task(id: string, directory: string, order = 0): TaskRecord {
  return { id, directory, name: id, order, sessions: [`tstv1-${id}`] };
}

function welcomeFrame(): ServerFrame {
  return {
    t: "welcome",
    protocol: 17,
    messages: fixtureMessagePolicy,
    requests: { ...fixtureRequests(), principal: "alice" },
    sidecar: {
      version: "test",
      build: "test",
      instance: "test",
      harness: { kind: "test", version: "test", url: "" },
    },
  };
}

Deno.test("2.323 R14: MetadataHydrator.#saveDelivered heals poisoned empty taskVersion=0 cache entry when real tasks arrive", async () => {
  const storage = createMemoryCacheStorage();
  const cache = new LocalCache("http://localhost:1503", {
    storage,
    principalStore: fakePrincipalStore(),
    now: () => 10,
  });
  cache.setPrincipal("alice");
  await cache.saveProject(
    patchCachedProject(
      "/poisoned",
      undefined,
      {
        tasks: [],
        taskVersion: 0,
        tasksPageSize: 50,
        tasksComplete: true,
        tasksCursor: null,
      },
      "/poisoned",
    ),
  );
  const hydrator = new MetadataHydrator({
    cache,
    settings: { recentSessionsPerProject: 10, tasksPageSize: 50 },
    rpc: {
      taskSessions: () => Promise.resolve([]),
      projectSessions: () =>
        Promise.resolve({ items: [], older: null, load: {} as never }),
      projectTasks: () => Promise.resolve([]),
    },
  });
  const real = [task("t-real", "/poisoned")];
  try {
    hydrator.deliver(
      { "/poisoned": summary("/poisoned", { taskVersion: 0 }) },
      [{ directory: "/poisoned", taskVersion: 0, tasks: real }],
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(
      cache.project("/poisoned")?.tasks.map((t) => t.id),
      ["t-real"],
      "poisoned empty cache entry must be overwritten when real tasks arrive",
    );
  } finally {
    hydrator.stop();
  }
});

Deno.test("2.323 R14: sendView coalesces same-turn historyNeighbors + scope(P) into 1 view frame for P", async () => {
  const views: Omit<ViewLease, "epoch">[] = [];
  const store = createState<{ list: SidecarState[] }>({
    list: [{
      id: "local",
      baseUrl: "http://127.0.0.1:1502",
      label: "This server",
      status: "connected",
      harness: "connected",
      capabilities: ["history"],
      connectionVersion: 1,
    }],
  });
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  connection.view = (view) => {
    views.push(view);
  };
  connection.send = () => {};
  connection.rpc.call = () => Promise.resolve(undefined) as never;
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
    index: createIndex(),
    sidecars: () => sidecars,
  });
  try {
    resources.scope({ sidecarId: "local", directory: "/old" }, ["tstv1-old"]);
    views.length = 0;

    // Simulate click-time sequence from shell.ts: historyNeighbors then scope(P).
    resources.historyNeighbors([{
      sidecarId: "local",
      sessionID: "tstv1-old",
    }]);
    resources.scope({ sidecarId: "local", directory: "/next" }, ["tstv1-next"]);
    await Promise.resolve();
    await Promise.resolve();

    assertEquals(
      views.length,
      1,
      "same-turn historyNeighbors + scope(P) must emit a single view frame",
    );
    assertEquals(views[0].directory, "/next");
    assertEquals(views[0].historyNeighbors, ["tstv1-old"]);
  } finally {
    resources.stop();
  }
});

Deno.test("2.323 R14: cold scope(P) on welcomed connection fetches tasks.list directly, populates projectTasks(P), and persists to LocalCache", async () => {
  const rpcCalls: [string, unknown][] = [];
  const coldTasks = [task("t-cold", "/cold")];
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const store = createState<{ list: SidecarState[] }>({
    list: [{
      id: "local",
      baseUrl: "http://127.0.0.1:1502",
      label: "This server",
      status: "connected",
      harness: "connected",
      capabilities: ["history"],
      connectionVersion: 1,
    }],
  });
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  connection.send = () => {};
  connection.rpc.call = ((method: string, params: unknown) => {
    rpcCalls.push([method, params]);
    if (method === "tasks.list") return Promise.resolve(coldTasks);
    if (method === "sessions.list") return new Promise(() => {});
    return Promise.resolve(undefined);
  }) as SidecarConnection["rpc"]["call"];
  const sidecars: ClientSidecars = {
    state: store.state,
    subscribe: store.subscribe,
    connection: () => connection,
    start() {},
    stop() {},
    add: () => Promise.resolve("added"),
    remove() {},
  };
  let receive!: (id: string, frame: ServerFrame) => void;
  const resources = createServerResources({
    index: createIndex(),
    localCacheOptions: () => ({
      storage,
      principalStore,
      now: () => 50,
    }),
    sidecars: (listener) => {
      receive = listener;
      return sidecars;
    },
  });
  try {
    receive("local", welcomeFrame());
    assertEquals(resources.inbox("local").projectTasks("/cold"), undefined);
    resources.scope({ sidecarId: "local", directory: "/cold" });
    for (let i = 0; i < 12; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    assertEquals(
      rpcCalls.filter(([method]) => method === "tasks.list"),
      [["tasks.list", { directory: "/cold" }]],
      "cold scope(P) must fire foreground tasks.list({ directory: P })",
    );
    assertEquals(
      resources.inbox("local").projectTasks("/cold")?.map((t) => t.id),
      ["t-cold"],
      "foreground tasks.list response must populate projectTasks(P) via mergeProjectTasks",
    );
    assertEquals(
      resources.localCache?.("local").project("/cold")?.tasks.map((t) => t.id),
      ["t-cold"],
      "foreground tasks.list response must persist tasks to LocalCache",
    );
  } finally {
    resources.stop();
  }
});

Deno.test("2.323 R14: named helpers shouldOverwriteDeliveredTasks and shouldFetchColdProjectTasks enforce invariants", () => {
  const settings = { tasksPageSize: 50 };
  const emptyPoisoned = {
    ...patchCachedProject(
      "/p",
      undefined,
      {
        tasks: [],
        taskVersion: 0,
        tasksPageSize: 50,
        tasksComplete: true,
        tasksCursor: null,
      },
      "/p",
    ),
    savedAt: 1,
  };
  assertEquals(
    shouldOverwriteDeliveredTasks(
      emptyPoisoned,
      { directory: "/p", taskVersion: 0, tasks: [task("t1", "/p")] },
      settings,
    ),
    true,
  );
  assertEquals(
    shouldOverwriteDeliveredTasks(
      emptyPoisoned,
      { directory: "/p", taskVersion: 0, tasks: [] },
      settings,
    ),
    false,
  );
  assertEquals(
    shouldFetchColdProjectTasks({
      welcomed: true,
      attached: true,
      hasProjectTasks: false,
    }),
    true,
  );
  assertEquals(
    shouldFetchColdProjectTasks({
      welcomed: false,
      attached: true,
      hasProjectTasks: false,
    }),
    false,
  );
  assertEquals(
    shouldFetchColdProjectTasks({
      welcomed: true,
      attached: true,
      hasProjectTasks: true,
    }),
    false,
  );
});
