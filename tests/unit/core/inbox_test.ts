// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../../support/resources.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  Checkouts,
  checkoutsMigrations,
  Finishes,
  finishesMigrations,
  OtkDb,
  programsMigrations,
  ProgramStore,
  ProjectOrderStore,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import type { Harness } from "@otk/harness";
import {
  entityKey,
  type IndexEntry,
  type ServerFrame,
  taskEntityID,
} from "@otk/protocol";
import { absentAfterHydration } from "../../../core/digest/runtime.ts";
import {
  finishReactivatesInactiveProject,
  InboxFeature,
  projectDeactivationAcknowledgements,
  visibleOpenedAt,
} from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { fixture } from "../../support/config.ts";
import { ManualClock } from "../../support/manual-clock.ts";

test("An Inbox view publishes summary suffixes only after its baseline", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const feature = new InboxFeature(
    {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
    },
    new IndexStore(),
    "alice",
    () => Promise.resolve([]),
  );
  const view = feature.open(
    () => ({ epoch: 1, crumbs: [], rows: [] }),
    "peer",
    () => new Set(),
  );
  const summaries: Extract<ServerFrame, { t: "inbox.summaries" }>[] = [];
  view.listen((frame) => {
    if (frame.t === "inbox.summaries") summaries.push(frame);
  });
  const publish = async (count: number) => {
    const published = Promise.withResolvers<void>();
    const stop = feature.listen((frame) => {
      if (frame.t === "inbox.summaries") published.resolve();
    });
    feature.summaries.locationForms({ "/p": count });
    try {
      await published.promise;
    } finally {
      stop();
    }
  };
  try {
    await publish(1);
    assertEquals(summaries, []);
    const baseline = await view.snapshot?.();
    assert(baseline?.t === "inbox.snapshot");
    assertEquals(baseline.inbox.summaries?.["/p"]?.locationForms, 1);
    await publish(2);
    assertEquals(summaries.length, 1);
    assertEquals(summaries[0].from, baseline.summaryRevision);
  } finally {
    view.close?.();
    feature.close();
    await db.close();
  }
});

test("Programs counts explicit Host roots by canonical project across inventory changes", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    programsMigrations,
  ], { busyms: 5000 });
  const programs = new ProgramStore(db);
  const index = new IndexStore();
  const feature = new InboxFeature(
    {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
      programs,
    },
    index,
    "alice",
    () => Promise.resolve([]),
  );
  try {
    const order = feature.projectOrder.store;
    const id = order.create("alice", "/p");
    order.attach("alice", "/p-tree", id);
    const other = order.create("alice", "/other");
    const state = (projectID = id) =>
      feature.programs!.frame("alice").execution!.find(({ scope }) =>
        scope.kind === "project" && scope.id === projectID
      )!;
    const root: IndexEntry = {
      id: "root",
      ownerKind: "host-custom",
      directory: "/p",
      projectID: "native-project",
      title: "Session",
      archived: false,
      status: "idle",
      timeCreated: 1,
      timeUpdated: 1,
      digest: { state: "digesting", revision: 0, turns: {} },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    };
    const checkout = { ...root, id: "checkout", directory: "/p-tree" };
    const scope = { kind: "project", id } as const;
    programs.policies.setExecution(scope, { mode: "host" });
    assertEquals(state().explicitHostSessions, 0);
    index.reset([
      root,
      checkout,
      { ...root, id: "helper", parentID: root.id },
      { ...root, id: "inherited", ownerKind: "host-default" },
      { ...root, id: "container", ownerKind: "container-custom" },
      { ...root, id: "other", directory: "/other" },
      { ...root, id: "deleted" },
    ]);
    assertEquals(state().explicitHostSessions, 3);
    index.applyDigest({
      id: "deleted",
      revision: 1,
      summary: { state: "ready", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: { at: 2, how: "provider" },
    });
    index.snapshot();
    assertEquals(state().explicitHostSessions, 2);
    assertEquals(state(other).explicitHostSessions, 1);
    programs.policies.setExecution(scope, { mode: "inherit" });
    assertEquals(state().targetKind, "host-default");
    assertEquals(state().explicitHostSessions, 2);
    index.upsert({ ...checkout, parentID: root.id });
    index.snapshot();
    assertEquals(state().explicitHostSessions, 1);
    index.upsert({ ...root, ownerKind: "host-default" });
    index.snapshot();
    assertEquals(state().explicitHostSessions, 0);
  } finally {
    feature.close();
    await db.close();
  }
});

