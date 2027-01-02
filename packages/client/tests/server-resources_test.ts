// SPDX-License-Identifier: LGPL-3.0-only
import { sessionEntity } from "./supervision-fixture.ts";
import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";
import {
  type ClientIndex,
  type ClientSidecars,
  createIndex,
  createMemoryCacheStorage,
  createServerResources,
  createState,
  createTranscripts,
  inboxPatchChangesRoster,
  LocalCache,
  notificationBody,
  NotificationHub,
  NotificationTriggers,
  sessionKey,
  SidecarConnection,
  type SidecarState,
  type StateFactory,
} from "@otk/client";
import {
  discoveredRoot,
  entityKey,
  type EntityState,
  type InboxSnapshot,
  type IndexEntry,
  type ProgressFacts,
  projectSessionHierarchy,
  type ProjectStatus,
  type ProjectSummary,
  type ServerFrame,
  taskEntityID,
} from "@otk/protocol";
import { presentedEntity } from "../entity-state.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";
/** Decision 62: rows read the project entity the server publishes. */
const projectEntityEntry = (
  directory: string,
  state: ProjectStatus,
): [string, EntityState] => [
  entityKey("project", directory),
  presentedEntity("project", directory, state, state === "finished"),
];
import { DEFAULT_PREFS } from "@otk/protocol";

function entry(id = "session", directory = "/p"): IndexEntry {
  return {
    id,
    directory,
    projectID: "p",
    title: id,
    status: "busy",
    archived: false,
    timeCreated: 1,
    timeUpdated: 2,
    digest: { state: "digesting", revision: 0, turns: {} },
    attention: {
      permissions: 1,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

Deno.test("keyed index observers include digest-only completion without attention changes or foreign/gapped frames", () => {
  const f = fixture(), changes: string[][] = [];
  const release = f.resources.observeIndex("local", (event) => {
    assertStrictEquals(event, f.resources.indexChanges("local"));
    changes.push([...event.ids]);
  });
  try {
    f.receive("local", { t: "index.snapshot", rev: 0, entries: [entry()] });
    f.receive("local", {
      t: "index.patch",
      rev: 1,
      ops: [{
        op: "digest",
        id: "session",
        revision: 1,
        summary: { state: "ready", revision: 1 },
        turns: { upsert: {}, remove: [] },
        deleted: null,
      }],
    });
    f.receive("remote", {
      t: "index.snapshot",
      rev: 0,
      entries: [entry("foreign")],
    });
    f.receive("local", {
      t: "index.patch",
      rev: 3,
      ops: [{ op: "upsert", entry: entry("gap") }],
    });
    assertEquals(changes, [["session"], ["session"]]);
    release();
    f.receive("local", {
      t: "index.patch",
      rev: 2,
      ops: [{ op: "evict", id: "session" }],
    });
    assertEquals(changes.length, 2);
  } finally {
    release();
    f.resources.stop();
  }
});

Deno.test("observers borrow live entity outcomes, not clocks or admission replay", () => {
  const f = fixture();
  const completions: number[] = [];
  const origins: unknown[] = [];
  const stop = f.resources.observeEntries("local", (event) => {
    for (const change of event.changes) {
      if (change.entity?.terminal) {
        const live = change.entity.terminalOrigin === "live" &&
          !event.baseline && !change.admitted;
        origins.push([change.entity.terminal, live ? "live" : "historical"]);
        if (live) {
          completions.push(change.entity.terminal);
        }
      }
    }
  });
  const entity = (terminal: number) =>
    sessionEntity("session", {
      state: "finishedUnseen",
      terminal,
      outcome: "succeeded",
      unseen: true,
      terminalOrigin: "live",
    });
  try {
    f.receive("local", { t: "index.snapshot", rev: 0, entries: [entry()] });
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "finishes",
      revision: 0,
      inbox: { ...metadata(), finishes: { session: 10 } },
    });
    f.receive("local", {
      t: "index.patch",
      rev: 1,
      ops: [{ op: "evict", id: "session" }],
    });
    f.receive("local", {
      t: "index.patch",
      rev: 2,
      ops: [{ op: "upsert", entry: entry() }],
    });
    completions.length = 0;
    origins.length = 0;
    f.receive("local", {
      t: "inbox.entities",
      generation: "finishes",
      entityRevision: 1,
      entities: { [entityKey("session", "session")]: entity(20) },
    });
    assertEquals(completions, [], "Lease replay is not a new completion");
    f.receive("local", {
      t: "inbox.patch",
      generation: "finishes",
      from: 0,
      revision: 1,
      ops: [{ op: "finish", sessionID: "session", time: 20 }],
    });
    assertEquals(
      completions,
      [],
      "The silent clock still deduplicates the known finish",
    );
    f.receive("local", {
      t: "inbox.entities",
      generation: "finishes",
      entityRevision: 2,
      live: true,
      entities: { [entityKey("session", "session")]: entity(30) },
    });
    assertEquals(completions, [30]);
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "finishes",
      revision: 2,
      entityRevision: 3,
      inbox: {
        ...metadata(),
        finishes: { session: 40 },
        entities: { [entityKey("session", "session")]: entity(40) },
      },
    });
    assertEquals(
      completions,
      [30],
      "Baseline recovery seeds its clock without a fresh alert",
    );
    assertEquals(origins, [[20, "historical"], [30, "live"], [
      40,
      "historical",
    ]]);
  } finally {
    stop();
    f.resources.stop();
  }
});

Deno.test("the retired hierarchy preference cannot change any server view", () => {
  const f = fixture((initial) => ({ ...createState(initial), update() {} }));
  const views: { tasksFollowParent?: boolean }[] = [];
  for (const connection of f.connections.values()) {
    connection.view = (view) => {
      views.push(view);
    };
  }
  try {
    f.resources.scope({ sidecarId: "local", directory: "/p" });
    views.length = 0;
    f.receive("local", {
      t: "prefs",
      prefs: { ...DEFAULT_PREFS, tasksFollowParent: true },
    });
    assertEquals(views.length, 0);
    assertEquals(
      f.resources.tabSnapshot({ sidecarId: "local", directory: "/p" })
        .followParent,
      undefined,
    );
  } finally {
    f.resources.stop();
  }
});

Deno.test("a legacy preference change cannot unassign a published cross-checkout helper", async () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/p" };
  const connection = f.connections.get("local")!;
  const originalView = connection.view.bind(connection);
  let current = false;
  connection.view = (view) => {
    current = view.tasksFollowParent ?? false;
    originalView(view);
  };
  const originalCall = connection.rpc.call.bind(connection.rpc),
    readPreferences: boolean[] = [];
  connection.rpc.call = (method, params, options) => {
    if (method === "sessions.list") readPreferences.push(current);
    if (method === "session.get") {
      return Promise.resolve({
        ...entry((params as { sessionID: string }).sessionID, "/foreign"),
        status: "idle",
        attention: {
          permissions: 0,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
      }) as never;
    }
    return originalCall(method, params, options);
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const meta = metadata();
  meta.tasks = [{
    id: "foreign",
    directory: "/foreign",
    name: "Foreign task",
    sessions: ["root"],
    order: 0,
  }];
  meta.supervision = {};
  const baseline = () =>
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "hierarchy",
      revision: 0,
      epoch: connection.viewEpoch,
      inbox: meta,
    });
  const reply = (at: number, inherited: boolean) => {
    const read = f.listReads[at];
    read.resolve({
      items: [{
        id: "child",
        parentID: "root",
        directory: project.directory,
        title: "Child",
        timeCreated: 1,
        hierarchy: {
          familyID: "root",
          rootID: "root",
          ancestry: "complete",
          anchorID: "child",
          projectDirectory: project.directory,
          mandatory: false,
          followParent: inherited,
          ...(inherited
            ? {
              taskID: "foreign",
              taskDirectory: "/foreign",
              membership: {
                kind: "assigned" as const,
                taskID: "foreign",
                taskDirectory: "/foreign",
                rootID: "root",
              },
            }
            : {}),
        },
      }],
      older: null,
      load: {
        id: read.intent!.key,
        scope: {
          kind: "project-sessions",
          directory: project.directory,
          query: "",
        },
        boundary: { kind: "page", limit: 20 },
        generation: "native",
        revision: 1,
        state: "complete",
      },
    });
  };
  try {
    f.receive("local", {
      t: "prefs",
      prefs: { ...DEFAULT_PREFS, tasksFollowParent: true },
    });
    f.resources.scope(project);
    baseline();
    f.resources.sessionRows(project);
    assertEquals(f.listReads.length, 1);
    reply(0, true);
    await tick();
    assertEquals(
      f.resources.sessionRows(project).filter((row) => row.kind === "session")
        .map((row) => row.id),
      ["child"],
    );
    f.receive("local", {
      t: "prefs",
      prefs: { ...DEFAULT_PREFS, tasksFollowParent: false },
    });
    assertEquals(
      current,
      false,
      "the retired option never reaches the wire",
    );
    assertEquals(
      f.listReads.length,
      1,
      "legacy preference changes do not invalidate published membership",
    );
    assertEquals(readPreferences, [false]);
    await tick();
    assertEquals(
      f.resources.sessionRows(project).filter((row) => row.kind === "session")
        .map((row) => [row.id, row.group]),
      [["child", "foreign"]],
    );
  } finally {
    f.resources.stop();
  }
});
Deno.test("live Sessions context overlays preserve creation order when a page row becomes mandatory", async () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/p" };
  const a = {
    ...entry("a"),
    timeCreated: 10,
    status: "idle" as const,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const b = { ...a, id: "b", timeCreated: 20 };
  const inbox = metadata();
  inbox.tasks = [];
  inbox.finishes = {};
  inbox.seen = {};
  inbox.supervision = {
    a: { state: "none", terminal: 0 },
    b: { state: "none", terminal: 0 },
  };
  try {
    f.receive("local", { t: "index.snapshot", rev: 0, entries: [a, b] });
    f.resources.scope(project);
    const publish = (revision: number) =>
      f.receive("local", {
        t: "inbox.snapshot",
        generation: "creation",
        revision,
        epoch: f.connections.get("local")!.viewEpoch,
        inbox: structuredClone(inbox),
      });
    publish(0);
    f.resources.sessionRows(project);
    const read = f.listReads[0];
    read.resolve({
      items: [a, b],
      older: null,
      load: {
        id: read.intent!.key,
        scope: { kind: "project-sessions", directory: "/p", query: "" },
        boundary: { kind: "page", limit: 20 },
        generation: "native",
        revision: 1,
        state: "complete",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const ids = () =>
      f.resources.sessionRows(project).filter((row) => row.kind === "session")
        .map((row) => row.id);
    assertEquals(ids(), ["a", "b"]);
    inbox.supervision!.b = { state: "working", terminal: 0 };
    publish(1);
    assertEquals(ids(), ["a", "b"]);
    inbox.supervision!.a = { state: "needsYou", terminal: 0 };
    publish(2);
    assertEquals(ids(), ["a", "b"]);
  } finally {
    f.resources.stop();
  }
});

function publishOrder(
  f: ReturnType<typeof fixture>,
  id: string,
  directories: (string | string[])[],
  revision = 1,
  programs = true,
) {
  f.receive(id, {
    t: "projects.order",
    revision,
    projects: directories.map((directory) => {
      const aliases = typeof directory === "string" ? [directory] : directory;
      return { id: aliases[0], directories: aliases };
    }),
  });
  if (programs && !f.resources.programs(id).ready) {
    f.receive(id, {
      t: "programs",
      revision: 1,
      auto: false,
      programs: [],
      members: {},
    });
  }
}

Deno.test("programs and project order jointly gate rows per sidecar; roots borrow membership", () => {
  const f = fixture();
  const row = () =>
    f.resources.projects(100).map((r) => [r.sidecarId, r.program]);
  try {
    for (const id of ["local", "remote"]) {
      f.receive(id, {
        t: "inbox.snapshot",
        generation: "programs",
        revision: 1,
        inbox: metadata(),
      });
    }
    publishOrder(f, "local", ["/p"], 1, false);
    const membership = {
      t: "programs" as const,
      revision: 1,
      auto: true,
      programs: [{
        id: "first",
        name: "First",
        named: true,
        origin: "user" as const,
      }],
      members: { "/p": { program: "first", by: "user" as const } },
    };
    f.receive("remote", membership);
    assertEquals(row(), []);
    f.receive("local", membership);
    assertEquals(row(), [["local", { id: "first", by: "user" }]]);
    publishOrder(f, "remote", ["/p"], 1, false);
    f.receive("remote", {
      ...membership,
      revision: 2,
      members: {},
    });
    assertEquals(row(), [
      ["local", { id: "first", by: "user" }],
      ["remote", undefined],
    ]);
  } finally {
    f.resources.stop();
  }
});

Deno.test("Issue 2.313: project order aliases (ordinal > 0) inherit their slot program membership", () => {
  const f = fixture();
  try {
    const inbox = metadata();
    inbox.projects.push({ ...inbox.projects[0], directory: "/p.alias" });
    const summary = (directory: string) => ({
      directory,
      status: "none" as const,
      lastActivity: 1,
      sessionCount: 1,
      unseenCount: 0,
      hasSessions: true,
      authority: "current" as const,
    });
    inbox.summaries = {
      "/p": summary("/p"),
      "/p.alias": summary("/p.alias"),
    };
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "alias-programs",
      revision: 1,
      inbox,
    });
    publishOrder(f, "local", [["/p", "/p.alias"]], 1, false);
    f.receive("local", {
      t: "programs",
      revision: 1,
      auto: true,
      programs: [{
        id: "first",
        name: "First",
        named: true,
        origin: "user",
      }],
      members: { "/p": { program: "first", by: "user" } },
    });
    const rows = f.resources.projects(100)
      .filter((r) => r.sidecarId === "local")
      .map((r) => [r.directory, r.program]);
    assertEquals(rows, [
      ["/p", { id: "first", by: "user" }],
      ["/p.alias", { id: "first", by: "user" }],
    ]);
  } finally {
    f.resources.stop();
  }
});

Deno.test("a project's Program is unknown until both owners load, then its member or Other", () => {
  const f = fixture();
  const program = (directory: string) =>
    f.resources.projectProgram({ sidecarId: "local", directory });
  try {
    publishOrder(f, "local", [["/p", "/p.alias"], "/free"], 1, false);
    assertEquals(program("/p"), undefined);
    f.receive("local", {
      t: "programs",
      revision: 1,
      auto: true,
      programs: [{
        id: "first",
        name: "First",
        named: true,
        origin: "user",
      }],
      members: { "/p": { program: "first", by: "user" } },
    });
    assertEquals(
      ["/p", "/p.alias", "/free", "/unknown"].map(program),
      ["first", "first", "none", "none"],
    );
  } finally {
    f.resources.stop();
  }
});

Deno.test("sidebar identities stay ordered through state/recency ticks, explicit moves reorder and arrivals append", () => {
  const f = fixture();
  const inbox = metadata();
  inbox.projects.push({ ...inbox.projects[0], directory: "/q" });
  inbox.discovered = ["/new-discovered"];
  const summary = (
    directory: string,
    status: "working" | "blocked" | "finished",
    lastActivity: number,
  ) => ({
    directory,
    status,
    lastActivity,
    sessionCount: 1,
    unseenCount: 0,
    hasSessions: true,
    authority: "current" as const,
  });
  let revision = 0;
  const publish = () =>
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "order",
      revision: revision++,
      inbox: structuredClone(inbox),
    });
  const ids = () =>
    f.resources.projects(Date.now()).filter((row) => row.sidecarId === "local")
      .map((row) => row.directory);
  try {
    inbox.summaries = {
      "/p": summary("/p", "working", 100),
      "/q": summary("/q", "blocked", 1),
    };
    publish();
    assertEquals(ids(), []);
    publishOrder(f, "local", ["/p", "/q", "/new-discovered"]);
    const initial = ids();
    assertEquals(initial, ["/p", "/q", "/new-discovered"]);
    for (const status of ["working", "blocked", "finished"] as const) {
      for (let tick = 0; tick < 10; tick++) {
        inbox.summaries["/q"] = summary("/q", status, 100000 + tick);
        inbox.summaries["/p"] = summary("/p", status, tick);
        publish();
        assertEquals(ids(), initial);
      }
    }
    publishOrder(f, "local", ["/q", "/p", "/new-discovered"], 2);
    assertEquals(ids(), ["/q", "/p", "/new-discovered"]);
    inbox.summaries["/arrival"] = summary("/arrival", "blocked", 9999999);
    publishOrder(f, "local", ["/q", "/p", "/new-discovered", "/arrival"], 3);
    publish();
    assertEquals(ids(), ["/q", "/p", "/new-discovered", "/arrival"]);
    delete inbox.summaries["/q"];
    inbox.projects = inbox.projects.filter((p) => p.directory !== "/q");
    publish();
    assertEquals(ids(), ["/p", "/new-discovered", "/arrival"]);
  } finally {
    f.resources.stop();
  }
});

