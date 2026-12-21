// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  ProjectSummary,
  ServerFrame,
  SessionStructure,
  TaskRecord,
} from "@otk/protocol";
import { createInbox, retainProjectTasks } from "../inbox.ts";
import { createMemoryCacheStorage } from "../local-cache.ts";
import {
  createSessionLists,
  isSessionListBackgroundRefresh,
} from "../session-lists.ts";
import { isReadStateBusy } from "../collection-state.ts";
import { createIndex } from "../index.ts";
import { createState } from "../state.ts";
import { createServerResources } from "../server-resources.ts";
import type { ClientSidecars, SidecarState } from "../sidecars.ts";
import type { SidecarConnection } from "../connection.ts";
import { RequestLifetimes } from "../request-lifetime.ts";

const summary = (directory: string): ProjectSummary => ({
  directory,
  scopes: [directory],
  topology: {
    repoID: "native",
    leafDirectory: directory,
    canonicalRoot: directory,
  },
  status: "none",
  sessionCount: 1,
  unseenCount: 0,
  lastActivity: 100,
  authority: "current",
});

const task = (id: string, directory: string): TaskRecord => ({
  id,
  directory,
  name: `Task ${id}`,
  order: 0,
  sessions: [`tstv1-${id}`],
});

const welcome = (principal = "alice"): ServerFrame => ({
  t: "welcome",
  protocol: 1,
  identity: { build: "b1", instance: `inst-${Math.random()}` },
  requests: {
    principal,
    window: { id: "w1", timeoutMs: 30_000 },
  },
} as unknown as ServerFrame);

Deno.test("2.320 retainProjectTasks and Inbox preserve last-good and sibling cached tasks across live reconnect and stale-epoch snapshots", () => {
  const retained = new Map<string, TaskRecord[]>();
  const live = new Map<string, TaskRecord[]>([
    ["/alpha", [task("t-a", "/alpha")]],
  ]);
  retainProjectTasks(retained, live, { "/alpha": summary("/alpha") });
  assertEquals(retained.get("/alpha")?.map((t) => t.id), ["t-a"]);

  let epoch = 1;
  let scope: string | undefined = "/alpha";
  const inbox = createInbox(
    { call: () => Promise.resolve(undefined as never) },
    undefined,
    undefined,
    () => epoch,
    () => true,
    () => scope,
  );
  try {
    // Seed two projects before live baseline.
    inbox.seed!({
      projects: [
        { directory: "/alpha", added: true, inactive: false, lastVisit: 2 },
        { directory: "/beta", added: true, inactive: false, lastVisit: 1 },
      ],
      summaries: {
        "/alpha": summary("/alpha"),
        "/beta": summary("/beta"),
      },
      tasks: [task("t-a-cached", "/alpha"), task("t-b-cached", "/beta")],
    });
    assertEquals(inbox.tasksRevalidating?.("/alpha"), true);
    assertEquals(inbox.tasksRevalidating?.("/beta"), true);

    // Stale-epoch snapshot must NOT wipe cached tasks.
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 0,
      generation: "g0",
      revision: 0,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: { "/alpha": summary("/alpha"), "/beta": summary("/beta") },
      },
    });
    assertEquals(inbox.projectTasks("/alpha")?.map((t) => t.id), [
      "t-a-cached",
    ]);
    assertEquals(inbox.projectTasks("/beta")?.map((t) => t.id), ["t-b-cached"]);

    // Live snapshot for /alpha replaces ONLY /alpha and keeps /beta cached.
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 1,
      generation: "g1",
      revision: 1,
      inbox: {
        projects: [
          { directory: "/alpha", added: true, inactive: false, lastVisit: 2 },
          { directory: "/beta", added: true, inactive: false, lastVisit: 1 },
        ],
        tasks: [task("t-a-live", "/alpha")],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: { "/alpha": summary("/alpha"), "/beta": summary("/beta") },
      },
    });
    assertEquals(inbox.projectTasks("/alpha")?.map((t) => t.id), ["t-a-live"]);
    assertEquals(inbox.tasksRevalidating?.("/alpha"), false);
    assertEquals(inbox.projectTasks("/beta")?.map((t) => t.id), ["t-b-cached"]);
    assertEquals(inbox.tasksRevalidating?.("/beta"), true);

    // Live welcome reconnect retains last-good /alpha tasks (never drops to undefined!).
    inbox.receive(welcome("alice"));
    assertEquals(inbox.projectTasks("/alpha")?.map((t) => t.id), ["t-a-live"]);
    assertEquals(inbox.tasksRevalidating?.("/alpha"), true);
    assertEquals(inbox.projectTasks("/beta")?.map((t) => t.id), ["t-b-cached"]);

    // Snapshot arriving with scope unset must NOT wipe retained tasks.
    scope = undefined;
    epoch = 2;
    inbox.receive({
      t: "inbox.snapshot",
      epoch: 2,
      generation: "g2",
      revision: 0,
      inbox: {
        projects: [
          { directory: "/alpha", added: true, inactive: false, lastVisit: 2 },
        ],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: { "/alpha": summary("/alpha"), "/beta": summary("/beta") },
      },
    });
    assertEquals(inbox.projectTasks("/alpha")?.map((t) => t.id), ["t-a-live"]);

    // Principal mismatch wipes everything via clearSeed.
    inbox.receive(welcome("bob"));
    inbox.clearSeed!();
    assertEquals(inbox.projectTasks("/alpha"), undefined);
    assertEquals(inbox.projectTasks("/beta"), undefined);
  } finally {
    inbox.stop();
  }
});