test("core records real status edges at the single index owner and clears persisted inactive marks for working, blocked and unread activity", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  let now = 100;
  const stores = {
    projects: new Projects(db, () => now),
    tasks: new Tasks(db),
    seen: new Seen(db, () => now),
    finishes: new Finishes(db, () => now),
    templates: new ProjectTemplates(db),
  };
  const discovery = new Map<string, boolean>();
  const clock = new ManualClock();
  let elapsedDuringTask = 0;
  const index = new IndexStore(),
    feature = new InboxFeature(
      stores,
      index,
      "alice",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (directory, active) => discovery.set(directory, active),
      { ...clock, now: () => clock.now() + elapsedDuringTask },
    );
  const idle: IndexEntry = {
    digest: { state: "digesting", revision: 0, turns: {} },
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "session",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 1,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  try {
    index.reset([idle]);
    assertEquals(stores.finishes.list(), {});
    assertEquals(stores.projects.list("alice"), []);
    stores.projects.add("alice", "/p");
    stores.projects.add("bob", "/p");
    stores.projects.inactive("alice", "/p", true);
    stores.projects.inactive("bob", "/p", true);
    assertEquals(discovery.get("/p"), false);
    now = 200;
    index.upsert({
      ...idle,
      status: "busy",
      activity: { work: { keys: ["run-1"], fresh: true } },
    });
    assertEquals(discovery.get("/p"), true);
    assertEquals(stores.projects.get("alice", "/p").inactive, false);
    assertEquals(stores.projects.get("bob", "/p").inactive, false);
    now = 300;
    index.upsert({ ...idle, activity: { terminal: 300 } });
    assertEquals(stores.finishes.tokens().s, 300);
    now = 400;
    index.upsert(idle);
    assertEquals(stores.finishes.tokens().s, 300);
    stores.seen.acknowledge("alice", "s", 300);
    stores.seen.acknowledge("bob", "s", 300);
    stores.projects.inactive("alice", "/p", true);
    now = 500;
    index.upsert({
      ...idle,
      attention: { ...idle.attention, permissions: 1 },
      activity: { permissions: { keys: ["permission"], fresh: true } },
    });
    assertEquals(stores.projects.get("alice", "/p").inactive, true);
    // Time can pass inside a task before the ready timer gets its turn. The
    // summary must not publish an input edge ahead of the wakeup that makes
    // Inbox reconcile the persisted project policy.
    elapsedDuringTask = 1000;
    feature.summaries.mark("s");
    assertEquals(feature.navigationStatus("s"), "none");
    assertEquals(stores.projects.get("alice", "/p").inactive, true);
    elapsedDuringTask = 0;
    clock.runNext();
    assertEquals(feature.navigationStatus("s"), "blocked");
    assertEquals(stores.projects.get("alice", "/p").inactive, false);
    index.upsert(idle);
    stores.projects.inactive("alice", "/p", true);
    stores.projects.inactive("bob", "/p", true);
    now = 600;
    stores.finishes.observe("s", 600);
    stores.seen.acknowledge("bob", "s", 600);
    index.reset([idle]);
    assertEquals(stores.projects.get("alice", "/p").inactive, false);
    assertEquals(stores.projects.get("bob", "/p").inactive, true);
    assertEquals(stores.finishes.tokens().s, 600);
    feature.close();
    index.upsert({ ...idle, status: "busy" });
    index.upsert(idle);
    assertEquals(stores.finishes.tokens().s, 600);
  } finally {
    feature.close();
    await db.close();
  }
});

test("synchronous index observers see committed immutable metadata on reset and every same-batch transition", () => {
  const index = new IndexStore(), transitions: string[] = [];
  const entry: IndexEntry = {
    digest: { state: "digesting", revision: 0, turns: {} },
    id: "s",
    directory: "/p",
    projectID: "p",
    title: "session",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 1,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const stop = index.observe((next, previous) => {
    assertEquals(index.get(next.id)!.status, next.status);
    transitions.push(`${previous?.status ?? "none"}>${next.status}`);
    assertThrows(() => {
      next.title = "must not leak";
    }, TypeError);
  });
  index.reset([entry]);
  index.upsert({ ...entry, status: "busy" });
  index.upsert(entry);
  assertEquals(transitions, ["none>idle", "idle>busy", "busy>idle"]);
  assertEquals(index.get("s")!.title, "session");
  stop();
  index.upsert(entry);
  assertEquals(transitions.length, 3);
});

test("metadata eviction preserves membership in every task, including out-of-window sessions", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore(),
    feature = new InboxFeature(
      stores,
      index,
      "local",
      () => Promise.resolve([]),
    );
  try {
    const a = stores.tasks.create("/p", "A", ["deleted", "retained"]);
    const b = stores.tasks.create("/p", "B", ["also-deleted"]);
    index.reset([]);
    await Promise.resolve();
    assertEquals(stores.tasks.get(a.id).sessions, ["deleted", "retained"]);
    const frames: unknown[] = [];
    const stop = feature.listen((frame) => frames.push(frame));
    index.remove("deleted");
    index.remove("also-deleted");
    await Promise.resolve();
    await Promise.resolve();
    assertEquals(stores.tasks.get(a.id).sessions, ["deleted", "retained"]);
    assertEquals(stores.tasks.get(b.id).sessions, ["also-deleted"]);
    assertEquals(feature.get().tasks.flatMap((task) => task.sessions), [
      "deleted",
      "retained",
      "also-deleted",
    ]);
    assertEquals(frames.length, 0);
    stop();
  } finally {
    feature.close();
    await db.close();
  }
});

