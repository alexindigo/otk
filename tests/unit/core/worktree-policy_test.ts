// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  Checkouts,
  checkoutsMigrations,
  Finishes,
  finishesMigrations,
  OtkDb,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  Seen,
  seenMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import {
  entityKey,
  type IndexEntry,
  type ServerFrame,
  taskEntityID,
} from "@otk/protocol";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { openInboxView } from "../../../core/features/inbox-view.ts";
import type { InboxFlushBatch } from "../../../core/features/inbox-publication.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";

test("leaf activity restores only its own policy and repo context, including late topology and persisted unseen state", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  let now = 5;
  const stores = {
    projects: new Projects(db, () => now),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const idle: IndexEntry = {
    id: "tstv1-leaf",
    directory: "/work/one/src",
    projectID: "repo",
    title: "Leaf",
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
  const seed = (directory: string) => ({
    directory,
    hasSessions: directory !== "/repo",
    sessionCount: directory === "/repo" ? 0 : 1,
    lastActivity: 2,
    authority: "current" as const,
    topology: {
      repoID: "repo",
      canonicalRoot: "/repo",
      leafDirectory: directory,
      ...(directory !== "/repo" ? { parentDirectory: "/repo" } : {}),
    },
  });
  let owner: InboxFeature | undefined;
  try {
    for (const user of ["alice", "bob"]) {
      for (const directory of ["/repo", "/work/one", "/work/two"]) {
        stores.projects.add(user, directory);
        stores.projects.inactive(user, directory, true);
      }
    }
    index.upsert({
      ...idle,
      status: "busy",
      activity: { work: { keys: ["run"], fresh: true } },
    });
    owner = new InboxFeature(stores, index, "alice", () => Promise.resolve([]));
    index.projectSeeds([seed("/repo"), seed("/work/one"), seed("/work/two")]);
    const view = { epoch: 1, directory: "/work/one", crumbs: [], rows: [] };
    assertEquals(owner.get(view).tasks.length, 0);
    const task = stores.tasks.create(idle.directory, "Nested task", [idle.id]);
    assertEquals(owner.get(view).tasks.map((t) => [t.id, t.directory]), [[
      task.id,
      idle.directory,
    ]]);
    stores.tasks.create(idle.directory, "Later nested task");
    assertEquals(owner.get(view).tasks.length, 2);
    assertEquals(owner.keys(view).includes(idle.id), true);
    for (const user of ["alice", "bob"]) {
      assertEquals(stores.projects.get(user, "/repo").inactive, false);
      assertEquals(stores.projects.get(user, "/work/one").inactive, false);
      assertEquals(stores.projects.get(user, "/work/two").inactive, true);
    }
    owner.close();
    for (const user of ["alice", "bob"]) {
      for (const directory of ["/repo", "/work/one"]) {
        stores.projects.inactive(user, directory, true);
      }
    }
    now = 10;
    index.upsert({ ...idle, activity: { terminal: 10 } });
    stores.seen.acknowledge("bob", idle.id, 10);
    owner = new InboxFeature(stores, index, "alice", () => Promise.resolve([]));
    index.projectSeeds([seed("/repo"), seed("/work/one"), seed("/work/two")]);
    assertEquals(stores.projects.get("alice", "/work/one").inactive, false);
    assertEquals(stores.projects.get("bob", "/work/one").inactive, true);
    assertEquals(stores.projects.get("bob", "/repo").inactive, true);
    assertEquals(stores.projects.get("alice", "/work/two").inactive, true);
  } finally {
    owner?.close();
    await db.close();
  }
});

test("recorded-root admission reactivates the resolved leaf and context without restoring a quiet sibling", async () => {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    checkoutsMigrations,
  ], { busyms: 0 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
    checkouts: new Checkouts(db),
  };
  const index = new IndexStore();
  const owner = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  try {
    for (const directory of ["/repo", "/tree", "/quiet"]) {
      stores.projects.add("alice", directory);
      stores.projects.inactive("alice", directory, true);
    }
    index.projectSeeds([{
      directory: "/tree/sub",
      hasSessions: true,
      sessionCount: 1,
      lastActivity: 2,
      authority: "current",
      identities: [{
        source: "fixture",
        repoID: "repo",
        canonicalRoot: "/repo",
        recordedRoot: null,
        inventory: [],
      }],
    }]);
    const active: IndexEntry = {
      id: "active",
      directory: "/tree/sub",
      projectID: "repo",
      title: "Active",
      timeCreated: 1,
      timeUpdated: 2,
      archived: false,
      status: "busy",
      digest: { state: "digesting", revision: 0, turns: {} },
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
      activity: { work: { keys: ["run"], fresh: true } },
    };
    index.upsert(active);
    stores.projects.inactive("alice", "/repo", true);
    assertEquals(stores.projects.get("alice", "/tree").inactive, true);
    index.upsert({ ...active, checkoutRoot: "/tree" });
    assertEquals(stores.projects.get("alice", "/tree").inactive, false);
    assertEquals(stores.projects.get("alice", "/repo").inactive, false);
    assertEquals(stores.projects.get("alice", "/quiet").inactive, true);
    assertEquals(index.getMetadata(active.id)?.directory, "/tree/sub");
  } finally {
    owner.close();
    await db.close();
  }
});