Deno.test("project order is the durable server and saved order, whichever server answers first after a reload", () => {
  const answer = (
    f: ReturnType<typeof fixture>,
    id: string,
    directories: string[],
  ) => {
    f.receive(id, {
      t: "index.snapshot",
      rev: 0,
      entries: directories.map((d) => entry(`${id}${d}`, d)),
    });
    f.receive(id, {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox: {
        ...metadata(),
        tasks: [],
        projects: [...directories].reverse().map((directory) => ({
          directory,
          lastVisit: 1,
          inactive: false,
          added: true,
        })),
      },
    });
    publishOrder(f, id, directories);
  };
  const order = (f: ReturnType<typeof fixture>) =>
    f.resources.projects(100).map((p) => `${p.sidecarId}:${p.directory}`);
  const expected = [
    "local:/b",
    "local:/a",
    "remote:/d",
    "remote:/c",
  ];
  for (const first of ["local", "remote"]) {
    const f = fixture();
    const servers = { local: ["/b", "/a"], remote: ["/d", "/c"] };
    const second = first === "local" ? "remote" : "local";
    answer(f, first, servers[first as keyof typeof servers]);
    // A render between the answers must not fix arrival order.
    assertEquals(
      order(f),
      expected.filter((row) => row.startsWith(`${first}:`)),
    );
    answer(f, second, servers[second as keyof typeof servers]);
    assertEquals(order(f), expected, `${first} answered first`);
    f.resources.stop();
  }
});

function retentionLookup(
  resources: ReturnType<typeof fixture>["resources"],
  sessionID = "session",
) {
  return resources.projectReleased!({ sidecarId: "local", sessionID });
}

async function retentionTurn() {
  for (let i = 0; i < 15; i++) await Promise.resolve();
}

function retentionSnapshot(inactive = true): InboxSnapshot {
  const inbox = metadata();
  inbox.projects[0].inactive = inactive;
  inbox.entities = {
    [entityKey("project", "/p")]: presentedEntity("project", "/p", "none"),
  };
  return inbox;
}

Deno.test("project retention releases the first complete inactive inbox and preserves tabs", async () => {
  const f = fixture();
  const changes: string[] = [];
  f.resources.observe({ projects: (id) => changes.push(id) });
  try {
    f.receive("local", { t: "index.snapshot", rev: 0, entries: [entry()] });
    const project = { sidecarId: "local", directory: "/p" };
    const tabs = f.resources.tabs(project);
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "retention",
      revision: 0,
      inbox: retentionSnapshot(),
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), true);
    assertEquals(retentionLookup(f.resources, "unknown"), false);
    assertStrictEquals(f.resources.tabs(project), tabs);
    assertEquals(f.resources.tabSnapshot(project).inbox.tasks[0].sessions, [
      "session",
    ]);
    assertEquals(changes, ["local"]);
  } finally {
    f.resources.stop();
  }
});

for (const late of [false, true]) {
  Deno.test(`opened entry references survive leaving selection and release on ${late ? "late metadata in an inactive project" : "inactive project placement"}`, async () => {
    const f = fixture();
    const connection = f.connections.get("local")!;
    let references: string[] = [];
    connection.view = (value) => {
      references = value.references ?? [];
    };
    connection.rpc.call = (method, params) =>
      method === "session.messages"
        ? Promise.resolve(
          fixturePage((params as { sessionID: string }).sessionID, []),
        ) as never
        : Promise.resolve(undefined) as never;
    const options = {
      connection: (id: string) => f.connections.get(id)!,
      entry: f.resources.entry,
      changes: f.resources.indexChanges,
      projectReleased: f.resources.projectReleased,
      retainEntry: (target: { sidecarId: string; sessionID: string }) =>
        f.resources.retainSessionReference(target.sidecarId, target.sessionID),
    };
    const owner = createTranscripts(options);
    const release = f.resources.observe({
      frame: (id, frame, accepted) => owner.receive(id, frame, accepted),
      projects: (id) => owner.projectsChanged(id),
    });
    const a = { sidecarId: "local", sessionID: "session" };
    try {
      owner.receive(
        "local",
        { t: "welcome", messages: fixtureMessagePolicy } as never,
        true,
      );
      f.receive("local", {
        t: "index.snapshot",
        rev: 0,
        entries: late ? [] : [entry()],
      });
      f.receive("local", {
        t: "inbox.snapshot",
        generation: "opened",
        revision: 0,
        inbox: retentionSnapshot(false),
      });
      f.resources.scope({ sidecarId: "local", directory: "/p" }, [], a);
      owner.setDemand({ sessions: [a], selected: a });
      await retentionTurn();
      f.resources.scope({ sidecarId: "local", directory: "/away" });
      owner.setDemand({ sessions: [] });
      await retentionTurn();
      assertEquals(
        references,
        ["session"],
        "the server must keep the opened entry even with no view listing it",
      );
      f.receive("local", {
        t: "inbox.patch",
        generation: "opened",
        from: 0,
        revision: 1,
        ops: [{
          op: "project.upsert",
          project: retentionSnapshot().projects[0],
        }],
      });
      await retentionTurn();
      if (late) {
        assertEquals(owner.get(a)!.state.temperature, "warm");
        assertEquals(references, ["session"]);
        f.receive("local", {
          t: "index.patch",
          rev: 1,
          ops: [{ op: "upsert", entry: entry() }],
        });
        await retentionTurn();
      }
      assertEquals(owner.get(a)!.state.temperature, "cold");
      assertEquals(references, []);
    } finally {
      release();
      owner.stop();
      f.resources.stop();
    }
  });
}

for (const state of ["working", "blocked", "finished"] as const) {
  Deno.test(`project retention keeps inactive projects with ${state} work and releases after it ends`, async () => {
    const f = fixture();
    try {
      f.receive("local", { t: "index.snapshot", rev: 0, entries: [entry()] });
      const inbox = retentionSnapshot();
      inbox.entities![entityKey("project", "/p")] = presentedEntity(
        "project",
        "/p",
        state,
      );
      f.receive("local", {
        t: "inbox.snapshot",
        generation: "retention",
        revision: 0,
        inbox,
      });
      await retentionTurn();
      assertEquals(retentionLookup(f.resources), false);
      f.receive("local", {
        t: "inbox.entities",
        generation: "retention",
        entityRevision: 1,
        live: true,
        entities: Object.fromEntries([projectEntityEntry("/p", "none")]),
      });
      await retentionTurn();
      assertEquals(retentionLookup(f.resources), true);
      f.receive("local", {
        t: "inbox.entities",
        generation: "retention",
        entityRevision: 2,
        live: true,
        entities: Object.fromEntries([projectEntityEntry("/p", state)]),
      });
      await retentionTurn();
      assertEquals(retentionLookup(f.resources), false);
    } finally {
      f.resources.stop();
    }
  });
}

for (const state of ["none", "working", "blocked"] as const) {
  Deno.test(`project retention follows archived placement with ${state} work`, async () => {
    const f = fixture();
    try {
      f.receive("local", { t: "index.snapshot", rev: 0, entries: [entry()] });
      const inbox = retentionSnapshot(false);
      inbox.summaries = {
        "/p": {
          directory: "/p",
          status: state,
          lastActivity: 1,
          sessionCount: 1,
          unseenCount: 0,
          authority: "current",
          archived: true,
        },
      };
      inbox.entities![entityKey("project", "/p")] = presentedEntity(
        "project",
        "/p",
        state,
      );
      f.receive("local", {
        t: "inbox.snapshot",
        generation: "retention",
        revision: 0,
        inbox,
      });
      await retentionTurn();
      assertEquals(retentionLookup(f.resources), state === "none");
    } finally {
      f.resources.stop();
    }
  });
}

Deno.test("project retention recovers deferred changes on entity freshness without another inbox", async () => {
  const f = fixture();
  try {
    f.receive("local", { t: "index.snapshot", rev: 0, entries: [entry()] });
    f.store.update((draft) => {
      draft.list[0].status = "reconnecting";
    });
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "retention",
      revision: 0,
      inbox: retentionSnapshot(),
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), false);
    f.store.update((draft) => {
      draft.list[0].status = "connected";
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), true);
  } finally {
    f.resources.stop();
  }
});

