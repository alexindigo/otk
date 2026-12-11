// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../../support/resources.ts";
import { assert, assertEquals, assertThrows } from "@std/assert";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  programsMigrations,
  ProgramStore,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import type { HydrationScope, IndexEntry, ServerFrame } from "@otk/protocol";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { RequestAttention } from "../../../core/features/request-attention.ts";
import { IndexStore } from "../../../core/index/store.ts";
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
    db.close();
  }
});

test("Scoped Inbox pages pin all three cuts during a sliced capture", async () => {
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
  const feature = new InboxFeature(
    stores,
    new IndexStore(),
    "alice",
    () => Promise.resolve([]),
    undefined,
    1,
  );
  const turns = new Set<() => void>();
  const step = () => {
    const next = turns.values().next();
    assert(!next.done, "Expected a scheduled hydration turn");
    turns.delete(next.value);
    next.value();
  };
  const drain = () => {
    while (turns.size) step();
  };
  feature.configureHydration({
    inventoryComplete: () => true,
    schedule: (run) => {
      turns.add(run);
      return () => {
        turns.delete(run);
      };
    },
  });
  const frames: ServerFrame[] = [];
  feature.listen((frame) => frames.push(frame));
  let indexRevision = 21;
  const scope = { kind: "projectTasks", project: "/p" } as const;
  const currentIndex = () => indexRevision;
  const check = (validator?: string) =>
    feature.checkHydration(
      { scopes: [{ scope, validator }] },
      undefined,
      currentIndex,
    );
  try {
    stores.projects.add("alice", scope.project);
    const first = stores.tasks.create(scope.project, "First", []);
    const second = stores.tasks.create(scope.project, "Second", []);
    feature.summaries.locationForms({ "/other": 1 });
    const warm = check();
    step();
    assertEquals((await warm).results, [{ scope, kind: "unconfirmed" }]);
    drain();

    const inbox = frames.findLast((frame) => frame.t === "inbox.patch");
    const summary = frames.findLast((frame) => frame.t === "inbox.summaries");
    assert(inbox && summary);
    assert(inbox.revision > 0 && summary.revision > 0);
    const originalCut = {
      inbox: { generation: inbox.generation, revision: inbox.revision },
      indexRevision,
      summary: summary.revision,
    };

    const pending = check();
    step();
    await Promise.resolve();
    assertEquals(turns.size, 1, "The second row is waiting for capture");
    indexRevision++;
    const published = Promise.withResolvers<
      Extract<ServerFrame, { t: "inbox.summaries" }>
    >();
    const stop = feature.listen((frame) => {
      if (frame.t === "inbox.summaries") published.resolve(frame);
    });
    feature.summaries.locationForms({ "/other": 2 });
    const laterSummary = await published.promise;
    stop();
    assertEquals(laterSummary.from, summary.revision);
    assert(laterSummary.revision > originalCut.summary);
    assertEquals(laterSummary.generation, originalCut.inbox.generation);
    drain();
    const result = (await pending).results[0];
    assert(result.kind === "changed");
    assertEquals(result.page.rows.map(({ id }) => id), [first.id, second.id]);
    assertEquals(result.page.asOf, originalCut);

    const recheck = check(result.page.validator);
    step();
    assertEquals((await recheck).results, [{ scope, kind: "unchanged" }]);
    const refreshed = check();
    step();
    await Promise.resolve();
    drain();
    const latest = (await refreshed).results[0];
    assert(latest.kind === "changed");
    assertEquals(latest.page.asOf.summary, laterSummary.revision);
    assertEquals(latest.page.validator, result.page.validator);
    assertEquals(latest.page.rows, result.page.rows);
    assertEquals(feature.headAncestors("not-admitted", currentIndex).asOf, {
      inbox: latest.page.asOf.inbox,
      indexRevision,
    });
  } finally {
    feature.close();
    db.close();
  }
});