async function contributingViewFixture() {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 0 });
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const index = new IndexStore();
  const owner = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  const directories = ["/repo", "/repo.live", "/repo.old", "/repo.idle"];
  index.projectSeeds(directories.map((directory) => ({
    directory,
    hasSessions: true,
    sessionCount: 1,
    lastActivity: 2,
    authority: "current" as const,
    topology: {
      repoID: "repo",
      canonicalRoot: "/repo",
      leafDirectory: directory,
      ...(directory === "/repo" ? {} : { parentDirectory: "/repo" }),
    },
  })));
  for (const directory of directories.slice(1)) {
    index.upsert({
      id: directory,
      directory,
      projectID: "repo",
      title: directory,
      archived: false,
      status: "idle",
      timeCreated: 1,
      timeUpdated: 2,
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    });
    stores.seen.setOpened("alice", directory, true);
  }
  const archive = (directory: string) =>
    owner.states.placement({
      directory,
      archived: true,
      availability: "removed",
      topology: {
        repoID: "repo",
        canonicalRoot: "/repo",
        leafDirectory: directory,
      },
    });
  archive("/repo.old");
  await Promise.resolve();
  const view = { epoch: 1, directory: "/repo", crumbs: [], rows: [] };
  return {
    db,
    stores,
    index,
    owner,
    archive,
    view,
    async close() {
      owner.close();
      await db.close();
    },
  };
}

test("canonical view task entities, keys and opened hydration share contributing scopes", async () => {
  const o = await contributingViewFixture();
  try {
    const snapshot = o.owner.get(o.view);
    const live = entityKey("task", taskEntityID("discovered", "/repo.live"));
    const old = entityKey("task", taskEntityID("discovered", "/repo.old"));
    assertEquals(!!snapshot.entities?.[live], true);
    assertEquals(snapshot.entities?.[old], undefined);
    assertEquals(o.owner.keys(o.view).includes("/repo.live"), true);
    assertEquals(o.owner.keys(o.view).includes("/repo.old"), false);
    const opened = o.owner.openedSessionsForProject("/repo");
    assertEquals(Object.hasOwn(opened, "/repo.live"), true);
    assertEquals(Object.hasOwn(opened, "/repo.old"), false);
  } finally {
    await o.close();
  }
});

test("idle archive listing notification reconciles an open view without entity upserts", async () => {
  const o = await contributingViewFixture();
  const connection = o.owner.open(() => o.view, "idle-view", () => new Set());
  const frames: ServerFrame[] = [], global: ServerFrame[] = [];
  const stop = connection.listen((frame) => frames.push(frame));
  const stopGlobal = o.owner.listen((frame) => global.push(frame));
  try {
    await connection.snapshot!();
    frames.length = global.length = 0;
    const idle = entityKey("task", taskEntityID("discovered", "/repo.idle"));
    o.archive("/repo.idle");
    await Promise.resolve();
    assertEquals(
      frames.some((frame) =>
        frame.t === "inbox.entities" && frame.remove?.includes(idle)
      ),
      true,
    );
    assertEquals(
      global.filter((frame) =>
        frame.t === "inbox.entities" || frame.t === "inbox.patch"
      ),
      [],
    );
  } finally {
    stop();
    stopGlobal();
    connection.close?.();
    await o.close();
  }
});

test("view bulk operations use the same contributing native scopes", async () => {
  const o = await contributingViewFixture();
  const publications = new Set<(batch: InboxFlushBatch) => void>();
  const connection = openInboxView(() => o.view, "bulk-view", () => new Set(), {
    index: o.index,
    states: o.owner.states,
    summaries: o.owner.summaries,
    tasks: o.stores.tasks,
    taskScopes: new Map(),
    views: new Map(),
    publications,
    generation: () => "test",
    taskRevision: () => 0,
    entityRevision: () => 0,
    summaryRevision: () => 0,
    listedTasks: () => [],
    publishedTaskKeys: () => [],
    isPublishedTask: () => false,
    directory: (view) => view.directory,
    projectTasks: () => [],
    seen: () => undefined,
    finish: () => undefined,
    flush: () => {},
    get: (view) => o.owner.get(view),
    socketSnapshot: () => [],
    listen: () => () => {},
    keys: (view) => o.owner.keys(view),
  });
  const frames: ServerFrame[] = [];
  const stop = connection.listen((frame) => frames.push(frame));
  try {
    await connection.snapshot!();
    for (const publish of publications) {
      publish({
        publications: ["/repo.live", "/repo.old"].map((directory) => ({
          directory,
          value: { op: "project.remove", directory },
        })),
        entities: [],
        entityRevision: 0,
      });
    }
    const removed = frames.flatMap((frame) =>
      frame.t === "inbox.patch"
        ? frame.ops.filter((op) => op.op === "project.remove").map((op) =>
          op.directory
        )
        : []
    );
    assertEquals(removed, ["/repo.live"]);
  } finally {
    stop();
    connection.close?.();
    await o.close();
  }
});