Deno.test("project retention looks up the resolved project and isolates servers", async () => {
  const f = fixture();
  try {
    f.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [entry("session", "/p/nested")],
    });
    f.receive("remote", { t: "index.snapshot", rev: 0, entries: [entry()] });
    const inbox = retentionSnapshot();
    inbox.summaries = {
      "/p": {
        directory: "/p",
        status: "none",
        lastActivity: 1,
        sessionCount: 1,
        unseenCount: 0,
        authority: "current",
        scopes: ["/p", "/p/nested"],
        memberships: [{
          source: "native",
          repoID: "p",
          directory: "/p/nested",
          leafDirectory: "/p",
          availability: "present",
          kind: "checkout",
        }],
      },
    };
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "retention",
      revision: 0,
      inbox,
    });
    f.receive("remote", {
      t: "inbox.snapshot",
      generation: "retention",
      revision: 0,
      inbox: retentionSnapshot(false),
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), true);
    assertEquals(
      f.resources.projectReleased!({
        sidecarId: "remote",
        sessionID: "session",
      }),
      false,
    );
  } finally {
    f.resources.stop();
  }
});

Deno.test("project retention defers stale and history-pending evidence then recomputes when both clear", async () => {
  const f = fixture();
  try {
    f.receive("local", { t: "index.snapshot", rev: 0, entries: [entry()] });
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "retention",
      revision: 0,
      inbox: retentionSnapshot(false),
    });
    await retentionTurn();
    f.store.update((draft) => {
      draft.list[0].status = "reconnecting";
    });
    f.receive("local", {
      t: "inbox.patch",
      generation: "retention",
      from: 0,
      revision: 1,
      ops: [{ op: "project.upsert", project: retentionSnapshot().projects[0] }],
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), false);
    f.receive(
      "local",
      { t: "harness", target: { id: "native", historyPending: true } } as never,
    );
    f.store.update((draft) => {
      draft.list[0].status = "connected";
    });
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "retention",
      revision: 2,
      inbox: retentionSnapshot(),
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), false);
    f.receive(
      "local",
      {
        t: "harness",
        target: { id: "native", historyPending: false },
      } as never,
    );
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), true);
  } finally {
    f.resources.stop();
  }
});

Deno.test("project retention releases removed projects despite retained session metadata and reactivates on return", async () => {
  const f = fixture();
  try {
    f.receive("local", { t: "index.snapshot", rev: 0, entries: [entry()] });
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "retention",
      revision: 0,
      inbox: retentionSnapshot(false),
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), false);
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "retention",
      revision: 1,
      inbox: {
        projects: [],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: {},
      },
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), true);
    f.resources.entities("local").stale(true);
    f.resources.entities("local").stale(false);
    await retentionTurn();
    assertEquals(
      retentionLookup(f.resources),
      true,
      "freshness cannot revive a removed project",
    );
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "retention",
      revision: 2,
      inbox: retentionSnapshot(false),
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources), false);
  } finally {
    f.resources.stop();
  }
});

Deno.test("project retention releases and un-releases an untracked child worktree on incremental parent inactive toggle", async () => {
  const f = fixture();
  try {
    const parentEntry = entry("parent-session", "/repo");
    const childEntry = entry("child-session", "/repo.wt");
    f.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [parentEntry, childEntry],
    });
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "retention-family",
      revision: 0,
      inbox: {
        projects: [{
          directory: "/repo",
          lastVisit: 1,
          inactive: false,
          added: true,
        }],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
        entities: {
          [entityKey("project", "/repo")]: presentedEntity(
            "project",
            "/repo",
            "none",
          ),
          [entityKey("project", "/repo.wt")]: presentedEntity(
            "project",
            "/repo.wt",
            "none",
          ),
        },
        summaries: {
          "/repo": {
            directory: "/repo",
            hasSessions: true,
            status: "none",
            sessionCount: 1,
            unseenCount: 0,
            lastActivity: 1,
            authority: "current",
            topology: {
              repoID: "repo",
              canonicalRoot: "/repo",
              leafDirectory: "/repo",
            },
          },
          "/repo.wt": {
            directory: "/repo.wt",
            hasSessions: true,
            status: "none",
            sessionCount: 1,
            unseenCount: 0,
            lastActivity: 1,
            authority: "current",
            topology: {
              repoID: "repo",
              canonicalRoot: "/repo",
              leafDirectory: "/repo.wt",
              parentDirectory: "/repo",
            },
          },
        },
      },
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources, "parent-session"), false);
    assertEquals(retentionLookup(f.resources, "child-session"), false);

    // Incremental project.upsert marks ONLY parent /repo inactive.
    f.receive("local", {
      t: "inbox.patch",
      generation: "retention-family",
      from: 0,
      revision: 1,
      ops: [{
        op: "project.upsert",
        project: {
          directory: "/repo",
          lastVisit: 1,
          inactive: true,
          policy: "inactive",
          inactiveAt: 10,
          added: true,
        },
      }],
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources, "parent-session"), true);
    assertEquals(retentionLookup(f.resources, "child-session"), true);

    // Incremental project.upsert marks parent /repo active again.
    f.receive("local", {
      t: "inbox.patch",
      generation: "retention-family",
      from: 1,
      revision: 2,
      ops: [{
        op: "project.upsert",
        project: {
          directory: "/repo",
          lastVisit: 15,
          inactive: false,
          added: true,
        },
      }],
    });
    await retentionTurn();
    assertEquals(retentionLookup(f.resources, "parent-session"), false);
    assertEquals(retentionLookup(f.resources, "child-session"), false);
  } finally {
    f.resources.stop();
  }
});

function metadata(): InboxSnapshot {
  return {
    projects: [{
      directory: "/p",
      lastVisit: 1,
      inactive: false,
      added: true,
    }],
    tasks: [{
      id: "task",
      directory: "/p",
      name: "Task",
      sessions: ["session"],
      order: 0,
    }],
    seen: { session: 1 },
    finishes: { session: 2 },
    entities: {
      [entityKey("project", "/p")]: presentedEntity("project", "/p", "blocked"),
    },
    pathTemplates: [],
  };
}
function fixture(
  factory?: StateFactory,
  pageReady?: Parameters<typeof createServerResources>[0]["pageReady"],
  draftAttention?: Parameters<
    typeof createServerResources
  >[0]["draftAttention"],
) {
  const calls: unknown[] = [], order: string[] = [];
  const listReads: {
    input: import("@otk/protocol").SessionListInput;
    intent?: import("../requests.ts").ClientIntent;
    resolve(page: import("@otk/protocol").SessionListPage): void;
  }[] = [];
  const store = createState<{ list: SidecarState[] }>({
    list: ["local", "remote"].map((id) => ({
      id,
      baseUrl: "",
      label: id === "local" ? "This server" : "Other machine",
      status: "connected",
      harness: "connected",
      capabilities: ["history", "models"],
      connectionVersion: 1,
    })),
  });
  const connections = new Map(["local", "remote"].map((id) => {
    const connection = new SidecarConnection("http://127.0.0.1:1502", {
      status() {},
      frame() {},
    });
    connection.rpc.call = (method, params, options) => {
      calls.push([id, method, params]);
      if (method === "sessions.identities") {
        return Promise.resolve(
          (params as { ids: string[] }).ids.filter((id) => id === "remembered")
            .map((id) => ({ id, directory: "/unleased" })),
        ) as never;
      }
      if (method === "sessions.list") {
        return new Promise((resolve) => {
          listReads.push({
            input: params as import("@otk/protocol").SessionListInput,
            intent: options && !(options instanceof AbortSignal)
              ? options.intent
              : undefined,
            resolve: resolve as never,
          });
        }) as never;
      }
      if (method === "session.get") {
        return Promise.resolve(entry("missing")) as never;
      }
      if (method === "tasks.promote") {
        return Promise.resolve({
          id: "new-task",
          directory: "/p",
          name: "missing",
          sessions: ["missing"],
          order: 0,
        }) as never;
      }
      return Promise.resolve(undefined) as never;
    };
    connection.send = (frame) => {
      calls.push([id, frame]);
    };
    return [id, connection] as const;
  }));
  const baseIndex = createIndex();
  const index: ClientIndex = {
    ...baseIndex,
    receive(id, frame) {
      order.push(`index:${id}`);
      return baseIndex.receive(id, frame);
    },
    remove(id) {
      order.push(`index.remove:${id}`);
      baseIndex.remove(id);
    },
  };
  let receive!: (id: string, frame: ServerFrame) => void;
  const sidecars: ClientSidecars = {
    state: store.state,
    subscribe: store.subscribe,
    connection: (id) => connections.get(id)!,
    start() {},
    stop() {
      order.push("sidecars.stop");
    },
    add(url, label) {
      calls.push(["add", url, label]);
      return Promise.resolve("added");
    },
    remove(id) {
      order.push(`sidecars.remove:${id}`);
    },
  };
  const resources = createServerResources({
    index,
    factory,
    pageReady,
    draftAttention,
    sidecars: (listener) => {
      receive = listener;
      return sidecars;
    },
  });
  return {
    resources,
    index,
    calls,
    order,
    receive,
    store,
    sidecars,
    connections,
    listReads,
  };
}

Deno.test("digest progress borrows global enumeration only before the directory is known", () => {
  const { receive, resources } = fixture();
  const global: ProgressFacts = {
    generation: "index",
    phase: "enumerating",
    eligible: null,
    completed: 20,
    queued: 0,
    chunks: 1,
    messages: 0,
    activeMs: 0,
    started: Date.now(),
    advanced: Date.now(),
  };
  const silent = { busy: false, text: "" };
  try {
    receive("local", { t: "digest.progress", values: [global] });
    assertEquals(
      resources.progress("local", "/unknown").text,
      "Indexing sessions: 20 found",
    );

    const summaries = { ...global, phase: "summaries", eligible: 50 } as const;
    receive("local", {
      t: "digest.progress",
      values: [summaries, {
        ...summaries,
        directory: "/busy",
        eligible: 7,
        completed: 2,
      }, {
        ...summaries,
        directory: "/settled",
        phase: "ready",
      }],
    });
    assertEquals(resources.progress("local", "/unknown"), silent);
    assertEquals(resources.progress("local", "/settled"), silent);
    assertEquals(
      resources.progress("local", "/busy").text,
      "Indexing sessions: 2 of 7",
    );
    assertEquals(
      resources.progress("local").text,
      "Indexing sessions: 20 of 50",
    );
  } finally {
    resources.stop();
  }
});

Deno.test("Digest scope sends only changed demand on each attachment", () => {
  const f = fixture();
  f.store.update((state) => {
    state.list[0].capabilities = ["digests"];
  });
  const project = { sidecarId: "local", directory: "/p" };
  const views: string[][] = [];
  f.connections.get("local")!.view = (view) => views.push(view.crumbs);
  const scopes = () =>
    f.calls.filter((call) => (call as unknown[])[1] === "digests.scope");
  const welcome: ServerFrame = {
    t: "welcome",
    protocol: 1,
    messages: fixtureMessagePolicy,
    requests: fixtureRequests(),
    sidecar: {
      version: "test",
      build: "test",
      instance: "test",
      harness: { kind: "test", version: "test", url: "" },
    },
  };
  try {
    f.resources.scope(project, ["session"]);
    f.resources.scope(project, ["session"], undefined, ["crumb"]);
    assertEquals(views, [[], ["crumb"]]);
    assertEquals(scopes(), [["local", "digests.scope", {
      directory: "/p",
      sessions: ["session"],
    }]]);

    f.resources.scope(project, ["session", "other"]);
    f.receive("local", welcome);
    f.resources.scope(undefined);
    assertEquals(scopes().slice(1), [
      ["local", "digests.scope", {
        directory: "/p",
        sessions: ["session", "other"],
      }],
      ["local", "digests.scope", {
        directory: "/p",
        sessions: ["session", "other"],
      }],
      ["local", "digests.scope", { sessions: [] }],
    ]);
  } finally {
    f.resources.stop();
  }
});