Deno.test("2.320 isSessionListBackgroundRefresh and isReadStateBusy distinguish cold/paging loads from background refreshes", () => {
  const row: SessionStructure = {
    id: "tstv1-s1",
    directory: "/alpha",
    title: "Session 1",
    timeCreated: 10,
  };
  assertEquals(
    isSessionListBackgroundRefresh({
      covered: false,
      seeded: false,
      items: [],
      readout: { tag: "loading", value: undefined },
    }),
    false,
  );
  assertEquals(
    isSessionListBackgroundRefresh({
      covered: false,
      seeded: true,
      items: [row],
      readout: { tag: "loading", value: [row] },
    }),
    true,
  );
  assertEquals(
    isSessionListBackgroundRefresh({
      covered: true,
      seeded: false,
      items: [row],
      readout: { tag: "loading", value: [row] },
      replacement: { items: [], older: null, goal: 1 },
      pending: { before: "cursor-1" },
    }),
    true,
  );
  assertEquals(
    isSessionListBackgroundRefresh({
      covered: true,
      dirty: true,
      seeded: false,
      items: [row],
      readout: { tag: "ready", value: [row] },
    }),
    true,
  );
  assertEquals(
    isSessionListBackgroundRefresh({
      covered: true,
      seeded: false,
      items: [row],
      readout: { tag: "loading", value: [row] },
      replacement: undefined,
      pending: { before: "cursor-1" },
    }),
    false,
  );
  assertEquals(isReadStateBusy({ tag: "loading" }), true);
  assertEquals(
    isReadStateBusy({ tag: "loading", value: [row], refreshing: true }),
    false,
  );
  assertEquals(isReadStateBusy({ tag: "ready", value: [row] }), false);
});

