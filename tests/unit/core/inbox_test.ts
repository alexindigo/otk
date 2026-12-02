// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../../support/resources.ts";
import { assertEquals, assertThrows } from "@std/assert";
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
import type { IndexEntry } from "@otk/protocol";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { fixture } from "../../support/config.ts";
import { ManualClock } from "../../support/manual-clock.ts";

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