Deno.test("catalog page-ready input gates only current-folder warm-up, including project-only routes", async () => {
  const ready: (() => void)[] = [];
  const f = fixture(undefined, (_project, release) => {
    ready.push(release);
  });
  const connection = f.connections.get("local")!;
  connection.rpc.start = (_method, params) =>
    ({
      result: Promise.resolve({
        directory: (params as { directory: string }).directory,
        generation: "g",
        revision: 0,
        paths: { style: "posix", separator: "/" },
        values: Object.fromEntries(
          ["models", "agents", "commands", "skills", "files", "resources"].map((
            kind,
          ) => [kind, { state: "digesting", revision: 0 }]),
        ),
      }),
      release() {},
    }) as never;
  f.store.update((state) => {
    state.list[0].capabilities = ["catalogs"];
  });
  const settle = async () => {
    for (let n = 0; n < 20; n++) await Promise.resolve();
  };
  const demands = () =>
    f.calls.filter((call) => (call as unknown[])[1] === "catalogs.demand");
  try {
    f.resources.scope({ sidecarId: "local", directory: "/p" });
    await settle();
    assertEquals(demands(), []);
    ready[0]();
    await settle();
    assertEquals(demands(), [["local", "catalogs.demand", {
      directory: "/p",
      kinds: ["models", "agents", "commands", "skills"],
      intent: "warm",
      streamed: true,
    }]]);
    // A same-folder session visit borrows the resource without another release point.
    f.resources.scope({ sidecarId: "local", directory: "/p" }, ["session"]);
    await settle();
    assertEquals(ready.length, 1);
    assertEquals(demands().length, 1);
    f.resources.scope({ sidecarId: "local", directory: "/other" });
    await settle();
    ready[0](); // Retired page-ready callbacks cannot warm the wrong folder.
    await settle();
    assertEquals(demands().length, 1);
    ready[1]();
    await settle();
    assertEquals((demands()[1] as unknown[])[2], {
      directory: "/other",
      kinds: ["models", "agents", "commands", "skills"],
      intent: "warm",
      streamed: true,
    });
    // Navigation may display the repository while the selected composer uses a
    // nested native folder. The same release input follows that actual folder.
    f.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [entry("nested", "/other/src")],
    });
    f.resources.scope({ sidecarId: "local", directory: "/other" }, [], {
      sidecarId: "local",
      sessionID: "nested",
    });
    await settle();
    assertEquals(ready.length, 3);
    ready[2]();
    await settle();
    assertEquals((demands()[2] as unknown[])[2], {
      directory: "/other/src",
      kinds: ["models", "agents", "commands", "skills"],
      intent: "warm",
      streamed: true,
    });
    f.receive("local", {
      t: "index.patch",
      rev: 1,
      ops: [{ op: "upsert", entry: entry("nested", "/other/moved") }],
    });
    await settle();
    assertEquals(ready.length, 4);
    ready[3]();
    await settle();
    assertEquals((demands()[3] as unknown[])[2], {
      directory: "/other/moved",
      kinds: ["models", "agents", "commands", "skills"],
      intent: "warm",
      streamed: true,
    });
  } finally {
    f.resources.stop();
  }
});

Deno.test("same checkout catalogs and provider invalidations stay with their instance", async () => {
  const f = fixture();
  const { resources } = f;
  const snapshot = (instance: string) => ({
    directory: "/p",
    instance,
    generation: instance,
    revision: 1,
    values: {},
    paths: { style: "posix" as const, separator: "/" as const },
  });
  const targets = ["a", "b"].map((id) => ({
    id,
    kind: "test",
    label: id,
    version: "1",
    status: "connected" as const,
    capabilities: ["catalogs" as const, "providers" as const],
  }));
  f.store.update((s) => {
    s.list[0].roster = { default: "a", instances: targets };
  });
  f.connections.get("local")!.rpc.start = (method, params) => {
    f.calls.push([method, params]);
    return { result: new Promise(() => {}), release() {} } as never;
  };
  try {
    f.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: targets.map(({ id }) => ({ ...entry(id), owner: id })),
    });
    const a = resources.directoryCatalog("local", "/p", "a");
    const b = resources.directoryCatalog("local", "/p", "b");
    f.receive("local", { t: "catalog.snapshot", catalog: snapshot("a") });
    await Promise.resolve();
    assertEquals(a.state.catalog?.generation, "a");
    assertEquals(b.state.catalog, undefined);
    f.receive("local", { t: "catalog.snapshot", catalog: snapshot("b") });
    assertEquals(a.state.catalog?.generation, "a");
    assertEquals(b.state.catalog?.generation, "b");
    const changed: string[] = [];
    resources.observeProviders("local", () => changed.push("a"), "a");
    resources.observeProviders("local", () => changed.push("b"), "b");
    f.receive("local", { t: "providers.changed", instance: "b" });
    assertEquals(changed, ["b"]);
    assertEquals(resources.linked("local", "a"), true);
    f.store.update((s) => {
      s.list[0].roster = {
        default: "a",
        instances: [targets[0], { ...targets[1], status: "reconnecting" }],
      };
    });
    f.receive("local", { t: "harness", state: "connected" });
    assert(!resources.linked("local", "b"));
    assert(resources.linked("local", "a"));
    assertEquals(a.state.catalog?.generation, "a");
    assertEquals(
      f.calls.filter((row) =>
        Array.isArray(row) && row[0] === "catalogs.watch"
      ),
      [
        ["catalogs.watch", { directory: "/p", instance: "a" }],
        ["catalogs.watch", { directory: "/p", instance: "b" }],
      ],
    );
    a.release();
    b.release();
  } finally {
    resources.stop();
  }
});

Deno.test("leaf Sessions demand keeps bounded exact native scopes and projects nested idle rows and tasks without a flat project", async () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/tree" };
  const inbox: InboxSnapshot = {
    projects: [],
    tasks: [{
      id: "nested-task",
      directory: "/tree/src",
      name: "Nested",
      order: 0,
      sessions: ["tstv1-idle"],
    }],
    seen: {},
    finishes: {},
    pathTemplates: [],
    summaries: {
      "/tree": {
        directory: "/tree",
        status: "none",
        hasSessions: true,
        sessionCount: 1,
        unseenCount: 0,
        lastActivity: 1,
        authority: "current",
        scopes: ["/tree", "/tree/src"],
        topology: {
          repoID: "repo",
          canonicalRoot: "/repo",
          leafDirectory: "/tree",
          parentDirectory: "/repo",
        },
      },
    },
  };
  f.resources.scope(project);
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "g",
    revision: 0,
    summaryRevision: 0,
    epoch: f.connections.get("local")!.viewEpoch,
    inbox,
  });
  f.resources.sessionRows(project);
  assertEquals(f.listReads.map((r) => r.input.directory), [
    "/tree",
    "/tree/src",
  ]);
  const idle = {
    id: "tstv1-idle",
    directory: "/tree/src",
    title: "Idle nested",
    timeCreated: 1,
  };
  for (const read of f.listReads) {
    read.resolve({
      items: read.input.directory === "/tree/src"
        ? [{
          ...idle,
          hierarchy: projectSessionHierarchy([idle], inbox.tasks).get(idle.id),
        }]
        : [],
      older: null,
      load: {
        id: read.intent!.key,
        scope: {
          kind: "project-sessions",
          directory: read.input.directory,
          query: "",
        },
        boundary: { kind: "page", limit: 20 },
        generation: "native",
        revision: 1,
        state: "complete",
      },
    });
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(
    f.resources.sessionRows(project).filter((r) => r.kind === "session").map((
      r,
    ) => [r.id, r.group]),
    [["tstv1-idle", "nested-task"]],
  );
  publishOrder(f, "local", [["/tree", "/tree/src"]]);
  assertEquals(f.resources.projects(0).map((r) => r.directory), ["/tree"]);
  assertEquals(inbox.tasks[0].directory, "/tree/src");
  assertEquals(f.resources.tabs(project).tasks()[0].directory, "/tree/src");
  await f.resources.taskActions(project).reorder(["nested-task"]);
  assert(
    f.calls.some((call) =>
      JSON.stringify(call) ===
        JSON.stringify(["local", "tasks.reorder", {
          directory: "/tree/src",
          ids: ["nested-task"],
        }])
    ),
  );
  f.resources.stop();
});

Deno.test("project acquisition delegates default selection without a client identity or list fallback", async () => {
  const f = fixture(), p = { sidecarId: "local", directory: "/unleased" };
  const calls: unknown[] = [];
  f.connections.get("local")!.rpc.call = (method, params) => {
    calls.push([method, params]);
    return Promise.resolve(
      (params as { preferred?: string }).preferred === "remembered"
        ? { destination: "remembered", remembered: "selected" }
        : { destination: null, remembered: "unproven" },
    ) as never;
  };
  assertEquals(await f.resources.projectSession(p, "remembered"), {
    destination: "remembered",
    remembered: "selected",
  });
  assertEquals(await f.resources.projectSession(p, "missing"), {
    destination: null,
    remembered: "unproven",
  });
  assertEquals(
    calls,
    ["remembered", "missing"].map((
      preferred,
    ) => ["navigation.default", { directory: p.directory, preferred }]),
  );
  assertEquals(f.listReads.length, 0);
  f.resources.stop();
});

Deno.test("Sessions hierarchy waits for its requested page and coherent inbox but survives same-project row lease churn", async () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/p" };
  f.resources.scope(project);
  const epoch = f.connections.get("local")!.viewEpoch;
  assertEquals(f.resources.projectContents(project), "loading");
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "fixture",
    revision: 0,
    inbox: metadata(),
    epoch: epoch - 1,
  });
  const read = f.listReads[0];
  read.resolve({
    items: [{
      id: "session",
      title: "Session",
      directory: "/p",
      timeCreated: 1,
    }],
    older: "page-2",
    load: {
      id: read.intent!.key,
      scope: { kind: "project-sessions", directory: "/p" },
      boundary: { kind: "page", limit: 20 },
      generation: "source",
      revision: 1,
      state: "complete",
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(f.resources.projectContents(project), "loading");
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "fixture",
    revision: 0,
    inbox: metadata(),
    epoch,
  });
  assertEquals(f.resources.projectContents(project), "items");
  assertEquals(f.resources.sessionRows(project)[0].key, "heading:task");
  f.resources.visibleRows(project, ["session"]);
  assertEquals(f.resources.projectContents(project), "items");
  const other = { ...project, directory: "/other" };
  f.resources.scope(other);
  assertEquals(f.resources.projectContents(other), "loading");
  assertEquals(
    f.resources.projectContents(project),
    "items",
    "same-directory retained inbox and page remain coherent",
  );
  f.resources.stop();
});