Deno.test("2.320 ServerResources sessionCollection keeps last-good rows painted and suppresses busy loading state across live welcome and bootstrap.complete", async () => {
  const pendingLists: {
    intentKey: string;
    resolve(page: unknown): void;
  }[] = [];
  let seq = 0;
  const store = createState({
    list: [{
      id: "local",
      baseUrl: "",
      label: "Local",
      status: "connected",
      harness: "connected",
      capabilities: ["prompt"],
    } as SidecarState],
  });
  const conn = {
    base: new URL("http://127.0.0.1:1502/"),
    viewEpoch: 1,
    hydrationSettings: {
      enabled: false,
      maxProjects: 0,
      maxTasks: 0,
      maxTaskSessions: 0,
      maxRecentSessions: 0,
      concurrency: 1,
      delayMs: 0,
    },
    attention: new RequestLifetimes(),
    requests: { clientID: "c-1" },
    rpc: {
      intent: () => ({ clientID: "c-1", key: `list-${++seq}` }),
      call: (
        method: string,
        _params: unknown,
        opts?: { intent?: { key: string } },
      ) => {
        if (method === "sessions.list") {
          const deferred = Promise.withResolvers<unknown>();
          pendingLists.push({
            intentKey: opts?.intent?.key ?? "",
            resolve: deferred.resolve,
          });
          return deferred.promise;
        }
        return Promise.resolve(undefined);
      },
      ownsFailure: () => false,
    },
    view() {},
    send() {},
  } as unknown as SidecarConnection;

  let receive!: (id: string, frame: ServerFrame) => boolean | void;
  const principalData = new Map<string, string>();
  const resources = createServerResources({
    index: createIndex(),
    localCacheOptions: () => ({
      storage: createMemoryCacheStorage(),
      principalStore: {
        getItem: (k: string) => principalData.get(k) ?? null,
        setItem: (k: string, v: string) => void principalData.set(k, v),
      },
    }),
    sidecars: (onFrame) => {
      receive = onFrame;
      return {
        state: store.state,
        subscribe: store.subscribe,
        connection: () => conn,
        start() {},
        stop() {},
        add: () => Promise.resolve("local"),
        remove() {},
      } as unknown as ClientSidecars;
    },
  });
  const project = { sidecarId: "local", directory: "/alpha" };
  try {
    resources.scope(project);
    receive("local", welcome("alice"));
    receive("local", {
      t: "inbox.snapshot",
      epoch: 1,
      generation: "g1",
      revision: 0,
      inbox: {
        projects: [{
          directory: "/alpha",
          added: true,
          inactive: false,
          lastVisit: 1,
        }],
        tasks: [task("t-a", "/alpha")],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: { "/alpha": summary("/alpha") },
      },
    });
    // Cold load before sessions.list answers IS busy.
    const cold = resources.sessionCollection(project);
    assertEquals(isReadStateBusy(cold.state), true);

    // Resolve live sessions.list.
    const first = pendingLists.at(-1)!;
    first.resolve({
      items: [{
        id: "tstv1-t-a",
        directory: "/alpha",
        title: "Alpha Session",
        timeCreated: 10,
      }],
      older: null,
      load: {
        id: first.intentKey,
        scope: { kind: "project-sessions", directory: "/alpha" },
        boundary: { kind: "page", limit: 20 },
        generation: "g1",
        revision: 1,
        state: "complete",
      },
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    const ready = resources.sessionCollection(project);
    assertEquals(ready.state.tag, "ready");
    assertEquals(
      ready.rows.filter((r) => r.kind === "session").map((r) => r.id),
      ["tstv1-t-a"],
    );

    // In-place server restart: welcome + bootstrap.complete while sessions.list & inbox.snapshot are held.
    receive("local", welcome("alice"));
    assertEquals(
      resources.tabSnapshot(project).membershipPending,
      false,
      "membershipPending must stay false during live reconnect",
    );
    const afterWelcome = resources.sessionCollection(project);
    assertEquals(afterWelcome.state.tag, "loading");
    assertEquals(isReadStateBusy(afterWelcome.state), false);
    assertEquals(
      afterWelcome.rows.filter((r) => r.kind === "session").map((r) => r.id),
      ["tstv1-t-a"],
      "session rows must stay painted across welcome reconnect",
    );

    receive("local", { t: "bootstrap.complete" });
    const afterBootstrap = resources.sessionCollection(project);
    assertEquals(isReadStateBusy(afterBootstrap.state), false);
    assertEquals(
      afterBootstrap.rows.filter((r) => r.kind === "session").map((r) => r.id),
      ["tstv1-t-a"],
    );
  } finally {
    resources.stop();
  }
});

Deno.test("2.320 SessionLists refreshing() returns false during explicit scroll-tail paging", async () => {
  const pending: { key: string; resolve(page: unknown): void }[] = [];
  let seq = 0;
  const lists = createSessionLists(
    {
      intent: () => ({ clientID: "c-1", key: `k-${++seq}` }),
      call: (_m: string, _p: unknown, opts?: { intent?: { key: string } }) => {
        const d = Promise.withResolvers<unknown>();
        pending.push({ key: opts?.intent?.key ?? "", resolve: d.resolve });
        return d.promise;
      },
    } as never,
    () => 1,
  );
  try {
    const list = lists.get({ directory: "/alpha" });
    assertEquals(lists.refreshing(list), false);
    pending[0].resolve({
      items: [{
        id: "tstv1-1",
        directory: "/alpha",
        title: "One",
        timeCreated: 10,
      }],
      older: "cursor-1",
      load: {
        id: pending[0].key,
        scope: { kind: "project-sessions", directory: "/alpha" },
        boundary: { kind: "page", limit: 20 },
        generation: "g1",
        revision: 1,
        state: "complete",
      },
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();
    assertEquals(lists.confirmed(list), true);

    lists.more(list);
    assertEquals(
      lists.refreshing(list),
      false,
      "scroll-tail paging must still surface Loading sessions...",
    );
  } finally {
    lists.stop();
  }
});

Deno.test("2.320 cachedProjectPreview succeeds on switch-back from retained projectTasks and listOwner rows without localCache when state.inbox.tasks is scoped to the departing project", async () => {
  const pendingLists: {
    directory: string;
    intentKey: string;
    resolve(page: unknown): void;
  }[] = [];
  let seq = 0;
  let viewEpoch = 1;
  const store = createState({
    list: [{
      id: "local",
      baseUrl: "",
      label: "Local",
      status: "connected",
      harness: "connected",
      capabilities: ["prompt"],
    } as SidecarState],
  });
  const conn = {
    base: new URL("http://127.0.0.1:1502/"),
    get viewEpoch() {
      return viewEpoch;
    },
    hydrationSettings: {
      enabled: false,
      maxProjects: 0,
      maxTasks: 0,
      maxTaskSessions: 0,
      maxRecentSessions: 0,
      concurrency: 1,
      delayMs: 0,
    },
    attention: new RequestLifetimes(),
    requests: { clientID: "c-preview" },
    rpc: {
      intent: () => ({ clientID: "c-preview", key: `list-${++seq}` }),
      call: (
        method: string,
        params: unknown,
        opts?: { intent?: { key: string } },
      ) => {
        if (method === "sessions.list") {
          const deferred = Promise.withResolvers<unknown>();
          pendingLists.push({
            directory: (params as { directory: string }).directory,
            intentKey: opts?.intent?.key ?? "",
            resolve: deferred.resolve,
          });
          return deferred.promise;
        }
        return Promise.resolve(undefined);
      },
      ownsFailure: () => false,
    },
    view() {
      viewEpoch++;
    },
    send() {},
  } as unknown as SidecarConnection;

  let receive!: (id: string, frame: ServerFrame) => boolean | void;
  const resources = createServerResources({
    index: createIndex(),
    sidecars: (onFrame) => {
      receive = onFrame;
      return {
        state: store.state,
        subscribe: store.subscribe,
        connection: () => conn,
        start() {},
        stop() {},
        add: () => Promise.resolve("local"),
        remove() {},
      } as unknown as ClientSidecars;
    },
  });
  const projectA = { sidecarId: "local", directory: "/alpha" };
  const projectB = { sidecarId: "local", directory: "/beta" };
  try {
    // Visit project A first: receive live tasks + session list rows (no LocalCache).
    resources.scope(projectA);
    receive("local", {
      t: "inbox.snapshot",
      epoch: viewEpoch,
      generation: "g-a",
      revision: 1,
      inbox: {
        projects: [
          { directory: "/alpha", added: true, inactive: false, lastVisit: 2 },
          { directory: "/beta", added: true, inactive: false, lastVisit: 1 },
        ],
        tasks: [
          task("t-a", "/alpha"),
          task("t-foreign", "/foreign"),
        ],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: {
          "/alpha": summary("/alpha"),
          "/beta": summary("/beta"),
        },
      },
    });
    resources.sessionCollection(projectA);
    const readA = pendingLists.findLast((r) => r.directory === "/alpha")!;
    readA.resolve({
      items: [{
        id: "tstv1-t-a",
        directory: "/alpha",
        title: "Alpha Session",
        timeCreated: 10,
      }, {
        id: "tstv1-unassigned-a",
        directory: "/alpha",
        title: "Alpha Unassigned",
        timeCreated: 20,
      }],
      older: null,
      load: {
        id: readA.intentKey,
        scope: { kind: "project-sessions", directory: "/alpha" },
        boundary: { kind: "page", limit: 20 },
        generation: "g-a",
        revision: 1,
        state: "complete",
      },
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();

    // Switch to project B: state.inbox.tasks is now scoped strictly to /beta.
    resources.scope(projectB);
    receive("local", {
      t: "inbox.snapshot",
      epoch: viewEpoch,
      generation: "g-a",
      revision: 2,
      inbox: {
        projects: [
          { directory: "/alpha", added: true, inactive: false, lastVisit: 2 },
          { directory: "/beta", added: true, inactive: false, lastVisit: 3 },
        ],
        tasks: [task("t-b", "/beta")],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: {
          "/alpha": summary("/alpha"),
          "/beta": summary("/beta"),
        },
      },
    });
    assertEquals(
      resources.inbox("local").state.inbox.tasks.map((t) => t.directory),
      ["/beta"],
    );

    // Switch back B -> A: cachedProjectPreview succeeds from projectTasks + listOwner rows even without LocalCache.
    const previewPreferred = resources.cachedProjectPreview?.(
      projectA,
      "tstv1-t-a",
    );
    assertEquals(previewPreferred?.selection.sessionID, "tstv1-t-a");
    assertEquals(previewPreferred?.destination.task?.id, "t-a");

    // Also resolves an unassigned preferred session known only from in-memory listOwner rows.
    const previewUnassigned = resources.cachedProjectPreview?.(
      projectA,
      "tstv1-unassigned-a",
    );
    assertEquals(previewUnassigned?.selection.sessionID, "tstv1-unassigned-a");
    assertEquals(previewUnassigned?.destination.task, undefined);

    // Foreign tasks outside owner.scopes(resolved) are excluded.
    const previewForeign = resources.cachedProjectPreview?.(
      projectA,
      "tstv1-t-foreign",
    );
    assertEquals(previewForeign?.selection.sessionID, "tstv1-t-a");
  } finally {
    resources.stop();
  }
});

Deno.test("2.320 multi-scope projectContents keeps covered primary scope out of loading when a secondary worktree scope is uncovered and empty", async () => {
  const pendingLists: {
    directory: string;
    intentKey: string;
    resolve(page: unknown): void;
  }[] = [];
  let seq = 0;
  let viewEpoch = 1;
  const store = createState({
    list: [{
      id: "local",
      baseUrl: "",
      label: "Local",
      status: "connected",
      harness: "connected",
      capabilities: ["prompt"],
    } as SidecarState],
  });
  const conn = {
    base: new URL("http://127.0.0.1:1502/"),
    get viewEpoch() {
      return viewEpoch;
    },
    hydrationSettings: {
      enabled: false,
      maxProjects: 0,
      maxTasks: 0,
      maxTaskSessions: 0,
      maxRecentSessions: 0,
      concurrency: 1,
      delayMs: 0,
    },
    attention: new RequestLifetimes(),
    requests: { clientID: "c-wt" },
    rpc: {
      intent: () => ({ clientID: "c-wt", key: `wt-${++seq}` }),
      call: (
        method: string,
        params: unknown,
        opts?: { intent?: { key: string } },
      ) => {
        if (method === "sessions.list") {
          const deferred = Promise.withResolvers<unknown>();
          pendingLists.push({
            directory: (params as { directory: string }).directory,
            intentKey: opts?.intent?.key ?? "",
            resolve: deferred.resolve,
          });
          return deferred.promise;
        }
        return Promise.resolve(undefined);
      },
      ownsFailure: () => false,
    },
    view() {
      viewEpoch++;
    },
    send() {},
  } as unknown as SidecarConnection;

  let receive!: (id: string, frame: ServerFrame) => boolean | void;
  const resources = createServerResources({
    index: createIndex(),
    sidecars: (onFrame) => {
      receive = onFrame;
      return {
        state: store.state,
        subscribe: store.subscribe,
        connection: () => conn,
        start() {},
        stop() {},
        add: () => Promise.resolve("local"),
        remove() {},
      } as unknown as ClientSidecars;
    },
  });
  const project = { sidecarId: "local", directory: "/repo" };
  try {
    resources.scope(project);
    receive("local", {
      t: "inbox.snapshot",
      epoch: viewEpoch,
      generation: "g-wt",
      revision: 1,
      inbox: {
        projects: [
          { directory: "/repo", added: true, inactive: false, lastVisit: 1 },
        ],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: {
          "/repo": {
            ...summary("/repo"),
            scopes: ["/repo", "/repo.wt1"],
          },
        },
      },
    });
    // Before primary resolves, projectContents stays "loading".
    assertEquals(resources.projectContents(project), "loading");

    // Primary scope resolves (empty), while secondary worktree scope remains uncovered & pending.
    const primaryRead = pendingLists.findLast((r) => r.directory === "/repo")!;
    primaryRead.resolve({
      items: [],
      older: null,
      load: {
        id: primaryRead.intentKey,
        scope: { kind: "project-sessions", directory: "/repo" },
        boundary: { kind: "page", limit: 20 },
        generation: "g-wt",
        revision: 1,
        state: "complete",
      },
    });
    for (let i = 0; i < 4; i++) await Promise.resolve();

    assertEquals(
      resources.projectContents(project),
      "empty",
      "uncovered empty secondary worktree must not downgrade covered primary scope to loading",
    );
  } finally {
    resources.stop();
  }
});