test("Scoped Inbox attention joins fresh human asks and committed finish times once", async () => {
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
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  const metadata = (id: string): IndexEntry => ({
    id,
    projectID: "native",
    directory: "/p",
    title: id,
    timeCreated: 1,
    timeUpdated: 1_000,
    archived: false,
    status: "idle",
    attention: {
      permissions: 1,
      questions: 1,
      childPermissions: 0,
      childQuestions: 0,
    },
    digest: { state: "digesting", revision: 0, turns: {} },
  });
  const request = { keys: ["input"], fresh: true };
  const approvalEnabled = (id: string) => id === "auto";
  const attention = new RequestAttention(
    index,
    (id) => approvalEnabled(id) ? [] : false,
    {
      approvalEnabled,
      sessionForms: () => [
        { sessionID: "form", id: "input" },
        { sessionID: "ask", id: "input", presentation: "question" },
      ],
      transcriptFinish: (id, after) => feature.transcriptFinish(id, after),
    },
  );
  try {
    stores.finishes.observe("tie", 20);
    stores.finishes.observe("seen", 25);
    stores.finishes.observe("deleted", 26);
    stores.finishes.observe("updated", 19);
    stores.seen.acknowledge("alice", "seen", 25);
    index.upsert(metadata("deleted"));
    index.applyDigest({
      id: "deleted",
      revision: 1,
      summary: { state: "ready", revision: 1 },
      turns: { upsert: {}, remove: [] },
      deleted: { at: 27, how: "provider" },
    });
    index.upsert({
      ...metadata("ask"),
      activity: { permissions: request, inputs: request },
    });
    index.upsert({ ...metadata("auto"), activity: { permissions: request } });
    index.upsert({ ...metadata("form"), activity: { inputs: request } });
    index.upsert({
      ...metadata("stale"),
      activityAuthority: "stale",
      activity: { inputs: request },
    });
    feature.approvalAttention(
      (id, keys) => id === "auto" ? [] : keys,
      () => () => {},
      () => attention.pendingIDs(),
    );
    feature.configureHydration({
      inventoryComplete: () => false,
      attention,
    });
    stores.finishes.observe("updated", 30);
    stores.finishes.observe("ask", 31);
    const view = (attentionWatermark?: number) => ({
      epoch: 7,
      crumbs: [],
      rows: [],
      attentionWatermark,
    });
    const read = (mark?: number) => feature.openHydration!(() => view(mark));
    const first = read();
    assertEquals(first.initialFrame!(), {
      t: "hydration.attention",
      sessions: [
        { sessionID: "ask", kinds: ["permission", "question"] },
        { sessionID: "form", kinds: ["form"] },
      ],
    });
    assertEquals(first.snapshot, undefined);
    assertEquals(read(20).initialFrame!(), {
      t: "hydration.attention",
      sessions: [
        { sessionID: "ask", kinds: ["permission", "question", "finished"] },
        { sessionID: "form", kinds: ["form"] },
        { sessionID: "updated", kinds: ["finished"] },
      ],
    });
  } finally {
    attention.close();
    feature.close();
    db.close();
  }
});

test("Inbox hydration projects owner metadata and fences incomplete inventory", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    programsMigrations,
  ], { busyms: 5000 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
    programs: new ProgramStore(db),
  };
  const index = new IndexStore();
  const feature = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve(["/discovered"]),
  );
  let complete = false;
  const turns = new Set<() => void>();
  feature.configureHydration({
    inventoryComplete: () => complete,
    schedule: (step) => {
      turns.add(step);
      return () => {
        turns.delete(step);
      };
    },
  });
  const runTurns = () => {
    for (const step of turns) {
      turns.delete(step);
      step();
    }
  };
  const read = (scopes: { scope: HydrationScope; validator?: string }[]) => {
    const result = feature.checkHydration({ scopes }, undefined, () => 42);
    runTurns();
    return result;
  };
  try {
    await Promise.resolve();
    stores.projects.add("alice", "/p");
    const projectID = feature.projectOrder.store.alias("alice", "/p")!;
    const program = feature.programs!.create("alice", {
      name: "Workspace",
      projects: [projectID],
    });
    const task = stores.tasks.create("/p", "Task", ["root"]);
    const metadata = {
      id: "root",
      projectID: "native",
      directory: "/p",
      title: "Root",
      timeCreated: 1,
      timeUpdated: 2,
      archived: false,
      status: "idle" as const,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    };
    index.upsertMetadata(metadata);
    index.upsertMetadata({
      ...metadata,
      id: "child",
      parentID: "root",
      directory: "/discovered",
      timeUpdated: 3,
    });
    const scopes: HydrationScope[] = [
      { kind: "programsAndProjects" },
      { kind: "projectTasks", project: "/p" },
      { kind: "tasksPage", project: "/p", size: 1 },
      { kind: "taskSessions", task: task.id },
      { kind: "recentSessions", project: "/discovered", n: 1 },
    ];
    const missing = {
      scope: { kind: "projectTasks", project: "/missing" },
    } as const;
    assertEquals((await read([missing])).results[0].kind, "unconfirmed");
    complete = true;
    const requests = scopes.map((scope) => ({ scope }));
    assertEquals(
      (await read(requests)).results.map(({ kind }) => kind),
      scopes.map(() => "unconfirmed"),
    );
    const results = (await read(requests)).results;
    const pages = results.flatMap((result) =>
      result.kind === "changed" ? [result.page] : []
    );
    assertEquals(pages.map((page) => page.rows.map(({ id }) => id)), [
      [program, "/discovered", "/p"],
      [task.id],
      [task.id],
      ["child", "root"],
      ["child", task.id],
    ]);
    const project = pages[0].rows.find((row) => row.id === "/p");
    if (project?.kind !== "project") throw new Error("Expected project");
    assertEquals(project.value.membership?.program, program);
    assertEquals(pages[4].asOf.indexRevision, 42);
    const session = pages[4].rows[0];
    if (session.kind !== "session") {
      throw new Error("Expected body-free session");
    }
    assertEquals(session.value.session.hierarchy?.taskID, task.id);
    assertEquals("digest" in session.value.session, false);
    assertEquals((await read([missing])).results[0].kind, "gone");
    const verified = pages.map(({ scope, validator }) => ({
      scope,
      validator,
    }));
    assertEquals(
      (await read(verified)).results.map(({ kind }) => kind),
      scopes.map(() => "unchanged"),
    );
    stores.tasks.sessions(task.id, []);
    const changed = (await read([verified[3], verified[4]])).results;
    assertEquals(
      changed.map((result) =>
        result.kind === "changed"
          ? result.page.rows.map(({ id }) => id)
          : result.kind
      ),
      [[], ["child"]],
    );
  } finally {
    feature.close();
    db.close();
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
    db.close();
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
    db.close();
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
    db.close();
  }
});