Deno.test("project collection distinguishes unknown, confirmed empty and items by project", async () => {
  const f = fixture();
  const empty = { sidecarId: "local", directory: "/empty" };
  const items = { ...empty, directory: "/other" };
  const list = f.resources.projectContents;
  const snapshot = (revision: number) =>
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "fixture",
      revision,
      inbox: { ...metadata(), tasks: [] },
      epoch: f.connections.get("local")!.viewEpoch,
    });
  const answer = async (p: typeof empty, hasItem: boolean) => {
    const read = f.listReads.findLast((read) =>
      read.input.directory === p.directory
    )!;
    read.resolve({
      items: hasItem
        ? [{
          id: "item",
          title: "Item",
          directory: p.directory,
          timeCreated: 1,
        }]
        : [],
      older: null,
      load: {
        id: read.intent!.key,
        scope: { kind: "project-sessions", directory: p.directory },
        boundary: { kind: "page", limit: 20 },
        generation: "source",
        revision: 1,
        state: "complete",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  try {
    f.resources.scope(empty);
    assertEquals(list(empty), "loading");
    snapshot(1);
    assertEquals(list(empty), "loading");
    await answer(empty, false);
    assertEquals(list(empty), "empty");

    f.resources.scope(items);
    assertEquals(list(items), "loading");
    await answer(items, true);
    assertEquals(list(items), "loading", "waiting for the scoped task answer");
    assertEquals(
      f.resources.sessionCollection(items).state.value,
      undefined,
      "a first native page without coherent task membership is not retained display data",
    );
    snapshot(2);
    assertEquals(list(items), "items");

    f.resources.scope(empty);
    assertEquals(list(empty), "empty", "revisit with a valid cache");
    f.resources.scope(items);
    assertEquals(list(items), "items", "revisit with a valid cache");
  } finally {
    f.resources.stop();
  }
});

Deno.test("mandatory and task context paints with a coherent inbox while its list boundary is still loading", () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/p" };
  f.resources.scope(project);
  const epoch = f.connections.get("local")!.viewEpoch;
  f.receive("local", {
    t: "index.snapshot",
    epoch,
    rev: 0,
    entries: [entry()],
  });
  f.receive("local", {
    t: "inbox.snapshot",
    epoch,
    generation: "fixture",
    revision: 0,
    inbox: metadata(),
  });
  const collection = f.resources.sessionCollection(project);
  assertEquals(collection.state.tag, "loading");
  assert(collection.state.value?.some((row) => row.key === "session"));
  assertEquals(collection.progress.busy, true);
  assert(f.resources.sessionRows(project).some((row) => row.key === "session"));
  f.resources.stop();
});

Deno.test("Discovered shows every published root before the session page answers", async () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/p" };
  const ids = ["discovered-a", "discovered-b"];
  const aggregate = taskEntityID("discovered", project.directory);
  try {
    f.resources.scope(project);
    const epoch = f.connections.get("local")!.viewEpoch;
    f.receive("local", {
      t: "inbox.snapshot",
      epoch,
      generation: "fixture",
      revision: 0,
      inbox: {
        ...metadata(),
        entities: {
          [entityKey("task", aggregate)]: {
            ...presentedEntity("task", aggregate, "none"),
            discovered: {
              roots: ids.length,
              members: ids.length,
              roster: ids.map((id) => discoveredRoot(entry(id))),
            },
          },
        },
      },
    });
    const tabs = f.resources.tabs(project);
    const rootIDs = (query?: string) =>
      f.resources.sessionCollection(project, query).discovered.rows.flatMap((
        row,
      ) => row.kind === "session" && row.depth === 0 ? [row.id] : []).sort();
    const collection = f.resources.sessionCollection(project);
    assertEquals(tabs.discovered()?.count, ids.length);
    assertEquals(collection.progress.busy, true);
    assertEquals(collection.discovered.state.tag, "loading");
    assertEquals(collection.discovered.state.value?.length, ids.length);
    assertEquals(rootIDs(), ids);
    assertEquals(
      collection.rows.some((row) =>
        row.kind === "session" && ids.includes(row.id)
      ),
      false,
      "the Sessions sidebar has its own bounded native viewport",
    );
    const read = f.listReads[0];
    read.resolve({
      items: [entry("session")],
      older: "more-native-history",
      load: {
        id: read.intent!.key,
        scope: { kind: "project-sessions", directory: project.directory },
        boundary: { kind: "page", limit: 20 },
        generation: "native",
        revision: 1,
        state: "complete",
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(rootIDs(), ids, "first native page proves neither root");
    assertEquals(rootIDs(ids[0]), [ids[0]], "search does not wait for native");
    assertEquals(
      tabs.discovered()?.count,
      ids.length,
      "tab is not a search count",
    );
  } finally {
    f.resources.stop();
  }
});

Deno.test("Project Map shows roster-only discovery alongside opened task and taskless sessions before native paging", () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/p" };
  const aggregate = taskEntityID("discovered", "/p");
  const task = metadata().tasks[0];
  const entries = [entry("session"), entry("loose")];
  const hierarchy = projectSessionHierarchy(entries, [task]);
  try {
    f.resources.scope(project);
    const epoch = f.connections.get("local")!.viewEpoch;
    f.receive("local", {
      t: "index.snapshot",
      rev: 0,
      epoch,
      entries: entries.map((entry) => ({
        ...entry,
        hierarchy: hierarchy.get(entry.id),
      })),
    });
    f.receive("local", {
      t: "inbox.snapshot",
      epoch,
      generation: "map",
      revision: 0,
      inbox: {
        ...metadata(),
        entities: {
          [entityKey("session", "session")]: {
            ...sessionEntity("session", { state: "none", terminal: 0 }),
            opened: true,
          },
          [entityKey("session", "loose")]: {
            ...sessionEntity("loose", { state: "none", terminal: 0 }),
            opened: true,
          },
          [entityKey("task", aggregate)]: {
            ...presentedEntity("task", aggregate, "none"),
            discovered: {
              roots: 2,
              members: 2,
              roster: ["loose", "not-indexed"].map((id) =>
                discoveredRoot(entry(id))
              ),
            },
          },
        },
      },
    });
    const read = f.resources.projectSessionMapCollection(project);
    assertEquals(
      read.value?.filter((row) => row.kind === "session").map((
        row,
      ) => [row.key, row.group]),
      [
        ["session", task.id],
        ["loose", "map-taskless"],
      ],
    );
    assertEquals(
      f.resources.projectSessionMapCollection(project, "not-indexed", {
        showClosed: true,
        showSubsessions: false,
      }).value
        ?.filter((row) => row.kind === "session").map((row) => row.key),
      ["not-indexed"],
    );
    assertEquals(read.filterCounts.closedCount, 1);
  } finally {
    f.resources.stop();
  }
});

Deno.test("wakaba project map, session lookup and discovered lamp share contributing leaves without mixing task tabs", () => {
  const f = fixture();
  const root = "/wakaba",
    live = "/wakaba.goodies-look",
    old = "/wakaba.home-domains-look";
  const project = { sidecarId: "local", directory: root };
  const tasks = [
    {
      id: "main",
      directory: root,
      name: "Main",
      order: 0,
      sessions: ["main-session"],
    },
    {
      id: "child-task",
      directory: live,
      name: "Child",
      order: 1,
      sessions: ["child-opened"],
    },
  ];
  const rows = [
    entry("main-session", root),
    entry("child-opened", live),
    { ...entry("found3", live), archived: true },
  ];
  const hierarchy = projectSessionHierarchy(rows, tasks);
  const summary = (directory: string): ProjectSummary => ({
    directory,
    archived: directory === old,
    availability: directory === old ? "removed" : "present",
    hasSessions: true,
    status: "none",
    unseenCount: 0,
    sessionCount: 1,
    lastActivity: 2,
    authority: "current",
    scopes: [directory],
    topology: {
      repoID: "wakaba",
      canonicalRoot: root,
      leafDirectory: directory,
      ...(directory === root ? {} : { parentDirectory: root }),
    },
  });
  const discovered = (directory: string, ids: string[]): EntityState => {
    const id = taskEntityID("discovered", directory);
    return {
      ...presentedEntity("task", id, "finished", true),
      discovered: {
        roots: ids.length,
        members: ids.length,
        roster: ids.map((id) => discoveredRoot(entry(id, directory))),
      },
    };
  };
  try {
    f.resources.scope(project);
    const epoch = f.connections.get("local")!.viewEpoch;
    f.receive("local", {
      t: "index.snapshot",
      rev: 0,
      epoch,
      entries: rows.map((row) => ({
        ...row,
        hierarchy: hierarchy.get(row.id),
      })),
    });
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "wakaba",
      revision: 0,
      summaryRevision: 0,
      entityRevision: 0,
      epoch,
      inbox: {
        projects: [],
        tasks,
        seen: {},
        finishes: {},
        pathTemplates: [],
        summaries: Object.fromEntries(
          [root, live, old].map((d) => [d, summary(d)]),
        ),
        entities: {
          [entityKey("project", root)]: presentedEntity(
            "project",
            root,
            "finished",
            true,
          ),
          [entityKey("checkout", old)]: presentedEntity(
            "checkout",
            old,
            "finished",
            true,
          ),
          [entityKey("session", "main-session")]: {
            ...sessionEntity("main-session", { state: "working", terminal: 0 }),
            opened: true,
          },
          [entityKey("session", "child-opened")]: {
            ...sessionEntity("child-opened", { state: "none", terminal: 0 }),
            opened: true,
          },
          ...Object.fromEntries(
            ["found1", "found2", "found3", "old-found", "nested-found"].map((
              id,
            ) => [
              entityKey("session", id),
              sessionEntity(id, {
                state: "finishedUnseen",
                terminal: 10,
                unseen: true,
              }),
            ]),
          ),
          [entityKey("task", taskEntityID("discovered", live))]: discovered(
            live,
            ["found1", "found2", "found3"],
          ),
          [entityKey("task", taskEntityID("discovered", old))]: discovered(
            old,
            ["old-found"],
          ),
          [entityKey("task", taskEntityID("discovered", live + "/src"))]:
            discovered(live + "/src", ["nested-found"]),
        },
      },
    });
    const map = f.resources.projectSessionMapCollection(project);
    assertEquals(
      map.value?.filter((r) => r.kind === "session").map((r) => r.id).sort(),
      ["main-session", "child-opened", "found1", "found2", "found3"].sort(),
    );
    assertEquals(map.session("child-opened")?.opened, true);
    assertEquals(map.session("found1")?.title, "found1");
    assertEquals(map.session("found1")?.timeCreated, 1);
    assertEquals(map.session("found1")?.active, true);
    assertEquals(map.session("found3")?.archived, true);
    assertEquals(map.session("found3")?.active, true);
    assertEquals(map.session("old-found"), undefined);
    assertEquals(f.resources.tabs(project).taskTabs().map((t) => t.id), [
      "main",
    ]);
    assertEquals(f.resources.tabs(project).discovered()?.count, 3);
    assertEquals(f.resources.tabs(project).discovered()?.status, "finished");
    const before = f.resources.tabSnapshot(project);
    f.receive("local", {
      t: "inbox.summaries",
      generation: "wakaba",
      from: 0,
      revision: 1,
      summaries: [{ ...summary(live), scopes: [live, live + "/src"] }],
    });
    const after = f.resources.tabSnapshot(project);
    assertNotStrictEquals(after, before);
    assertEquals(
      after.discoveredDirectories,
      [root, live, live + "/src"].sort(),
    );
    assertEquals(f.resources.tabs(project).discovered()?.count, 4);
    assertEquals(f.resources.tabs(project).taskTabs().map((t) => t.id), [
      "main",
    ]);
    f.receive("local", {
      t: "inbox.entities",
      generation: "wakaba",
      entityRevision: 1,
      entities: {
        [entityKey("checkout", old)]: {
          ...presentedEntity("checkout", old, "working"),
          liveWork: true,
        },
      },
    });
    assertEquals(
      f.resources.projectSessionMapCollection(project).session("old-found")
        ?.active,
      true,
    );
    assertEquals(f.resources.tabs(project).discovered()?.count, 5);
    assertEquals(
      f.resources.projectSessionMapCollection({ ...project, directory: old })
        .session("old-found")?.id,
      "old-found",
    );
  } finally {
    f.resources.stop();
  }
});

for (const source of ["task", "project"] as const) {
  Deno.test(`Project Map includes opened sessions from the ${source} list before index metadata arrives`, async () => {
    const f = fixture(), project = { sidecarId: "local", directory: "/p" };
    const task = metadata().tasks[0];
    const root = { ...entry("session"), title: "Listed session" };
    const listed = {
      ...root,
      hierarchy: projectSessionHierarchy([root], [task]).get(root.id),
    };
    const connection = f.connections.get("local")!;
    const previous = connection.rpc.call;
    connection.rpc.call = ((method, params, options) =>
      method === "tasks.sessionsList"
        ? Promise.resolve([listed]) as never
        : previous(method, params, options)) as typeof previous;
    try {
      f.resources.scope(project);
      f.receive("local", {
        t: "inbox.snapshot",
        epoch: connection.viewEpoch,
        generation: "map",
        revision: 0,
        inbox: {
          ...metadata(),
          entities: {
            ...metadata().entities,
            [entityKey("session", root.id)]: {
              ...sessionEntity(root.id, { state: "none", terminal: 0 }),
              opened: true,
            },
          },
        },
      });
      if (source === "task") {
        await f.resources.taskSessionMap(project, task.id).settle();
      } else {
        f.resources.sessionCollection(project);
        const read = f.listReads[0];
        read.resolve({
          items: [listed],
          older: null,
          load: {
            id: read.intent!.key,
            scope: { kind: "project-sessions", directory: "/p" },
            boundary: { kind: "page", limit: 20 },
            generation: "source",
            revision: 1,
            state: "complete",
          },
        });
        await new Promise((resolve) =>
          setTimeout(resolve, 0)
        );
        assertEquals(
          f.resources.sessionCollection(project).rows.filter((row) =>
            row.kind === "session"
          ).map((row) => row.key),
          [root.id],
        );
      }
      assertEquals(f.index.getMetadata("local", root.id), undefined);
      assertEquals(
        f.resources.projectSessionMapCollection(project).value?.filter((row) =>
          row.kind === "session"
        ).map((row) => [row.key, row.group, row.title]),
        [[root.id, task.id, root.title]],
      );
      assertEquals(
        f.resources.projectSessionMapCollection(project, "Listed").value
          ?.filter(
            (row) => row.kind === "session",
          ).map((row) => row.key),
        [root.id],
      );
    } finally {
      f.resources.stop();
    }
  });
}

for (const attention of ["working", "blocked", "finished"] as const) {
  Deno.test(`Project Map keeps last-known ${attention} roots visible through a disconnect`, () => {
    const f = fixture(), project = { sidecarId: "local", directory: "/p" };
    try {
      f.resources.scope(project);
      const epoch = f.connections.get("local")!.viewEpoch;
      const root = entry("session");
      f.receive("local", {
        t: "index.snapshot",
        rev: 0,
        epoch,
        entries: [{
          ...root,
          hierarchy: projectSessionHierarchy([root], metadata().tasks).get(
            root.id,
          ),
        }],
      });
      f.receive("local", {
        t: "inbox.snapshot",
        epoch,
        generation: "attention",
        revision: 0,
        inbox: {
          ...metadata(),
          entities: {
            "session:session": {
              ...presentedEntity("session", "session", attention),
            },
          },
        },
      });
      for (const disconnected of [false, true]) {
        f.store.update((draft) => {
          draft.list[0].status = disconnected ? "reconnecting" : "connected";
        });
        assertEquals(f.resources.entities("local").isStale, disconnected);
        const map = f.resources.projectSessionMapCollection(project);
        assertEquals(
          map.value?.filter((row) => row.kind === "session").map((row) =>
            row.id
          ),
          ["session"],
        );
        assertEquals(map.filterCounts.closedCount, 0);
      }
      f.store.update((draft) => {
        draft.list[0].status = "connected";
      });
      f.receive("local", {
        t: "inbox.snapshot",
        epoch,
        generation: "attention",
        revision: 1,
        inbox: {
          ...metadata(),
          entities: {
            "session:session": {
              ...presentedEntity("session", "session", "none"),
            },
          },
        },
      });
      const map = f.resources.projectSessionMapCollection(project);
      assertEquals(map.value?.filter((row) => row.kind === "session"), []);
      assertEquals(map.filterCounts.closedCount, 1);
    } finally {
      f.resources.stop();
    }
  });
}