test("project rank commits before a reset row enters the aggregate index", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const order = new ProjectOrderStore(db);
  const stores = {
    projects: new Projects(db),
    order,
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const row = {
    id: "tstv1-rank-fence",
    directory: "/rank-before-index",
    projectID: "project",
    title: "row",
    archived: false,
    status: "idle" as const,
    timeCreated: 1,
    timeUpdated: 2,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const next = {
    ...row,
    id: "tstv1-rank-fence-next",
    directory: "/a-rank-before-index",
  };
  const feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  let sawRankAtPublication: boolean | undefined;
  const stop = index.listen((frame) => {
    const containsRow = frame.t === "index.snapshot"
      ? frame.entries.some(({ id }) => id === row.id)
      : frame.t === "index.patch" &&
        frame.ops.some((op) => op.op === "upsert" && op.entry.id === row.id);
    if (containsRow) {
      sawRankAtPublication = order.list("local").some(({ directories }) =>
        directories.includes(row.directory)
      );
    }
  });
  try {
    index.reset([row, next]);
    assertEquals(
      sawRankAtPublication,
      true,
      "the first index event carrying the row must see its rank committed",
    );
    assertEquals(
      order.list("local").map(({ root }) => root).sort(),
      [next.directory, row.directory],
    );
    assertEquals(index.snapshotEntry(row.id)?.directory, row.directory);
  } finally {
    stop();
    feature.close();
    await db.close();
  }
});

test("first saved project has committed rank before Inbox patch and baseline publication", async () => {
  const path = "/first-saved-project";
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const order = new ProjectOrderStore(db);
  const stores = {
    projects: new Projects(db),
    order,
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const feature = new InboxFeature(
    stores,
    new IndexStore(),
    "local",
    () => Promise.resolve([]),
  );
  const patchRanks: (string | undefined)[] = [];
  const stop = feature.listen((frame) => {
    if (
      frame.t === "inbox.patch" &&
      frame.ops.some((op) =>
        op.op === "project.upsert" && op.project.directory === path
      )
    ) patchRanks.push(order.alias("local", path));
  });
  try {
    const rpc = new RpcRegistry({} as Harness, db);
    feature.register(rpc);
    await rpc.dispatch("projects.inactive", {
      directory: path,
      inactive: true,
    });
    const saved = stores.projects.find("local", path);
    const rank = order.alias("local", path);
    assert(saved?.inactive);
    assert(rank);
    const { inbox } = await feature.baseline();
    assertEquals(
      inbox.projects.find((project) => project.directory === path),
      saved,
    );
    assertEquals(
      feature.get().projects.find((project) => project.directory === path),
      saved,
    );
    assertEquals(patchRanks, [rank]);
  } finally {
    stop();
    feature.close();
    await db.close();
  }
});

test("restored finishes respect per-run seen marks and retire when native hydration proves absence", async () => {
  assertEquals(
    absentAfterHydration(["present", "gone"], (id) => id === "present"),
    ["gone"],
  );
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const task = stores.tasks.create("/repo", "Main", ["s-run-seen", "s-gone"]);
  stores.finishes.observe("s-run-seen", 500);
  stores.seen.acknowledge("local", "s-run-seen", 500, undefined, "run-1");
  stores.finishes.observe("s-gone", 600);

  const index = new IndexStore();
  const feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  try {
    index.hierarchy.entry({ id: "s-run-seen", directory: "/repo" });
    index.hierarchy.entry({ id: "s-gone", directory: "/repo" });
    await feature.restoreUnseenProjects(
      "host",
      [
        { id: "s-run-seen", directory: "/repo", projectID: "p" },
        { id: "s-gone", directory: "/repo", projectID: "p" },
      ],
      () => true,
    );
    const taskKey = entityKey("task", taskEntityID("task", task.id));
    // s-run-seen was already acknowledged via session_run_seen; only s-gone restores.
    assertEquals(feature.states.get(taskKey)?.state, "finished");
    assertEquals(feature.states.get(taskKey)?.counts.unseen, 1);

    // Once native hydration confirms s-gone no longer exists, the ghost yellow retires.
    feature.retireAbsentRestoredFinishes(["s-gone"]);
    assertEquals(feature.states.get(taskKey), undefined);
    assertEquals(
      feature.states.get(entityKey("project", "/repo"))?.state,
      "none",
    );

    // Post-hydration, a session without a runID still honors its session_run_seen mark.
    index.upsert({
      id: "s-run-seen",
      directory: "/repo",
      projectID: "p",
      title: "Run seen",
      timeCreated: 1,
      timeUpdated: 500,
      archived: false,
      status: "idle",
      activity: { terminal: 500, outcome: "succeeded" },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    assertEquals(
      feature.states.get(entityKey("session", "s-run-seen"))?.state,
      "none",
    );
    assertEquals(feature.states.get(taskKey)?.state, "none");
  } finally {
    feature.close();
    await db.close();
  }
});

test("archiving an opened session hides its opened tab mark without mutating persistence", async () => {
  assertEquals(visibleOpenedAt({ archived: false }, 10), 10);
  assertEquals(visibleOpenedAt({ archived: true }, 10), undefined);
  assertEquals(
    visibleOpenedAt({ archived: false, deleted: { at: 1, how: "otk" } }, 10),
    undefined,
  );
  assertEquals(visibleOpenedAt(undefined, null), null);
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const base: IndexEntry = {
    digest: { state: "digesting", revision: 0, turns: {} },
    id: "s-open",
    directory: "/repo",
    projectID: "p",
    title: "Open",
    timeCreated: 1,
    timeUpdated: 2,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  stores.seen.setOpened("local", "s-open", true);
  index.reset([base]);
  const feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  try {
    assertEquals(feature.sessionIsOpen("s-open"), true);
    assertEquals(
      feature.states.get(entityKey("session", "s-open"))?.opened,
      true,
    );
    index.upsert({ ...base, archived: true, timeUpdated: 3 });
    assertEquals(feature.sessionIsOpen("s-open"), false);
    assertEquals(
      feature.states.get(entityKey("session", "s-open"))?.opened,
      undefined,
    );
    index.upsert({ ...base, archived: false, timeUpdated: 4 });
    assertEquals(feature.sessionIsOpen("s-open"), true);
    assertEquals(
      feature.states.get(entityKey("session", "s-open"))?.opened,
      true,
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("marking a project inactive acknowledges old unseen finishes so it stays inactive until new activity arrives", async () => {
  assertEquals(
    projectDeactivationAcknowledgements([
      { session: "active", active: true, unseen: true, terminal: 100 },
      { session: "seen", active: false, unseen: false, terminal: 200 },
      {
        session: "root",
        active: false,
        unseen: true,
        terminal: 300,
      },
      {
        session: "helper",
        active: false,
        unseen: true,
        terminal: 400,
        runID: "run-h",
      },
    ]),
    [
      { session: "root", terminal: 300 },
      { session: "helper", terminal: 400, runID: "run-h" },
    ],
  );
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const root: IndexEntry = {
    digest: { state: "digesting", revision: 0, turns: {} },
    id: "root",
    directory: "/iput",
    projectID: "p",
    title: "Root",
    timeCreated: 1,
    timeUpdated: 300,
    archived: false,
    status: "idle",
    activity: { terminal: 300, outcome: "succeeded" },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const helper: IndexEntry = {
    ...root,
    id: "helper",
    parentID: "root",
    title: "Failed helper",
    timeUpdated: 400,
    activity: { terminal: 400, outcome: "failed", runID: "run-h" },
  };
  stores.finishes.observe("restored-old", 250);
  index.reset([root, helper]);
  const feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  try {
    await feature.restoreUnseenProjects(
      "host",
      [{ id: "restored-old", directory: "/iput", projectID: "p" }],
      () => true,
    );
    const rpc = new RpcRegistry({} as Harness, db);
    feature.register(rpc);
    await rpc.dispatch("projects.inactive", {
      directory: "/iput",
      inactive: true,
    });
    assertEquals(stores.projects.get("local", "/iput").inactive, true);
    assertEquals(
      feature.states.get(entityKey("project", "/iput"))?.state,
      "none",
    );
    // A newer finish after deactivation still reactivates the project.
    const future = (stores.projects.get("local", "/iput").inactiveAt ?? 0) +
      1000;
    index.upsert({
      ...root,
      timeUpdated: future,
      activity: { terminal: future, outcome: "succeeded" },
    });
    assertEquals(stores.projects.get("local", "/iput").inactive, false);
    assertEquals(
      feature.states.get(entityKey("project", "/iput"))?.state,
      "finished",
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("an inactive project stays inactive when an older unhydrated finish loads after restart", async () => {
  assertEquals(finishReactivatesInactiveProject(100, undefined), true);
  assertEquals(finishReactivatesInactiveProject(100, 100), false);
  assertEquals(finishReactivatesInactiveProject(99, 100), false);
  assertEquals(finishReactivatesInactiveProject(101, 100), true);

  const now = 1000;
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db, () => now),
    tasks: new Tasks(db),
    seen: new Seen(db, () => now),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  let feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  try {
    const rpc = new RpcRegistry({} as Harness, db);
    feature.register(rpc);
    await rpc.dispatch("projects.inactive", {
      directory: "/alfiya",
      inactive: true,
    });
    assertEquals(stores.projects.get("local", "/alfiya").inactive, true);

    // Simulate restart where an older unhydrated session (finished before inactiveAt=1000) loads.
    feature.close();
    const restartedIndex = new IndexStore();
    feature = new InboxFeature(
      stores,
      restartedIndex,
      "local",
      () => Promise.resolve([]),
    );
    restartedIndex.upsert({
      id: "old-alfiya-session",
      directory: "/alfiya",
      projectID: "p",
      title: "Old",
      timeCreated: 500,
      timeUpdated: 800,
      archived: false,
      status: "idle",
      activity: { terminal: 800, outcome: "succeeded" },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    assertEquals(stores.projects.get("local", "/alfiya").inactive, true);
  } finally {
    feature.close();
    await db.close();
  }
});

test("projects.inactive keeps active task sessions unacknowledged and preserves runID on hydrated task sessions", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db, () => 1000),
    tasks: new Tasks(db),
    seen: new Seen(db, () => 1000),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  stores.finishes.observe("s-active", 100);
  stores.finishes.observe("s-idle-run", 200);
  stores.finishes.observe("s-unhydrated", 300);
  stores.tasks.create("/repo", "Task", [
    "s-active",
    "s-idle-run",
    "s-unhydrated",
  ]);
  const feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
  );
  try {
    index.upsert({
      id: "s-active",
      directory: "/repo",
      projectID: "p",
      title: "Active",
      timeCreated: 1,
      timeUpdated: 100,
      archived: false,
      status: "busy",
      activity: { work: { keys: ["run-1"], fresh: true } },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    index.upsert({
      id: "s-idle-run",
      directory: "/other-dir",
      projectID: "p",
      title: "Idle run",
      timeCreated: 1,
      timeUpdated: 200,
      archived: false,
      status: "idle",
      activity: { terminal: 200, outcome: "succeeded", runID: "run-200" },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    const rpc = new RpcRegistry({} as Harness, db);
    feature.register(rpc);
    await rpc.dispatch("projects.inactive", {
      directory: "/repo",
      inactive: true,
    });
    const seenMap = new Map(
      stores.seen.tokens().filter((r) => r.user === "local").map((
        r,
      ) => [r.session, r.time]),
    );
    assertEquals(seenMap.get("s-active") ?? 0, 0);
    assertEquals(
      stores.seen.runTerminal("local", "s-idle-run", "run-200"),
      200,
    );
    assertEquals(seenMap.get("s-unhydrated"), 300);
  } finally {
    feature.close();
    await db.close();
  }
});

test("hydrating a restored finish binds the session before retiring it and never dips through none", async () => {
  for (const inTask of [false, true]) {
    const db = new OtkDb(await fixture(), [
      projectsMigrations,
      tasksMigrations,
      seenMigrations,
      finishesMigrations,
      projectTemplatesMigrations,
    ], { busyms: 5000 });
    const stores = {
      projects: new Projects(db, () => 1000),
      tasks: new Tasks(db),
      seen: new Seen(db, () => 1000),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
    };
    const index = new IndexStore();
    stores.projects.add("local", "/repo");
    stores.finishes.observe("s1", 500);
    if (inTask) {
      stores.tasks.create("/repo", "Task", ["s1"]);
      index.hierarchy.entry({ id: "s1", directory: "/repo" });
    }
    const feature = new InboxFeature(
      stores,
      index,
      "local",
      () => Promise.resolve([]),
    );
    try {
      await feature.restoreUnseenProjects(
        index.defaultInstance,
        [{ id: "s1", directory: "/repo", projectID: "p" }],
        () => true,
      );
      const projectKey = entityKey("project", "/repo");
      assertEquals(feature.states.get(projectKey)?.state, "finished");
      const seenStates: string[] = [];
      const origPublish = feature.states.publish;
      const states = feature.states as {
        publish: typeof origPublish;
      };
      states.publish = (upserts, removals) => {
        for (const u of upserts) {
          if (u.kind === "project" && u.id === "/repo") {
            seenStates.push(u.state);
          }
        }
        origPublish(upserts, removals);
      };
      index.upsert({
        id: "s1",
        directory: "/repo",
        projectID: "p",
        title: "Finished session",
        timeCreated: 1,
        timeUpdated: 500,
        archived: false,
        status: "idle",
        activity: { terminal: 500, outcome: "succeeded" },
        attention: {
          permissions: 0,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
      });
      assertEquals(feature.states.get(projectKey)?.state, "finished");
      assertEquals(
        seenStates,
        [],
        `inTask=${inTask} dipped through: ${seenStates.join(" -> ")}`,
      );
    } finally {
      feature.close();
      await db.close();
    }
  }
});

test("projects.inactive uses family policy inheritance without fabricating rows or leaking across users", async () => {
  let now = 500;
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db, () => now),
    tasks: new Tasks(db),
    seen: new Seen(db, () => now),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  // Seed pre-existing child states before parent deactivation.
  stores.projects.add("alice", "/repo");
  stores.projects.add("alice", "/repo.neutral");
  stores.projects.activate("alice", "/repo.override", undefined, {
    explicitActive: true,
  });
  stores.projects.inactive("alice", "/repo.earlier", true);
  now = 1000;

  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  try {
    index.projectSeeds([
      {
        directory: "/repo",
        hasSessions: true,
        sessionCount: 1,
        lastActivity: 1,
        authority: "current",
        topology: {
          repoID: "repo",
          canonicalRoot: "/repo",
          leafDirectory: "/repo",
        },
      },
      ...[
        "/repo.untracked",
        "/repo.neutral",
        "/repo.override",
        "/repo.earlier",
      ].map((directory) => ({
        directory,
        hasSessions: true,
        sessionCount: 1,
        lastActivity: 1,
        authority: "current" as const,
        topology: {
          repoID: "repo",
          canonicalRoot: "/repo",
          leafDirectory: directory,
          parentDirectory: "/repo",
        },
      })),
    ]);

    const rpc = new RpcRegistry({} as Harness, db);
    feature.register(rpc);

    await rpc.dispatch("projects.inactive", {
      directory: "/repo",
      inactive: true,
    });
    assertEquals(stores.projects.get("alice", "/repo").inactive, true);
    assertEquals(stores.projects.get("alice", "/repo").policy, "inactive");
    // Untracked child remains absent (no row fabrication).
    assertEquals(stores.projects.find("alice", "/repo.untracked"), undefined);
    // Neutral tracked child stays neutral (no redundant inactive write).
    assertEquals(stores.projects.get("alice", "/repo.neutral").inactive, false);
    assertEquals(
      stores.projects.get("alice", "/repo.neutral").policy,
      undefined,
    );
    // Explicit active child override is cleared back to inherit.
    assertEquals(
      stores.projects.get("alice", "/repo.override").inactive,
      false,
    );
    assertEquals(
      stores.projects.get("alice", "/repo.override").policy,
      undefined,
    );
    // Earlier individually-inactive child keeps its own inactive=true and inactiveAt=500.
    assertEquals(stores.projects.get("alice", "/repo.earlier").inactive, true);
    assertEquals(
      stores.projects.get("alice", "/repo.earlier").policy,
      "inactive",
    );
    assertEquals(stores.projects.get("alice", "/repo.earlier").inactiveAt, 500);
    // Bob receives zero fabricated rows.
    assertEquals(stores.projects.list("bob"), []);

    // Marking an untracked child active while parent is inactive sets policy="active" ONLY for alice.
    now = 1500;
    await rpc.dispatch("projects.inactive", {
      directory: "/repo.untracked",
      inactive: false,
    });
    assertEquals(
      stores.projects.get("alice", "/repo.untracked").inactive,
      false,
    );
    assertEquals(
      stores.projects.get("alice", "/repo.untracked").policy,
      "active",
    );
    assertEquals(stores.projects.list("bob"), []);

    // Re-deactivating parent clears the untracked child's explicit active override.
    now = 1600;
    await rpc.dispatch("projects.inactive", {
      directory: "/repo",
      inactive: true,
    });
    assertEquals(
      stores.projects.get("alice", "/repo.untracked").policy,
      undefined,
    );

    // Visiting the inactive parent advances inactiveAt, yet reactivating parent restores the inheriting family while preserving /repo.earlier.
    now = 2000;
    await rpc.dispatch("projects.visit", { directory: "/repo" });
    assertEquals(stores.projects.get("alice", "/repo").inactiveAt, 2000);
    now = 2500;
    await rpc.dispatch("projects.inactive", {
      directory: "/repo",
      inactive: false,
    });
    assertEquals(stores.projects.get("alice", "/repo").inactive, false);
    assertEquals(stores.projects.get("alice", "/repo").policy, undefined);
    assertEquals(stores.projects.get("alice", "/repo.neutral").inactive, false);
    assertEquals(
      stores.projects.get("alice", "/repo.override").inactive,
      false,
    );
    assertEquals(stores.projects.get("alice", "/repo.earlier").inactive, true);
    assertEquals(stores.projects.list("bob"), []);
  } finally {
    feature.close();
    await db.close();
  }
});

test("discoveryProject propagates parent policy transitions to child summaries on install and remove", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const projects = new Projects(db, () => 1000);
  const projectListeners = new Set<
    (change: {
      user: string;
      upsert: ReturnType<Projects["list"]>;
      remove: string[];
    }) => void
  >();
  const origListen = projects.listen.bind(projects);
  projects.listen = (listener) => {
    projectListeners.add(listener);
    const stop = origListen(listener);
    return () => {
      projectListeners.delete(listener);
      stop();
    };
  };
  const stores = {
    projects,
    tasks: new Tasks(db),
    seen: new Seen(db, () => 1000),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const discovery = new Map<string, boolean>();
  const feature = new InboxFeature(
    stores,
    index,
    "local",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    undefined,
    (directory, active) => {
      discovery.set(directory, active);
    },
  );
  try {
    index.projectSeeds([
      {
        directory: "/repo",
        hasSessions: true,
        sessionCount: 1,
        lastActivity: 1,
        authority: "current",
        topology: {
          repoID: "repo",
          canonicalRoot: "/repo",
          leafDirectory: "/repo",
        },
      },
      {
        directory: "/repo.untracked",
        hasSessions: true,
        sessionCount: 1,
        lastActivity: 1,
        authority: "current",
        topology: {
          repoID: "repo",
          canonicalRoot: "/repo",
          leafDirectory: "/repo.untracked",
          parentDirectory: "/repo",
        },
      },
    ]);
    const rpc = new RpcRegistry({} as Harness, db);
    feature.register(rpc);

    assertEquals(discovery.get("/repo.untracked"), true);
    await rpc.dispatch("projects.inactive", {
      directory: "/repo",
      inactive: true,
    });
    assertEquals(discovery.get("/repo"), false);
    assertEquals(discovery.get("/repo.untracked"), false);

    // Removing the parent project record notifies child summary back to active.
    for (const listener of projectListeners) {
      listener({ user: "local", upsert: [], remove: ["/repo"] });
    }
    assertEquals(discovery.get("/repo"), true);
    assertEquals(discovery.get("/repo.untracked"), true);
  } finally {
    feature.close();
    await db.close();
  }
});

test("InboxFeature batches availability-only evidence without re-observing unchanged sessions or breaking savedProjectReactivation deferral", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    checkoutsMigrations,
  ], { busyms: 5000 });
  const checkouts = new Checkouts(db);
  // Pre-seed checkout_history so cold start has recorded repository metadata on /repo.wt.
  checkouts.save([
    {
      source: "native",
      repoID: "r1",
      scope: "/repo",
      canonicalRoot: "/repo",
      leafDirectory: "/repo",
      kind: "checkout",
      availability: "present",
      proven: true,
      repository: "/repo",
    },
    {
      source: "native",
      repoID: "r1",
      scope: "/repo.wt",
      canonicalRoot: "/repo",
      leafDirectory: "/repo.wt",
      kind: "worktree",
      availability: "removed",
      proven: true,
      repository: "/repo",
    },
  ]);
  const projects = new Projects(db, () => 1000);
  // Saved inactive standalone project to verify deferral while pending, then reactivation on settle.
  projects.inactive("alice", "/standalone", true);

  const index = new IndexStore();
  const rootEntry: IndexEntry = {
    id: "s-root",
    directory: "/repo",
    projectID: "r1",
    title: "Root",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 10,
    digest: { state: "digesting", revision: 0, turns: {} },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  const wtEntry: IndexEntry = {
    ...rootEntry,
    id: "s-wt",
    directory: "/repo.wt",
    title: "Worktree",
    activity: { terminal: 10, outcome: "succeeded" },
  };
  const standaloneEntry: IndexEntry = {
    ...rootEntry,
    id: "s-standalone",
    directory: "/standalone",
    projectID: "r-standalone",
    title: "Standalone",
    activity: { terminal: 20, outcome: "succeeded" },
  };
  index.upsert(rootEntry);
  index.upsert(wtEntry);
  index.upsert(standaloneEntry);

  const gate = Promise.withResolvers<void>();
  const readStarted = Promise.withResolvers<void>();
  const feature = new InboxFeature(
    {
      projects,
      tasks: new Tasks(db),
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
      checkouts,
    },
    index,
    "alice",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      read: async (input) => {
        readStarted.resolve();
        await gate.promise;
        if (input.directory === "/repo.wt") {
          return {
            directory: "/repo.wt",
            directoryPresent: false,
            repository: {
              checkout: "/repo.wt",
              root: "/repo",
              present: false,
              evidence: "worktree-metadata",
            },
          };
        }
        if (input.directory === "/repo") {
          return {
            directory: "/repo",
            directoryPresent: false,
            repository: {
              checkout: "/repo",
              root: "/repo",
              present: true,
              evidence: "git",
              remote: null,
            },
          };
        }
        return {
          directory: input.directory,
          directoryPresent: false,
          repository: null,
        };
      },
      diagnostic: () => {},
    },
  );
  try {
    await readStarted.promise;
    // While Git evidence is pending, a newer finish on /standalone defers reactivation.
    const nextStandalone: IndexEntry = {
      ...standaloneEntry,
      timeUpdated: 2000,
      activity: { terminal: 2000, outcome: "succeeded" },
    };
    index.upsert(nextStandalone);
    assertEquals(
      projects.list("alice").find((p) => p.directory === "/standalone")
        ?.inactive,
      true,
      "saved inactive project must stay deferred while Git evidence is pending",
    );

    // Track session re-observations on states.session during availability-only evidence commit.
    const observedSessions: string[] = [];
    const origSession = feature.states.session.bind(feature.states);
    feature.states.session = ((...args: Parameters<typeof origSession>) => {
      observedSessions.push(args[0].id);
      return origSession(...args);
    }) as typeof feature.states.session;

    // Wait until /repo.wt becomes archived and /standalone reactivates.
    const settled = Promise.withResolvers<void>();
    const check = () => {
      const wt = feature.summaries.values.get("/repo.wt");
      const standalone = projects.list("alice").find((p) =>
        p.directory === "/standalone"
      );
      if (wt?.archived === true && standalone?.inactive === false) {
        settled.resolve();
      }
    };
    const stop = feature.listen(check);
    const stopProjects = projects.listen(check);
    gate.resolve();
    try {
      check();
      await settled.promise;
    } finally {
      stop();
      stopProjects();
    }

    assertEquals(
      observedSessions.includes("s-root"),
      false,
      "unchanged root session must not be re-observed",
    );
    assertEquals(
      observedSessions.includes("s-wt"),
      false,
      "unchanged worktree session must not be re-observed",
    );
    assertEquals(
      feature.summaries.values.get("/repo.wt")?.availability,
      "removed",
    );
    assertEquals(feature.summaries.values.get("/repo.wt")?.archived, true);
    assertEquals(
      feature.states.get(entityKey("archive", "r1"))?.counts.finished,
      1,
    );
    assertEquals(
      projects.list("alice").find((p) => p.directory === "/standalone")
        ?.inactive,
      false,
    );
  } finally {
    gate.resolve();
    feature.close();
    await db.close();
  }
});

test("InboxFeature suppresses degraded-watch re-queue on re-entrant projectOrder.admit during evidence apply while external additions still re-read", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    checkoutsMigrations,
  ], { busyms: 5000 });
  const root = await Deno.makeTempDir();
  const dirA = `${root}/missing/a`;
  const dirB = `${root}/missing/b`;
  const dirC = `${root}/missing/c`;
  const reads: string[] = [];
  const bSettled = Promise.withResolvers<void>();
  const cSettled = Promise.withResolvers<void>();
  const index = new IndexStore();
  const feature = new InboxFeature(
    {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
      checkouts: new Checkouts(db),
    },
    index,
    "alice",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      read: (input) => {
        reads.push(input.directory);
        if (input.directory === dirB) {
          queueMicrotask(() => bSettled.resolve());
          // Returning a fresh git repo causes applyEvidenceBatch -> summaries.evidence -> projectOrder.admit
          // (re-entrant projectOrder.listen with setChanged when a new root appears).
          return Promise.resolve({
            directory: dirB,
            directoryPresent: false,
            repository: {
              checkout: dirB,
              root: `${root}/missing/new-parent`,
              present: true,
              evidence: "git",
              remote: { key: "github.com/org/reentrant" },
            },
          });
        }
        if (input.directory === dirC) {
          queueMicrotask(() => cSettled.resolve());
        }
        return Promise.resolve({
          directory: input.directory,
          directoryPresent: false,
          repository: null,
        });
      },
      diagnostic: () => {},
    },
  );
  try {
    // Admit dirA first and let its degraded watch settle.
    feature.projectOrder.admit("alice", [dirA]);
    while (!reads.includes(dirA)) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 40));
    const readsOfABeforeB = reads.filter((d) => d === dirA).length;
    assertEquals(readsOfABeforeB, 1);

    // Admit dirB externally (setChanged=true re-reads degraded dirA once + reads dirB).
    // When dirB's evidence commits, summaries.evidence() calls projectOrder.admit for
    // the newly discovered parent root synchronously inside applyingEvidence > 0;
    // that re-entrant listener MUST NOT trigger a third read of degraded dirA.
    feature.projectOrder.admit("alice", [dirB]);
    await bSettled.promise;
    await new Promise((r) => setTimeout(r, 60));
    const readsOfAAfterB = reads.filter((d) => d === dirA).length;
    assertEquals(
      readsOfAAfterB,
      2,
      `re-entrant admit during evidence apply must not re-queue degraded dirA; reads=${
        JSON.stringify(reads)
      }`,
    );

    // Genuine external projectOrder addition (dirC) STILL re-reads degraded dirA.
    feature.projectOrder.admit("alice", [dirC]);
    await cSettled.promise;
    await new Promise((r) => setTimeout(r, 60));
    const readsOfAAfterC = reads.filter((d) => d === dirA).length;
    assertEquals(
      readsOfAAfterC,
      3,
      `external projectOrder addition must still re-read degraded dirA; reads=${
        JSON.stringify(reads)
      }`,
    );
  } finally {
    feature.close();
    await db.close();
    await Deno.remove(root, { recursive: true });
  }
});

test("InboxFeature serializes concurrent 500-directory projectSeeds and ProjectEvidenceReconciler batches with zero livelock retries", async () => {
  const root = await Deno.makeTempDir();
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    checkoutsMigrations,
  ], { busyms: 5000 });
  const worktreeCount = 500;
  const canonical = `${root}/missing/mono`;
  const worktrees = Array.from(
    { length: worktreeCount },
    (_, i) => `${canonical}.w${i}`,
  );
  const checkouts = new Checkouts(db);
  checkouts.save([
    {
      source: "native",
      repoID: "mono",
      scope: canonical,
      canonicalRoot: canonical,
      leafDirectory: canonical,
      kind: "checkout",
      availability: "present",
      proven: true,
      repository: canonical,
    },
    ...worktrees.map((wt) => ({
      source: "native",
      repoID: "mono",
      scope: wt,
      canonicalRoot: canonical,
      leafDirectory: wt,
      kind: "worktree" as const,
      availability: "removed" as const,
      proven: true,
      repository: canonical,
    })),
  ]);

  const releaseEvidence = Promise.withResolvers<void>();
  const allBatchesStarted = Promise.withResolvers<void>();
  const index = new IndexStore();
  const feature = new InboxFeature(
    {
      projects: new Projects(db),
      tasks: new Tasks(db),
      seen: new Seen(db),
      finishes: new Finishes(db),
      templates: new ProjectTemplates(db),
      checkouts,
    },
    index,
    "alice",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {
      read: async (input) => {
        await releaseEvidence.promise;
        if (input.directory === canonical) {
          return {
            directory: input.directory,
            directoryPresent: true,
            repository: {
              checkout: canonical,
              root: canonical,
              present: true,
              evidence: "git" as const,
            },
          };
        }
        return {
          directory: input.directory,
          directoryPresent: false,
          repository: {
            checkout: input.directory,
            root: canonical,
            present: false,
            evidence: "worktree-metadata" as const,
          },
        };
      },
      diagnostic: () => {},
    },
  );

  const inventory = [{ directory: canonical, kind: "checkout" as const }];
  const seeds = [canonical, ...worktrees].map((directory) => ({
    directory,
    sessionCount: 1,
    lastActivity: 100,
    hasSessions: true,
    authority: "current" as const,
    presentation: { id: "mono", name: "Mono", color: "blue" },
    identities: [{
      source: "native",
      repoID: "mono",
      canonicalRoot: canonical,
      recordedRoot: directory,
      inventory,
    }],
  }));

  let prepareLearnCalls = 0;
  let prepareEvidenceBatchCalls = 0;
  let prepareEvidenceBatchAborts = 0;
  const batchedWorktrees = new Set<string>();
  let seedPromise: void | Promise<void> = undefined;

  const identity = feature.summaries.identity;
  const originalPrepareLearn = identity.prepareLearn.bind(identity);
  identity.prepareLearn =
    ((...args: Parameters<typeof originalPrepareLearn>) => {
      prepareLearnCalls++;
      return originalPrepareLearn(...args);
    }) as typeof identity.prepareLearn;

  const originalPrepareEvidenceBatch = identity.prepareEvidenceBatch.bind(
    identity,
  );
  identity.prepareEvidenceBatch = (async (
    ...args: Parameters<typeof originalPrepareEvidenceBatch>
  ) => {
    prepareEvidenceBatchCalls++;
    for (const item of args[0]) {
      if (item.directory !== canonical) batchedWorktrees.add(item.directory);
    }
    if (!seedPromise) {
      seedPromise = index.projectSeeds(
        seeds,
        index.defaultInstance,
        () => true,
      );
    }
    const plan = await originalPrepareEvidenceBatch(...args);
    if (!plan) prepareEvidenceBatchAborts++;
    if (batchedWorktrees.size >= worktrees.length) allBatchesStarted.resolve();
    return plan;
  }) as typeof identity.prepareEvidenceBatch;

  let feature2: InboxFeature | undefined;
  const db2 = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    checkoutsMigrations,
  ], { busyms: 5000 });
  try {
    feature.projectOrder.admit("alice", worktrees);
    releaseEvidence.resolve();
    await allBatchesStarted.promise;
    assert(
      seedPromise,
      "expected projectSeeds to trigger during evidence drain",
    );
    await seedPromise;
    // Drain the background lane so the final flushed evidence batch has committed.
    await identity.serializePreparation("background", () => Promise.resolve());

    assertEquals(
      prepareLearnCalls,
      1,
      `expected projectSeeds prepareLearn to finish on attempt 1, got ${prepareLearnCalls}`,
    );
    assert(
      prepareEvidenceBatchCalls > 2,
      `expected multiple evidence batches (> 2), got ${prepareEvidenceBatchCalls}`,
    );
    assertEquals(
      prepareEvidenceBatchAborts,
      0,
      `expected 0 aborted prepareEvidenceBatch retries, got ${prepareEvidenceBatchAborts}`,
    );
    for (const wt of worktrees) {
      const summary = feature.summaries.values.get(wt);
      assertEquals(summary?.availability, "removed");
      assertEquals(summary?.archived, true);
      assertEquals(summary?.presentation?.name, "Mono");
    }

    // Verify InboxFeature.close() cleanly cancels a queued background evidence
    // batch waiting behind an active foreground preparation.
    const cancelDir = `${root}/missing/cancel-check`;
    const readDone = Promise.withResolvers<void>();
    const index2 = new IndexStore();
    feature2 = new InboxFeature(
      {
        projects: new Projects(db2),
        tasks: new Tasks(db2),
        seen: new Seen(db2),
        finishes: new Finishes(db2),
        templates: new ProjectTemplates(db2),
        checkouts: new Checkouts(db2),
      },
      index2,
      "alice",
      () => Promise.resolve([]),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        read: (input) => {
          readDone.resolve();
          return Promise.resolve({
            directory: input.directory,
            directoryPresent: false,
            repository: null,
          });
        },
        diagnostic: () => {},
      },
    );
    let cancelledBatchPrepareCalls = 0;
    const identity2 = feature2.summaries.identity;
    const origPrepareBatch2 = identity2.prepareEvidenceBatch.bind(identity2);
    identity2.prepareEvidenceBatch = ((
      ...args: Parameters<typeof origPrepareBatch2>
    ) => {
      cancelledBatchPrepareCalls++;
      return origPrepareBatch2(...args);
    }) as typeof identity2.prepareEvidenceBatch;

    const fgStarted = Promise.withResolvers<void>();
    const releaseFg = Promise.withResolvers<void>();
    const fgHold = identity2.serializePreparation("foreground", async () => {
      fgStarted.resolve();
      await releaseFg.promise;
    });
    await fgStarted.promise;

    feature2.projectOrder.admit("alice", [cancelDir]);
    await readDone.promise;
    // Allow ProjectEvidenceReconciler.#drain to flush the read into the queued
    // background preparation slot behind fgHold.
    for (let i = 0; i < 4; i++) await Promise.resolve();

    feature2.close();
    releaseFg.resolve();
    await fgHold;
    await identity2.serializePreparation("background", () => Promise.resolve());
    assertEquals(
      cancelledBatchPrepareCalls,
      0,
      "InboxFeature.close() must cancel queued background evidence batch without running prepareEvidenceBatch",
    );
  } finally {
    releaseEvidence.resolve();
    feature2?.close();
    feature.close();
    await db2.close();
    await db.close();
    await Deno.remove(root, { recursive: true });
  }
});
