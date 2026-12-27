// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type Message,
  type ProjectSummary,
  PROTOCOL_VERSION,
  type SessionStructure,
  type TaskRecord,
} from "@otk/protocol";
import { ManualClock } from "../../../tests/support/manual-clock.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import {
  bootstrapFetch,
  fixtureRequestPolicy,
  fixtureRequests,
} from "../../../tests/support/request-wire.ts";
import { SidecarConnection } from "../connection.ts";
import { createCurrentClient } from "../current.ts";
import { createDrafts } from "../drafts.ts";
import { createIndex } from "../index.ts";
import { createInputGuard } from "../input-guard.ts";
import {
  createMemoryCacheStorage,
  LocalCache,
  type LocalCacheStorage,
} from "../local-cache.ts";
import type { ServerContinuity } from "../server-continuity.ts";
import { createServerResources } from "../server-resources.ts";
import { createSession } from "../session.ts";
import { createSessionActions } from "../session-actions.ts";
import { createShellNavigation } from "../shell-navigation.ts";
import type { ClientSidecars, SidecarState } from "../sidecars.ts";
import { createState } from "../state.ts";

function fakePrincipalStore(initial?: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function countingStorage(inner: LocalCacheStorage) {
  const projectReads: string[] = [];
  const reads: string[] = [];
  const storage: LocalCacheStorage = {
    get<T>(store: "sidebar" | "transcripts", key: readonly string[]) {
      reads.push([store, ...key.slice(2)].join(":"));
      if (store === "sidebar" && key[2] === "project" && key[3]) {
        projectReads.push(key[3]);
      }
      return inner.get<T>(store, key);
    },
    put: (store, key, value) => inner.put(store, key, value),
    del: (store, key) => inner.del(store, key),
    listTranscriptMeta: (origin, principal) =>
      inner.listTranscriptMeta(origin, principal),
    close: () => inner.close?.(),
  };
  return { storage, projectReads, reads };
}

function summary(directory: string, lastActivity: number): ProjectSummary {
  return {
    directory,
    status: "none",
    sessionCount: 1,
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

function cachedMsg(id: string, text: string, sessionID: string): Message {
  return {
    id,
    sessionID,
    role: "assistant",
    time: { created: 1, completed: 2 },
    parts: [{ id: `${id}-p`, type: "text", text }],
  } as unknown as Message;
}

async function flush(turns = 12) {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function mountColdBootFixture(options: {
  storage: LocalCacheStorage;
  principalStore: ReturnType<typeof fakePrincipalStore>;
  initialHash: string;
}) {
  const store = createState<{ list: SidecarState[] }>({
    list: [{
      id: "local",
      baseUrl: "http://127.0.0.1:1502",
      label: "This server",
      status: "connecting",
      harness: "connecting",
      capabilities: ["history", "models"],
      connectionVersion: 0,
    }],
  });
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  connection.rpc.call =
    (() => new Promise(() => {})) as SidecarConnection["rpc"]["call"];
  connection.send = () => {};

  const index = createIndex();
  const sidecars: ClientSidecars = {
    state: store.state,
    subscribe: store.subscribe,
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
    localCacheOptions: () => ({
      storage: options.storage,
      principalStore: options.principalStore,
      now: () => 500,
    }),
    sidecars: () => sidecars,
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
    hash: options.initialHash,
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
    stop() {
      navigation.stop();
      session.stop();
      resources.stop();
    },
  };
}

Deno.test("2.320 R11 boot hydration reads only the active project from LocalCache and loads sibling projects on demand", async () => {
  const rawStorage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const primer = new LocalCache("http://127.0.0.1:1502", {
    storage: rawStorage,
    principalStore,
    now: () => 100,
  });
  primer.setPrincipal("alice");

  const projects = [];
  const summaries: Record<string, ProjectSummary> = {};
  const orderProjects = [];
  const total = 50;
  for (let i = 0; i < total; i++) {
    const dir = i === 12 ? "/target" : `/proj-${String(i).padStart(2, "0")}`;
    projects.push({
      directory: dir,
      added: true,
      inactive: false,
      lastVisit: i + 1,
    });
    summaries[dir] = summary(dir, 100 + i);
    orderProjects.push({ id: `p-${i}`, directories: [dir] });
    const sessionID = i === 12 ? "tstv1-target" : `tstv1-p${i}`;
    const task: TaskRecord = {
      id: `task-${i}`,
      directory: dir,
      name: `Task ${i}`,
      order: 0,
      sessions: [sessionID],
    };
    const row: SessionStructure = {
      id: sessionID,
      directory: dir,
      title: `Session ${i}`,
      timeCreated: 10 + i,
    };
    await primer.saveProject({
      directory: dir,
      tasks: [task],
      recentSessions: [row],
      taskVersion: 1,
      tasksPageSize: 50,
      tasksComplete: true,
      tasksCursor: null,
      lastActivity: 100 + i,
      sessionCount: 1,
      scopesKey: dir,
      recentLimit: 10,
    });
  }
  await primer.saveRoster({
    projects,
    summaries,
    projectOrder: {
      t: "projects.order",
      revision: 1,
      projects: orderProjects,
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
      directory: "/target",
      sessionID: "tstv1-target",
    }],
  });
  await primer.saveTranscript("tstv1-target", [
    cachedMsg("m-target", "Target cached reply", "tstv1-target"),
  ]);
  primer.close();

  // 1. Cold reload of `#/local/<sessionID>` loads ONLY `/target` (not all 50 projects!).
  const sessionCounter = countingStorage(rawStorage);
  const bySession = mountColdBootFixture({
    storage: sessionCounter.storage,
    principalStore,
    initialHash: "#/local/tstv1-target",
  });
  try {
    bySession.navigation.start();
    await flush();
    assertEquals(
      sessionCounter.projectReads,
      ["/target"],
      "session URL boot must eagerly read only the active project from LocalCache",
    );
    assertEquals(bySession.resources.projects(1000).length, total);
    assertEquals(
      bySession.resources.inbox("local").projectTasks("/target")?.map((t) =>
        t.id
      ),
      ["task-12"],
    );
    assertEquals(bySession.session.state.selection?.sessionID, "tstv1-target");
    assertEquals(bySession.navigation.destinationLoad(), undefined);
    assertEquals(
      bySession.session.state.content.messages.map((m) => m.id),
      ["m-target"],
    );

    // Switching to another project loads it on demand from LocalCache.
    bySession.navigation.openProject({
      sidecarId: "local",
      directory: "/proj-05",
    });
    await flush();
    assertEquals(sessionCounter.projectReads, ["/target", "/proj-05"]);
    assertEquals(bySession.session.state.selection?.sessionID, "tstv1-p5");
    assertEquals(
      bySession.resources.inbox("local").projectTasks("/proj-05")?.map((t) =>
        t.id
      ),
      ["task-5"],
    );
  } finally {
    bySession.stop();
  }

  // 2. Cold reload of `#project/local/%2Ftarget` also loads ONLY `/target`.
  const projectCounter = countingStorage(rawStorage);
  const byProject = mountColdBootFixture({
    storage: projectCounter.storage,
    principalStore,
    initialHash: "#project/local/%2Ftarget",
  });
  try {
    byProject.navigation.start();
    await flush();
    assertEquals(
      projectCounter.projectReads,
      ["/target"],
      "project URL boot must eagerly read only the target project from LocalCache",
    );
    assertEquals(byProject.session.state.selection?.sessionID, "tstv1-target");
    assertEquals(byProject.navigation.destinationLoad(), undefined);
  } finally {
    byProject.stop();
  }
});

Deno.test("a page load reads the session in its URL first and no other transcript", async () => {
  const storage = createMemoryCacheStorage();
  const principalStore = fakePrincipalStore();
  const primer = new LocalCache("http://127.0.0.1:1502", {
    storage,
    principalStore,
  });
  primer.setPrincipal("alice");
  await primer.saveRoster({
    projects: ["/target", "/other"].map((directory) => ({
      directory,
      added: true,
      inactive: false,
      lastVisit: 1,
    })),
    summaries: {
      "/target": summary("/target", 1),
      "/other": summary("/other", 2),
    },
    projectLocations: [{
      sidecarId: "local",
      directory: "/target",
      sessionID: "tstv1-target",
    }],
  });
  for (let i = 0; i < 20; i++) {
    await primer.saveTranscript(`tstv1-other${i}`, [
      cachedMsg(`m${i}`, "Other", `tstv1-other${i}`),
    ]);
  }
  await primer.saveTranscript("tstv1-target", [
    cachedMsg("m-target", "Target", "tstv1-target"),
  ]);

  const hash = "#/local/tstv1-target";
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { hash },
  });
  const counter = countingStorage(storage);
  const page = mountColdBootFixture({
    storage: counter.storage,
    principalStore,
    initialHash: hash,
  });
  try {
    page.navigation.start();
    await flush();
    assertEquals(counter.reads, [
      "transcripts:tstv1-target",
      "sidebar:session:tstv1-target",
      "sidebar:roster:main",
      "sidebar:project:/target",
    ]);
  } finally {
    page.stop();
    if (location) Object.defineProperty(globalThis, "location", location);
    else Reflect.deleteProperty(globalThis, "location");
  }
});

Deno.test("2.320 R11 accepted welcome disarms attachment timeout and defers grace while inbox fragments stream", async () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const states: ServerContinuity[] = [];
  let opens = 0;
  let closes = 0;
  let socket!: {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    readyState: number;
    close(): void;
    send(data: string): void;
  };
  const bootstrap = bootstrapFetch();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    continuity: (value) => states.push(value),
    frame() {},
  }, {
    page: { build: "b1" },
    policy: { ...fixtureRequestPolicy, silencems: 30_000 },
    fetcher: (url, init) => {
      if (String(url).endsWith("/health")) {
        return Promise.resolve(
          new Response(JSON.stringify({ build: "b1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }
      return bootstrap(url, init);
    },
    socket() {
      opens++;
      socket = {
        close() {
          closes++;
        },
        send() {},
        readyState: WebSocket.OPEN,
      };
      return socket as unknown as WebSocket;
    },
  });

  const deliver = (frame: unknown) =>
    socket.onmessage!({ data: JSON.stringify(frame) });
  const snapshotPayload = JSON.stringify({
    t: "inbox.snapshot",
    generation: "g1",
    revision: 0,
    inbox: {
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
    },
  });
  const mid = Math.floor(snapshotPayload.length / 2);

  try {
    await connection.connect();
    socket.onopen!();
    // Simulate heavy main-thread delay: welcome arrives at 9,500 ms (500 ms before 10 s grace).
    clock.advanceTo(9_500);
    deliver({
      t: "welcome",
      protocol: PROTOCOL_VERSION,
      inboxFlow: true,
      viewAcknowledgements: true,
      messages: fixtureMessagePolicy,
      requests: fixtureRequests(),
      sidecar: {
        build: "b1",
        instance: "inst-1",
        version: "test",
        harness: { kind: "test", version: "test", url: "" },
      },
    });

    // Stream inbox.snapshot fragments across the original 10,000 ms deadline.
    clock.advanceTo(9_800);
    deliver({
      t: "inbox.fragment",
      inboxCredit: 1,
      data: snapshotPayload.slice(0, mid),
      last: false,
    });
    clock.advanceTo(10_500);
    assertEquals(
      closes,
      0,
      "welcomed socket streaming inbox fragments must not be retired at 10 s",
    );
    assertEquals(opens, 1);
    assert(
      !states.some((s) => s.kind === "unreachable"),
      "unreachable grace must not trip while a welcomed socket streams frames",
    );

    deliver({
      t: "inbox.fragment",
      inboxCredit: 2,
      data: snapshotPayload.slice(mid),
      last: true,
    });
    clock.advanceTo(11_000);
    deliver({
      t: "index.snapshot",
      epoch: connection.viewEpoch,
      rev: 0,
      entries: [],
    });
    deliver({
      t: "view.ready",
      epoch: connection.viewEpoch,
    });
    assertEquals(closes, 0);
    assertEquals(opens, 1);
    assertEquals(states.at(-1), { kind: "live" });
    assertEquals(states.at(-1)?.outage, undefined);
  } finally {
    connection.stop();
  }
});

Deno.test("2.320 R11 ping-only stall on welcomed unrecovered socket still triggers unreachable grace", async () => {
  const clock = new ManualClock();
  using _timers = clock.install();
  const states: ServerContinuity[] = [];
  let socket!: {
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onclose?: () => void;
    readyState: number;
    close(): void;
    send(data: string): void;
  };
  const bootstrap = bootstrapFetch();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    continuity: (value) => states.push(value),
    frame() {},
  }, {
    policy: { ...fixtureRequestPolicy, silencems: 60_000 },
    fetcher: (url, init) =>
      String(url).endsWith("/health")
        ? Promise.resolve(new Response(null, { status: 503 }))
        : bootstrap(url, init),
    socket() {
      socket = {
        close() {},
        send() {},
        readyState: WebSocket.OPEN,
      };
      return socket as unknown as WebSocket;
    },
  });
  try {
    await connection.connect();
    socket.onopen!();
    clock.advanceTo(1_000);
    socket.onmessage!({
      data: JSON.stringify({
        t: "welcome",
        protocol: PROTOCOL_VERSION,
        viewAcknowledgements: true,
        messages: fixtureMessagePolicy,
        requests: fixtureRequests(),
        sidecar: {
          build: "b1",
          instance: "inst-1",
          version: "test",
          harness: { kind: "test", version: "test", url: "" },
        },
      }),
    });
    // Only pings arrive; no baseline frames ever complete recovery.
    clock.advanceTo(6_000);
    socket.onmessage!({ data: JSON.stringify({ t: "ping" }) });
    clock.advanceTo(10_999);
    assert(!states.some((s) => s.kind === "unreachable"));
    clock.advanceTo(11_000);
    assertEquals(states.at(-1)?.kind, "unreachable");
  } finally {
    connection.stop();
  }
});