Deno.test("Task Map resource shares acquisition, learns archive metadata and exposes failed reads for exact retry", async () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/p" };
  const task = metadata().tasks[0];
  const root = { ...entry("session"), archived: true };
  let reads = 0, fail = false;
  const connection = f.connections.get("local")!;
  const previous = connection.rpc.call;
  connection.rpc.call = ((method, params, options) => {
    if (method !== "tasks.sessionsList") {
      return previous(method, params, options);
    }
    reads++;
    if (fail) return Promise.reject(new Error("Task list unavailable"));
    return Promise.resolve([{
      ...root,
      hierarchy: projectSessionHierarchy([root], [task]).get(root.id),
    }]) as never;
  }) as typeof previous;
  try {
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "map",
      revision: 0,
      inbox: metadata(),
    });
    const owner = f.resources.taskSessionMap(project, task.id);
    assertStrictEquals(f.resources.taskSessionMap(project, task.id), owner);
    assertEquals(owner.state.tag, "first-loading");
    await owner.settle();
    assertEquals(owner.state.value?.[0].archived, true);
    assertEquals(f.resources.sessionRecord?.("local", root.id)?.archived, true);
    assertEquals(reads, 1);
    fail = true;
    await owner.refresh();
    assertEquals(owner.state.tag, "failed");
    fail = false;
    await owner.refresh();
    assertEquals(owner.state.tag, "ready");
    assertEquals(reads, 3);
  } finally {
    f.resources.stop();
  }
});

Deno.test("D81 / 2.191: known Discovered titles are searchable without acquiring native history", () => {
  const f = fixture(), project = { sidecarId: "local", directory: "/p" };
  const roster = Array.from(
    { length: 4_000 },
    (_, i) => discoveredRoot(entry(`indexed-${i}`)),
  );
  const aggregate = taskEntityID("discovered", project.directory);
  try {
    f.resources.scope(project);
    f.receive("local", {
      t: "inbox.snapshot",
      epoch: f.connections.get("local")!.viewEpoch,
      generation: "fixture",
      revision: 0,
      inbox: {
        ...metadata(),
        entities: {
          [entityKey("task", aggregate)]: {
            ...presentedEntity("task", aggregate, "none"),
            discovered: {
              roots: roster.length,
              members: roster.length,
              roster,
            },
          },
        },
      },
    });
    const c = f.resources.sessionCollection(project);
    assertEquals(f.resources.tabs(project).discovered()?.count, roster.length);
    assertEquals(c.discovered.rows.length, roster.length);
    assertEquals(f.listReads.length, 1);
    const uncommon = f.resources.sessionCollection(project, "indexed-3999");
    assertEquals(uncommon.discovered.rows.map((row) => row.key), [
      "indexed-3999",
    ]);
    assertEquals(
      f.listReads.length,
      2,
      "one bounded query page, no native scan",
    );
    assert(f.listReads.every(({ input }) => !input.before));
  } finally {
    f.resources.stop();
  }
});

Deno.test("@load @sessions digest-only patches do zero project-row recomputations and zero attention-map rebuilds", () => {
  const revisions: { revision: number }[] = [];
  const factory: StateFactory = (initial) => {
    if ("revision" in initial && "keys" in initial) {
      revisions.push(initial as { revision: number });
    }
    return createState(initial);
  };
  const f = fixture(factory);
  publishOrder(f, "local", ["/p", "/other"]);
  f.receive("local", {
    t: "index.snapshot",
    rev: 0,
    entries: [entry(), entry("other", "/other")],
  });
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "fixture",
    revision: 0,
    inbox: metadata(),
  });
  f.receive("local", {
    t: "approvals",
    approvals: { enabled: ["session"], revision: 1 },
  });
  const rows = f.resources.projects(100);
  const metadataRows = f.resources.metadataEntries();
  let attentionBuilds = 0;
  const requests = f.connections.get("local")!.rpc.requests;
  const operations = requests.operations.bind(requests);
  requests.operations = () => {
    attentionBuilds++;
    return operations();
  };
  const before = revisions.map((r) => r.revision);
  f.receive("local", {
    t: "index.patch",
    rev: 1,
    ops: [{
      op: "digest",
      id: "session",
      revision: 1,
      summary: { state: "ready", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: null,
    }],
  });
  const after = f.resources.projects(100);
  f.resources.metadataEntries();
  f.resources.tabSnapshot({ sidecarId: "local", directory: "/p" });
  assertEquals(
    revisions.map((r) => r.revision),
    before,
    "owner revisions count project-row recomputations",
  );
  assertEquals(attentionBuilds, 0, "the request attention map is not rebuilt");
  after.forEach((row, i) => assertStrictEquals(row, rows[i]));
  f.resources.metadataEntries().forEach((row, i) =>
    assertStrictEquals(row, metadataRows[i])
  );
  assertEquals(f.resources.entry("local", "session")?.digest.state, "ready");
  const upsert = structuredClone(f.resources.entry("local", "session")!);
  upsert.digest.revision = 2;
  f.receive("local", {
    t: "index.patch",
    rev: 2,
    ops: [{ op: "upsert", entry: upsert }],
  });
  f.resources.projects(100);
  assertEquals(revisions.map((r) => r.revision), before);
  assertEquals(attentionBuilds, 0);
  f.resources.stop();
});

Deno.test("project keys maintain membership, lamps, unread, name collisions and unaffected row identity", () => {
  const f = fixture();
  const a = {
    ...entry("a", "/one/shared"),
    status: "idle" as const,
    attention: { ...entry().attention, permissions: 0 },
  };
  const b = { ...a, id: "b", directory: "/two/shared" };
  publishOrder(f, "local", [a.directory, b.directory, "/empty"]);
  f.receive("local", { t: "index.snapshot", rev: 0, entries: [a, b] });
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "fixture",
    revision: 0,
    inbox: {
      ...metadata(),
      projects: [],
      tasks: [],
      seen: {},
      finishes: { a: 2 },
      entities: {
        [entityKey("project", a.directory)]: presentedEntity(
          "project",
          a.directory,
          "finished",
          true,
        ),
      },
      discovered: ["/empty"],
    },
  });
  const rows = f.resources.projects(100),
    other = rows.find((r) => r.directory === b.directory)!;
  assertEquals(f.resources.duplicateProjectName("shared"), true);
  assertEquals(
    rows.find((r) => r.directory === a.directory)?.status,
    "finished",
  );
  assertEquals(rows.find((r) => r.directory === a.directory)?.sessionCount, 1);
  f.receive("local", {
    t: "inbox.patch",
    generation: "fixture",
    from: 0,
    revision: 1,
    ops: [{ op: "seen", sessionID: "a", time: 3 }],
  });
  f.receive("local", {
    t: "inbox.entities",
    generation: "fixture",
    entityRevision: 1,
    live: true,
    entities: {
      [entityKey("session", "a")]: sessionEntity("a", {
        state: "none",
        terminal: 2,
      }),
      ...Object.fromEntries([projectEntityEntry(a.directory, "none")]),
    },
  });
  assertEquals(
    f.resources.projectRow({ sidecarId: "local", directory: a.directory }, 100)
      ?.status,
    "none",
  );
  assertStrictEquals(
    f.resources.projects(100).find((r) => r.directory === b.directory),
    other,
  );
  publishOrder(f, "local", [[a.directory, "/moved"], b.directory, "/empty"], 2);
  f.receive("local", {
    t: "index.patch",
    rev: 1,
    ops: [{
      op: "upsert",
      entry: { ...a, directory: "/moved", status: "busy" },
    }],
  });
  const moved = f.resources.projects(100);
  f.receive("local", {
    t: "inbox.entities",
    generation: "fixture",
    entityRevision: 2,
    live: true,
    entities: {
      [entityKey("session", "a")]: sessionEntity("a", {
        state: "working",
        terminal: 2,
      }),
      ...Object.fromEntries([projectEntityEntry("/moved", "working")]),
    },
  });
  const currentMoved = f.resources.projects(100);
  assertEquals(moved.some((r) => r.directory === a.directory), false);
  assertEquals(f.resources.duplicateProjectName("shared"), false);
  assertEquals(moved.find((r) => r.directory === "/moved")?.sessionIDs, "a");
  assertEquals(
    currentMoved.find((r) => r.directory === "/moved")?.status,
    "working",
  );
  f.receive("local", {
    t: "index.patch",
    rev: 2,
    ops: [{ op: "remove", id: "a" }],
  });
  assertEquals(
    f.resources.projects(100).some((r) => r.directory === "/moved"),
    false,
  );
  f.resources.stop();
});

Deno.test("notification delivery projects the target's project, task and session for every session note", () => {
  const f = fixture();
  const root = { ...entry("root", "/other"), title: "Search implementation" };
  const child = {
    ...entry("child", "/other"),
    parentID: root.id,
    title: "Verify index",
  };
  const task = {
    id: "task",
    directory: "/other",
    name: "Search",
    sessions: [root.id],
    order: 1,
  };
  const hierarchy = projectSessionHierarchy([root, child], [task]);
  f.receive("local", {
    t: "index.snapshot",
    rev: 0,
    entries: [root, child].map((row) => ({
      ...row,
      hierarchy: hierarchy.get(row.id),
    })),
  });
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "notification-location",
    revision: 0,
    inbox: {
      ...metadata(),
      tasks: [task],
    },
  });
  const hub = new NotificationHub(
    () => ({ channels: [] }),
    async () => {},
    () => {},
    f.resources.notificationLocation,
  );
  for (
    const kind of ["done", "permission", "question", "error", "info"] as const
  ) {
    const note = hub.publish({
      id: kind,
      kind,
      sessionRef: { sidecar: "local", session: child.id },
      title: kind,
      actions: [],
    });
    assertEquals(note.location, {
      project: { name: "other" },
      task: "Search",
      session: "Verify index",
    });
    assertEquals(notificationBody(note), "other · Search · Verify index");
  }
  f.receive("local", {
    t: "inbox.patch",
    generation: "notification-location",
    from: 0,
    revision: 1,
    ops: [{ op: "task.remove", id: task.id }],
  });
  const background = hub.publish({
    id: "background",
    kind: "done",
    sessionRef: { sidecar: "local", session: child.id },
    title: "Session done",
    actions: [],
  });
  assertEquals(notificationBody(background), "other · Search · Verify index");
  f.resources.stop();
});

Deno.test("duplicate checkout hints follow native project name publications", () => {
  const f = fixture();
  const a = "/one/shared", b = "/two/shared";
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "names",
    revision: 0,
    inbox: metadata(),
  });
  const summary = (directory: string, name?: string) => ({
    directory,
    presentation: { id: directory, name },
    hasSessions: true,
    status: null,
    sessionCount: 1,
    unseenCount: 0,
    lastActivity: null,
    authority: "current" as const,
  });
  const publish = (from: number, ...summaries: ReturnType<typeof summary>[]) =>
    f.receive("local", {
      t: "inbox.summaries",
      generation: "names",
      from,
      revision: from + summaries.length,
      summaries,
    });
  publish(0, summary(a), summary(b));
  assertEquals(f.resources.duplicateProjectName("shared"), true);
  publish(2, summary(a, "Shared app"));
  assertEquals(f.resources.duplicateProjectName("shared"), false);
  assertEquals(f.resources.duplicateProjectName("Shared app"), false);
  publish(3, summary(b, "Shared app"));
  assertEquals(f.resources.duplicateProjectName("Shared app"), true);
});

Deno.test("keyed project attention follows operation lifetimes, task membership, policy and native link", () => {
  const f = fixture();
  const session = {
    ...entry(),
    status: "idle" as const,
    attention: { ...entry().attention, permissions: 0 },
  };
  f.receive("local", {
    t: "index.snapshot",
    rev: 0,
    entries: [session, { ...session, id: "other" }],
  });
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "fixture",
    revision: 0,
    inbox: { ...metadata(), finishes: {}, supervision: {}, entities: {} },
  });
  const p = { sidecarId: "local", directory: "/p" };
  f.resources.projects(100);
  const rpc = f.connections.get("local")!.rpc;
  rpc.requests.connect({ id: "window", expiresAt: Date.now() + 60_000 }, 64);
  const operation = rpc.start("session.rename", {
    sessionID: "session",
    title: "New",
  }, { owner: "task" });
  void operation.result.catch(() => {});
  // An operation not yet received remains in its request owner, not in any lamp.
  assertEquals(f.resources.projectRow(p, 100)?.status, "none");
  assertEquals(
    f.resources.inbox("local").entities.get("session:session"),
    undefined,
  );
  f.receive("local", {
    t: "inbox.patch",
    generation: "fixture",
    from: 0,
    revision: 1,
    ops: [{
      op: "task.upsert",
      task: { ...metadata().tasks[0], sessions: ["other"] },
    }],
  });
  assertEquals(
    f.resources.inbox("local").entities.get("session:other"),
    undefined,
  );
  rpc.receive({
    t: "request.result",
    ref: operation.state.ref,
    seq: 1,
    outcome: { ok: true, result: null },
  });
  assertEquals(f.resources.projectRow(p, 100)?.status, "none");
  f.receive("local", {
    t: "index.patch",
    rev: 1,
    ops: [{
      op: "upsert",
      entry: {
        ...session,
        attention: { ...session.attention, permissions: 1 },
      },
    }],
  });
  f.receive("local", {
    t: "inbox.entities",
    generation: "fixture",
    entityRevision: 1,
    live: true,
    entities: {
      [entityKey("session", "session")]: sessionEntity("session", {
        state: "needsYou",
        terminal: 0,
      }),
      ...Object.fromEntries([projectEntityEntry("/p", "blocked")]),
    },
  });
  assertEquals(f.resources.projectRow(p, 100)?.status, "blocked");
  f.receive("local", {
    t: "approvals",
    approvals: { enabled: ["session"], revision: 1 },
  });
  f.receive("local", {
    t: "inbox.entities",
    generation: "fixture",
    entityRevision: 2,
    live: true,
    entities: {
      [entityKey("session", "session")]: sessionEntity("session", {
        state: "none",
        terminal: 0,
      }),
      ...Object.fromEntries([projectEntityEntry("/p", "none")]),
    },
  });
  assertEquals(f.resources.projectRow(p, 100)?.status, "none");
  f.store.update((state) => {
    state.list[0].harness = "reconnecting";
  });
  assertEquals(f.resources.projectRow(p, 100)?.status, "none");
  f.resources.stop();
});

Deno.test("server resources stage frames and expose acceptance after approvals, index and inbox", () => {
  const f = fixture(), seen: unknown[] = [];
  f.resources.approvals("local").subscribe(() => f.order.push("approvals"));
  f.resources.inbox("local").subscribe(() => f.order.push("inbox"));
  f.resources.observe({
    frame(id, frame, accepted) {
      f.order.push("observer1");
      seen.push([id, frame.t, accepted, f.resources.entry(id, "session")?.id]);
    },
  });
  const release = f.resources.observe({
    frame() {
      f.order.push("observer2");
    },
  });
  f.receive("local", {
    t: "approvals",
    approvals: { enabled: ["session"], revision: 0 },
  });
  assertEquals(f.order, ["approvals", "observer1", "observer2"]);
  f.order.length = 0;
  f.receive("local", { t: "index.snapshot", rev: 0, entries: [entry()] });
  assertEquals(f.order, ["index:local", "observer1", "observer2"]);
  assertEquals(seen.at(-1), ["local", "index.snapshot", true, "session"]);
  f.receive("local", {
    t: "index.patch",
    rev: 4,
    ops: [{ op: "remove", id: "session" }],
  });
  assertEquals(seen.at(-1), ["local", "index.patch", false, "session"]);
  assertEquals(f.calls, [["local", { t: "resnapshot" }]]);
  f.order.length = 0;
  release();
  release();
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "fixture",
    revision: 0,
    inbox: metadata(),
  });
  assertEquals(f.order, ["inbox", "observer1"]);
  assertEquals(f.resources.inbox("local").state.inbox, metadata());
  f.resources.stop();
});

Deno.test("server resources cache per server and per server-directory with readiness ports", async () => {
  const f = fixture(), p = { sidecarId: "local", directory: "/p" };
  assertStrictEquals(f.resources.sidecars, f.sidecars);
  assertStrictEquals(f.resources.inbox("local"), f.resources.inbox("local"));
  assertNotStrictEquals(
    f.resources.inbox("local"),
    f.resources.inbox("remote"),
  );
  assertStrictEquals(
    f.resources.approvals("local"),
    f.resources.approvals("local"),
  );
  assertNotStrictEquals(
    f.resources.approvals("local"),
    f.resources.approvals("remote"),
  );
  assertStrictEquals(f.resources.tabs(p), f.resources.tabs({ ...p }));
  assertNotStrictEquals(
    f.resources.tabs(p),
    f.resources.tabs({ ...p, directory: "/other" }),
  );
  assertNotStrictEquals(
    f.resources.tabs(p),
    f.resources.tabs({ ...p, sidecarId: "remote" }),
  );
  assertNotStrictEquals(f.resources.taskActions(p), f.resources.taskActions(p));
  // No index row or view-sync effect: pin must still resolve authoritative metadata.
  assertEquals((await f.resources.tabs(p).pin("missing")).id, "new-task");
  assertEquals(f.calls.slice(0, 2), [
    ["local", "session.get", { sessionID: "missing" }],
    ["local", "tasks.promote", {
      name: "missing",
      sessionID: "missing",
    }],
  ]);
  f.resources.stop();
});

Deno.test("server resource removal preserves observer order and evicts every server-owned cache", () => {
  const f = fixture(),
    inbox = f.resources.inbox("remote"),
    approvals = f.resources.approvals("remote");
  const p = { sidecarId: "remote", directory: "/p" },
    tabs = f.resources.tabs(p);
  f.receive("remote", { t: "index.snapshot", rev: 0, entries: [entry()] });
  f.resources.observe({
    removed(id) {
      assertEquals(f.resources.entry(id, "session"), undefined);
      assertStrictEquals(f.resources.inbox(id), inbox);
      f.order.push(`removed:${id}`);
    },
  });
  f.order.length = 0;
  f.resources.remove("remote");
  assertEquals(f.order, [
    "index.remove:remote",
    "removed:remote",
    "sidecars.remove:remote",
  ]);
  assertNotStrictEquals(f.resources.inbox("remote"), inbox);
  assertNotStrictEquals(f.resources.approvals("remote"), approvals);
  assertNotStrictEquals(f.resources.tabs(p), tabs);
  f.resources.stop();
});

Deno.test("server resources project per-server attention and labelled projects from live liveness", () => {
  const f = fixture();
  for (const id of ["local", "remote"]) {
    f.receive(id, { t: "index.snapshot", rev: 0, entries: [entry()] });
    f.receive(id, {
      t: "inbox.snapshot",
      generation: "fixture",
      revision: 0,
      inbox: metadata(),
    });
  }
  f.receive("local", {
    t: "approvals",
    approvals: { enabled: ["session"], revision: 0 },
  });
  assertEquals(
    f.resources.entries().map((e) => [e.sidecarId, e.attention.permissions]),
    [["local", 1], ["remote", 1]],
  );
  f.receive("local", {
    t: "inbox.entities",
    generation: "fixture",
    entityRevision: 1,
    live: true,
    entities: {
      [entityKey("session", "session")]: sessionEntity("session", {
        state: "working",
        terminal: 2,
      }),
      ...Object.fromEntries([projectEntityEntry("/p", "working")]),
    },
  });
  assertEquals(
    f.resources.projectEntries({ sidecarId: "local", directory: "/other" }),
    [],
  );
  publishOrder(f, "local", ["/p"]);
  publishOrder(f, "remote", ["/p"]);
  assertEquals(
    f.resources.projects(100).map((p) => [p.sidecarId, p.label, p.status]),
    [["local", "This server", "working"], [
      "remote",
      "Other machine",
      "blocked",
    ]],
  );
  f.store.update((s) => {
    s.list[0].harness = "reconnecting";
  });
  assertEquals(f.resources.entries()[0].attention.permissions, 1);
  assertEquals(f.resources.entry("local", "session")?.attention.permissions, 1);
  f.resources.stop();
});

Deno.test("server resource tabs cache semantic snapshots while commands and sync borrow invocation-current metadata", () => {
  const f = fixture(), p = { sidecarId: "local", directory: "/p" };
  f.receive("local", {
    t: "index.snapshot",
    rev: 0,
    entries: [entry(), entry("other", "/other")],
  });
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "fixture",
    revision: 0,
    inbox: metadata(),
  });
  const snapshot = f.resources.tabSnapshot(p);
  const live = f.resources.inbox("local").state.inbox;
  assertStrictEquals(
    snapshot.entries[0].attention,
    f.resources.entry("local", "session")!.attention,
  );
  assertEquals(snapshot.inbox.tasks[0], live.tasks[0]);
  assertEquals(snapshot.inbox.seen, live.seen);
  assertEquals(snapshot.inbox.finishes, live.finishes);
  assertStrictEquals(snapshot, f.resources.tabSnapshot(p));
  f.receive("local", {
    t: "index.patch",
    rev: 1,
    ops: [{
      op: "upsert",
      entry: {
        ...entry(),
        attention: { ...entry().attention, permissions: 9 },
      },
    }],
  });
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "fixture",
    revision: 0,
    inbox: { ...metadata(), tasks: [], seen: {}, finishes: {} },
  });
  const current = f.resources.tabSnapshot(p);
  assertNotStrictEquals(current, snapshot);
  assertEquals(current.entries[0].attention.permissions, 9);
  assertEquals(current.inbox.tasks, []);
  assertEquals(current.inbox.seen, {});
  assertEquals(current.inbox.finishes, {});
  f.resources.syncTabs(p, snapshot, { sidecarId: "local", sessionID: "other" });
  const tabs = f.resources.tabs(p);
  assertEquals(tabs.state.selected, undefined);
  f.resources.syncTabs(p, f.resources.tabSnapshot(p), {
    sidecarId: "local",
    sessionID: "session",
  });
  assertEquals(tabs.state.selected, undefined);
  assertEquals(tabs.state.selected?.kind === "discovered", false);
  assertEquals(tabs.tabs(), []);
  const row = { ...entry(), attention: current.entries[0].attention };
  const task = {
    id: "assigned",
    directory: "/p",
    name: "Assigned",
    order: 0,
    sessions: [row.id],
  };
  f.receive("local", {
    t: "index.patch",
    rev: 2,
    ops: [{
      op: "upsert",
      entry: {
        ...row,
        hierarchy: projectSessionHierarchy([row], [task]).get(row.id),
      },
    }],
  });
  f.receive("local", {
    t: "inbox.patch",
    generation: "fixture",
    from: 0,
    revision: 1,
    ops: [{ op: "task.upsert", task }],
  });
  f.resources.syncTabs(p, f.resources.tabSnapshot(p), {
    sidecarId: "local",
    sessionID: "session",
    taskMember: true,
  });
  assertEquals(tabs.state.selected, { kind: "task", id: task.id });
  assertEquals(tabs.state.sessionID, "session");
  const revision = tabs.state.revision;
  f.resources.syncTabs(p, f.resources.tabSnapshot(p), {
    sidecarId: "local",
    sessionID: "session",
    taskMember: true,
  });
  assertEquals(
    tabs.state.revision,
    revision,
    "unchanged inputs and already-selected member publish no invalidation",
  );
  f.resources.stop();
});

Deno.test("shared projected deltas preserve manual sibling notes and fence rejected index gaps", () => {
  const f = fixture(), notes: string[] = [], changes: string[][] = [];
  const trigger = new NotificationTriggers(
    (note) => notes.push(note.kind),
    () => {},
  );
  const stop = f.resources.observeEntries("local", (change) => {
    changes.push(change.changes.map((entry) => entry.id));
    trigger.entriesChanged("local", change);
  });
  const root = {
    ...entry("root"),
    attention: { ...entry().attention, permissions: 0, childPermissions: 0 },
  };
  const auto = {
    ...entry("auto"),
    parentID: "root",
    attention: { ...entry().attention, permissions: 0 },
  };
  const manual = {
    ...entry("manual"),
    parentID: "root",
    attention: { ...entry().attention, permissions: 0 },
  };
  f.receive("local", {
    t: "index.snapshot",
    rev: 0,
    entries: [root, auto, manual],
  });
  f.receive("local", {
    t: "approvals",
    approvals: { enabled: ["auto"], revision: 0 },
  });
  f.receive("local", {
    t: "inbox.snapshot",
    generation: "manual",
    revision: 0,
    inbox: { ...metadata(), entities: {} },
  });
  notes.length = changes.length = 0;
  f.receive("local", {
    t: "index.patch",
    rev: 3,
    ops: [
      {
        op: "upsert",
        entry: {
          ...root,
          attention: { ...root.attention, childPermissions: 2 },
        },
      },
      {
        op: "upsert",
        entry: { ...auto, attention: { ...auto.attention, permissions: 1 } },
      },
      {
        op: "upsert",
        entry: {
          ...manual,
          attention: { ...manual.attention, permissions: 1 },
        },
      },
    ],
  });
  assertEquals(notes, []);
  const manualState = sessionEntity("manual", {
    state: "needsYou",
    terminal: 0,
  });
  manualState.evidence!.permissions = 1;
  manualState.evidence!.requests = {
    permissions: [{ id: "permission/manual" }],
    questions: [],
  };
  f.receive("local", {
    t: "inbox.entities",
    generation: "manual",
    entityRevision: 1,
    live: true,
    entities: { [entityKey("session", "manual")]: manualState },
  });
  assertEquals(notes, ["permission"]);
  const count = changes.length;
  f.receive("local", {
    t: "index.patch",
    rev: 99,
    ops: [{ op: "upsert", entry: { ...root, status: "idle" } }],
  });
  assertEquals(
    changes.length,
    count,
    "a rejected gap cannot reach the projection or notifications",
  );
  assertEquals(
    f.resources.projected("local", "manual")?.attention.permissions,
    1,
  );
  assertEquals(
    f.resources.projected("local", "auto")?.attention.permissions,
    0,
  );
  stop();
  f.resources.stop();
});

Deno.test("server resource capability policies and RPC ports stay live and server scoped", async () => {
  const f = fixture(), p = { sidecarId: "remote", directory: "/p" };
  assert(f.resources.connected("local") && f.resources.linked("local"));
  assertEquals(f.resources.historySources(), []);
  f.resources.scope(p);
  assertEquals(f.resources.historySources().map((s) => s.id), ["remote"]);
  f.store.update((s) => {
    for (const server of s.list) server.status = "connecting";
    s.list[0].connectionVersion = 2;
  });
  assert(!f.resources.advertised("local", "models"));
  assert(f.resources.declares("local", "models"));
  assert(!f.resources.anyAdvertised("history"));
  assertEquals(f.resources.connectionKey("local"), 2);
  assertEquals(f.resources.server("absent"), undefined);
  await f.resources.layout({ leftWidth: 300 });
  await f.resources.inactive(p, true);
  await f.resources.setPreference("theme", "system");
  await f.resources.taskActions(p).add({ id: "task" }, "member");
  assertEquals(await f.resources.add("https://server", "Name"), "added");
  assertEquals(f.calls, [
    ["local", "layout.patch", { leftWidth: 300 }],
    ["remote", "projects.inactive", { directory: "/p", inactive: true }],
    ["local", "prefs.set", { key: "theme", value: "system" }],
    ["remote", "tasks.addSession", { id: "task", sessionID: "member" }],
    ["add", "https://server", "Name"],
  ]);
  const approval = f.resources.approvals("local");
  f.resources.stop();
  f.receive("local", {
    t: "approvals",
    approvals: { enabled: ["session"], revision: 1 },
  });
  assertEquals(
    approval.state.ready,
    false,
    "approvals stop before sidecars",
  );
  assertEquals(f.order, ["sidecars.stop"]);
});

Deno.test("inboxPatchChangesRoster identifies roster-mutating inbox.patch frames only", () => {
  assertEquals(
    inboxPatchChangesRoster({
      t: "inbox.patch",
      generation: "g1",
      from: 0,
      revision: 1,
      ops: [{
        op: "project.upsert",
        project: {
          directory: "/home/user/Projects/_distribution",
          added: true,
          inactive: false,
          lastVisit: 100,
        },
      }],
    }),
    true,
  );
  assertEquals(
    inboxPatchChangesRoster({
      t: "inbox.patch",
      generation: "g1",
      from: 1,
      revision: 2,
      ops: [{
        op: "project.remove",
        directory: "/home/user/Projects/_distribution",
      }],
    }),
    true,
  );
  assertEquals(
    inboxPatchChangesRoster({
      t: "inbox.patch",
      generation: "g1",
      from: 2,
      revision: 3,
      ops: [{
        op: "discovery",
        directories: ["/home/user/Projects/_distribution"],
      }],
    }),
    true,
  );
  assertEquals(
    inboxPatchChangesRoster({
      t: "inbox.patch",
      generation: "g1",
      from: 3,
      revision: 5,
      ops: [
        { op: "seen", sessionID: "s1", time: 10 },
        { op: "finish", sessionID: "s1", time: 20 },
      ],
    }),
    false,
  );
  assertEquals(
    inboxPatchChangesRoster({
      t: "inbox.entities",
      generation: "g1",
      entityRevision: 1,
      entities: Object.fromEntries([
        projectEntityEntry("/home/user/Projects/_distribution", "none"),
      ]),
    }),
    false,
  );
  assertEquals(
    inboxPatchChangesRoster({
      t: "inbox.summaries",
      generation: "g1",
      from: 0,
      revision: 1,
      summaries: [],
    }),
    false,
  );
});

Deno.test("admitted 0-session project appears immediately in its program, persists to LocalCache on admit and inbox.patch, and survives reconnect welcome + inbox.entities", async () => {
  const dir = "/home/user/Projects/_distribution";
  const patchedDir = "/home/user/Projects/_patched";
  const storage = createMemoryCacheStorage();
  const principalMap = new Map<string, string>();
  const principalStore = {
    getItem: (key: string) => principalMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      principalMap.set(key, value);
    },
  };
  const store = createState<{ list: SidecarState[] }>({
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
  connection.rpc.call = (() => Promise.resolve(undefined)) as never;
  connection.send = () => {};
  const index = createIndex();
  let receive!: (id: string, frame: ServerFrame) => void;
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
    localCacheOptions: () => ({ storage, principalStore, now: () => 500 }),
    sidecars: (listener) => {
      receive = listener;
      return sidecars;
    },
  });
  const welcome = (): ServerFrame => ({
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
  });
  const flush = async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  try {
    receive("local", welcome());
    receive("local", {
      t: "projects.order",
      revision: 1,
      projects: [],
    });
    receive("local", {
      t: "programs",
      revision: 1,
      auto: false,
      programs: [{
        id: "prog-thrudhame",
        name: "thrudhame",
        named: true,
        origin: "user",
      }],
      members: {},
    });
    receive("local", {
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
    await flush();

    // Simulate projects.add + programs.assign updating order/programs + admitProject before any inbox.patch arrives.
    receive("local", {
      t: "projects.order",
      revision: 2,
      projects: [{ id: "otk-dist", directories: [dir] }],
    });
    receive("local", {
      t: "programs",
      revision: 2,
      auto: false,
      programs: [{
        id: "prog-thrudhame",
        name: "thrudhame",
        named: true,
        origin: "user",
      }],
      members: { "otk-dist": { program: "prog-thrudhame", by: "user" } },
    });
    resources.inbox("local").admitProject?.({
      directory: dir,
      added: true,
      inactive: false,
      lastVisit: 900,
    });
    const immediate = resources.projects(1000).find((row) =>
      row.directory === dir
    );
    assert(
      immediate,
      "_distribution must appear immediately after admitProject",
    );
    assertEquals(immediate.program?.id, "prog-thrudhame");
    assertEquals(immediate.section, "live");

    await flush();
    const reader = new LocalCache("http://127.0.0.1:1502", {
      storage,
      principalStore,
      now: () => 500,
    });
    reader.setPrincipal("alice");
    const rosterAfterAdmit = await reader.loadRoster();
    assert(
      rosterAfterAdmit?.projects.some((p) => p.directory === dir && p.added),
      "admitProject must persist added project to LocalCache roster",
    );

    // An inbox.patch with project.upsert must also persist roster.projects to LocalCache.
    receive("local", {
      t: "inbox.patch",
      generation: "g1",
      from: 0,
      revision: 1,
      ops: [{
        op: "project.upsert",
        project: {
          directory: patchedDir,
          added: true,
          inactive: false,
          lastVisit: 950,
        },
      }],
    });
    await flush();
    const readerAfterPatch = new LocalCache("http://127.0.0.1:1502", {
      storage,
      principalStore,
      now: () => 500,
    });
    readerAfterPatch.setPrincipal("alice");
    const rosterAfterPatch = await readerAfterPatch.loadRoster();
    assert(
      rosterAfterPatch?.projects.some((p) =>
        p.directory === patchedDir && p.added
      ),
      "inbox.patch project.upsert must persist to LocalCache roster",
    );

    // Reconnect: welcome resets ready=false and inbox.entities arrives before inbox.snapshot.
    receive("local", welcome());
    receive("local", {
      t: "inbox.entities",
      generation: "g2",
      entityRevision: 1,
      baseline: true,
      entities: {
        [entityKey("project", dir)]: presentedEntity(
          "project",
          dir,
          "none",
          false,
        ),
      },
    });
    const afterReconnect = resources.projects(1000).find((row) =>
      row.directory === dir
    );
    assert(
      afterReconnect,
      "_distribution must stay visible across welcome + inbox.entities before inbox.snapshot",
    );
    assertEquals(afterReconnect.program?.id, "prog-thrudhame");
    assertEquals(afterReconnect.section, "live");
  } finally {
    resources.stop();
  }
});

Deno.test("2.468a: server resources apply server entity state and draft attention overlay in one atomic transaction without clearing isStale on client-only overlay updates", () => {
  const f = fixture(undefined, undefined, {
    unsentKeys: (
      id,
    ) => (id === "local" ? [sessionKey("local", "session")] : []),
    location: () => ({ directory: "/p" }),
    rememberLocation() {},
  });
  const sKey = entityKey("session", "session");
  const pKey = entityKey("project", "/p");
  try {
    f.receive("local", {
      t: "index.snapshot",
      rev: 0,
      entries: [entry("session", "/p")],
    });
    f.receive("local", {
      t: "inbox.snapshot",
      generation: "g-draft",
      revision: 0,
      summaryRevision: 0,
      inbox: {
        ...metadata(),
        tasks: [],
        entities: {
          [sKey]: sessionEntity("session", { state: "working", terminal: 0 }),
          [pKey]: presentedEntity("project", "/p", "working", false),
        },
      },
    });
    const entities = f.resources.entities("local");
    assertEquals(entities.isStale, false);

    // 1. Server transitions session/project working -> none while an unsent
    // draft exists on local:session: MUST fire ONE observeChanges notification
    // and transition directly working -> dependencies (zero working -> none flash).
    const observeCalls: (readonly string[] | "all")[] = [];
    const transitions: Array<[string, string, string]> = [];
    entities.observeChanges((keys) => observeCalls.push(keys));
    entities.subscribe((t) => transitions.push([t.key, t.from, t.to]));
    f.receive("local", {
      t: "inbox.entities",
      generation: "g-draft",
      entityRevision: 1,
      live: true,
      entities: {
        [sKey]: sessionEntity("session", { state: "none", terminal: 0 }),
        ...Object.fromEntries([projectEntityEntry("/p", "none")]),
      },
    });
    assertEquals(observeCalls.length, 1);
    assertEquals(
      transitions.filter(([key]) => key === sKey || key === pKey),
      [
        [sKey, "working", "dependencies"],
        [pKey, "working", "dependencies"],
      ],
    );
    assertEquals(entities.get(sKey)?.state, "dependencies");
    assertEquals(entities.get(pKey)?.state, "dependencies");

    // 2. While entities are stale, client-only draft overlay changes from
    // inbox.summaries or task-only inbox.patch must NEVER clear isStale.
    entities.stale(true);
    assertEquals(entities.isStale, true);
    f.receive("local", {
      t: "inbox.summaries",
      generation: "g-draft",
      from: 0,
      revision: 1,
      summaries: [{
        directory: "/p",
        status: "none",
        sessionCount: 1,
        unseenCount: 0,
        lastActivity: 10,
        authority: "current",
      }],
    });
    assertEquals(entities.isStale, true);
    f.receive("local", {
      t: "inbox.patch",
      generation: "g-draft",
      from: 0,
      revision: 1,
      ops: [{
        op: "task.upsert",
        task: {
          id: "t-draft",
          directory: "/p",
          name: "Draft task",
          order: 0,
          sessions: ["session"],
        },
      }],
    });
    assertEquals(entities.isStale, true);
    assertEquals(
      entities.get(entityKey("task", taskEntityID("task", "t-draft")))?.state,
      "dependencies",
    );
  } finally {
    f.resources.stop();
  }
});
