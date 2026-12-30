// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type IndexEntry,
  type IndexOp,
  type ProjectSummary,
  type ServerFrame,
  type TaskRecord,
  type ViewLease,
} from "@otk/protocol";
import {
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
import { IndexStore } from "../../../core/index/store.ts";
import { IndexView, orderIndexPatchOps } from "../../../core/index/view.ts";
import {
  InboxFeature,
  prioritizeViewTaskKeys,
} from "../../../core/features/inbox.ts";
import { hydrateInboxViewMetadata } from "../../../core/features/inbox-view.ts";
import {
  NavigationDefault,
  projectDefaultResult,
} from "../../../core/features/navigation-default.ts";

const test = Deno.test;

function entry(
  id: string,
  directory: string,
  extra: Partial<IndexEntry> = {},
): IndexEntry {
  return {
    id,
    directory,
    title: `Title ${id}`,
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
    ...extra,
  };
}

test("2.379 prioritizeViewTaskKeys puts selected descendants and selected task sessions before other tasks and extras", () => {
  const task1: TaskRecord = {
    id: "t1",
    directory: "/b",
    name: "Task 1",
    order: 0,
    sessions: ["t1-r1", "t1-r2"],
  };
  const task2: TaskRecord = {
    id: "t2",
    directory: "/b",
    name: "Task 2",
    order: 1,
    sessions: ["t2-r1", "t2-r2"],
  };
  const closedTask: TaskRecord = {
    id: "t-closed",
    directory: "/b",
    name: "Closed",
    order: 2,
    sessions: ["tc-r1"],
    closed: true,
  };
  const ordered = prioritizeViewTaskKeys({
    selectedDescendants: ["t2-helper"],
    selectedTaskID: "t2",
    selectedTaskMembers: ["t2-child"],
    tasks: [task1, task2, closedTask],
    extras: ["extra-1", "t2-r1"],
  });
  assertEquals(ordered, [
    "t2-helper",
    "t2-r1",
    "t2-r2",
    "t2-child",
    "t1-r1",
    "t1-r2",
    "extra-1",
  ]);
});

test("2.379 orderIndexPatchOps places priority upserts ahead of other upserts and evictions last", () => {
  const ops = new Map<string, IndexOp>([
    ["evict-1", { op: "evict", id: "evict-1" }],
    ["evict-2", { op: "evict", id: "evict-2" }],
    ["other-up", { op: "upsert", entry: entry("other-up", "/b") }],
    ["task-s2", { op: "upsert", entry: entry("task-s2", "/b") }],
    ["selected", { op: "upsert", entry: entry("selected", "/b") }],
  ]);
  const retained = new Set(["selected", "task-s2", "other-up"]);
  const ordered = orderIndexPatchOps(
    ops,
    ["selected", "task-s2", "evict-1"],
    (id) => retained.has(id),
  );
  assertEquals(
    ordered.map(([id, op]) => [id, op.op]),
    [
      ["selected", "upsert"],
      ["task-s2", "upsert"],
      ["other-up", "upsert"],
      ["evict-1", "evict"],
      ["evict-2", "evict"],
    ],
  );
});

test("2.379 IndexView.refresh delivers selected session and selected task sessions in chunk #1 ahead of 140 old-project evictions", () => {
  const store = new IndexStore();
  const oldIDs: string[] = [];
  for (let i = 0; i < 140; i++) {
    const id = `tstv1-a${String(i).padStart(3, "0")}`;
    oldIDs.push(id);
    store.upsertMetadata(entry(id, "/alpha"));
  }
  store.upsertMetadata(entry("tstv1-b-sel", "/beta"));
  store.upsertMetadata(entry("tstv1-b-peer", "/beta"));
  store.upsertMetadata(entry("tstv1-b-other", "/beta"));

  let currentView: ViewLease = {
    epoch: 1,
    directory: "/alpha",
    selected: oldIDs[0],
    crumbs: [],
    rows: oldIDs,
  };
  const frames: ServerFrame[] = [];
  const view = new IndexView(
    store,
    () => currentView,
    (lease) =>
      lease.directory === "/beta" ? ["tstv1-b-peer", "tstv1-b-other"] : oldIDs,
    (frame) => frames.push(frame),
  );
  try {
    view.snapshot();
    const snap = frames.at(-1);
    assertEquals(snap?.t, "index.snapshot");
    if (snap?.t === "index.snapshot") {
      view.applied(snap.epoch ?? 0, snap.rev);
    }

    frames.length = 0;
    currentView = {
      epoch: 2,
      directory: "/beta",
      selected: "tstv1-b-sel",
      crumbs: [],
      rows: [],
    };
    view.refresh();
    assertEquals(frames.length, 1);
    const patch = frames[0];
    assertEquals(patch.t, "index.patch");
    if (patch.t === "index.patch") {
      // First three ops of chunk #1 MUST be the new project's selected + task sessions, NOT evictions from /alpha.
      assertEquals(
        patch.ops.slice(0, 3).map((
          op,
        ) => [op.op, op.op === "upsert" ? op.entry.id : op.id]),
        [
          ["upsert", "tstv1-b-sel"],
          ["upsert", "tstv1-b-peer"],
          ["upsert", "tstv1-b-other"],
        ],
      );
    }
  } finally {
    view.close();
  }
});

test("2.379 hydrateInboxViewMetadata requests selected, crumbs, and task keys ahead of rows", async () => {
  const store = new IndexStore();
  let hydrated: readonly string[] = [];
  await hydrateInboxViewMetadata(
    {
      epoch: 2,
      directory: "/beta",
      selected: "s-sel",
      crumbs: ["s-crumb"],
      rows: ["s-row-1", "s-row-2"],
    },
    {
      index: store,
      keys: ["s-task-peer", "s-other-task"],
      hydrate: (ids) => {
        hydrated = ids;
        return Promise.resolve();
      },
    },
  );
  assertEquals(hydrated, [
    "s-sel",
    "s-crumb",
    "s-task-peer",
    "s-other-task",
    "s-row-1",
    "s-row-2",
  ]);
});

test("2.379 InboxFeature + NavigationDefault attach active tasks, opened sessions, and task session metadata when includeDestination is true", async () => {
  const dir = await Deno.makeTempDir();
  const db = new OtkDb(`${dir}/test.db`, [
    projectsMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
  ], { busyms: 5000 });
  const index = new IndexStore();
  const stores = {
    projects: new Projects(db),
    tasks: new Tasks(db),
    seen: new Seen(db),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const s1 = entry("tstv1-b1", "/beta", { title: "Beta Root 1" });
  const s2 = entry("tstv1-b2", "/beta", { title: "Beta Root 2" });
  const sChild = entry("tstv1-b1c", "/beta", {
    title: "Beta Helper",
    parentID: s1.id,
  });
  const sOther = entry("tstv1-b3", "/beta", { title: "Beta Task 2" });
  index.upsertMetadata(s1);
  index.upsertMetadata(s2);
  index.upsertMetadata(sChild);
  index.upsertMetadata(sOther);
  const task1 = stores.tasks.create("/beta", "Task 1", [s1.id, s2.id]);
  const task2 = stores.tasks.create("/beta", "Task 2", [sOther.id]);
  stores.seen.setOpened("alice", s1.id, true);
  stores.seen.setOpened("alice", s2.id, true);
  stores.seen.setOpened("alice", sChild.id, true);

  const inbox = new InboxFeature(
    stores,
    index,
    "alice",
    () => Promise.resolve([]),
  );
  try {
    const summary: ProjectSummary = {
      directory: "/beta",
      status: "none",
      sessionCount: 4,
      unseenCount: 0,
      lastActivity: 20,
      authority: "current",
      taskVersion: 1,
      hasSessions: true,
      scopes: ["/beta"],
    };
    inbox.summaries.values.set("/beta", summary);
    const nav = new NavigationDefault({
      hierarchy: index.hierarchy,
      scopes: (d) => [d],
      entries: (d) => index.catalog(d),
      status: () => "none",
      open: (id) => inbox.sessionIsOpen(id),
      openTaskEntries: () => inbox.openTaskEntries(),
      openMark: (id) => inbox.sessionOpenMark(id),
      taskDestination: (id) => inbox.taskDestination(id),
      projectTasks: (d) => inbox.activeProjectTasks(d),
      openedSessions: (d, t) => inbox.openedSessionsForProject(d, t),
      taskSessions: (t, opened) => inbox.taskSessionStructures(t, opened),
    });

    // Without includeDestination, keep compact response shape.
    const compact = await nav.resolve(
      {
        identities: (ids) =>
          Promise.resolve(
            ids.flatMap((id) => {
              const row = index.getMetadata(id);
              return row
                ? [{
                  id: row.id,
                  directory: row.directory,
                  parentID: row.parentID,
                  projectID: row.projectID ?? "",
                }]
                : [];
            }),
          ),
        listSessions: () =>
          Promise.resolve({ items: [], older: null, generation: "fixture" }),
      },
      { directory: "/beta", preferred: s1.id },
    );
    assertEquals(compact, { destination: s1.id, remembered: "selected" });

    // With includeDestination, attach active tasks, opened sessions, and selected task's session metadata.
    const full = await nav.resolve(
      {
        identities: (ids) =>
          Promise.resolve(
            ids.flatMap((id) => {
              const row = index.getMetadata(id);
              return row
                ? [{
                  id: row.id,
                  directory: row.directory,
                  parentID: row.parentID,
                  projectID: row.projectID ?? "",
                }]
                : [];
            }),
          ),
        listSessions: () =>
          Promise.resolve({ items: [], older: null, generation: "fixture" }),
      },
      { directory: "/beta", preferred: s1.id, includeDestination: true },
    );
    assertEquals(full.destination, s1.id);
    assertEquals(full.taskDestination?.task?.id, task1.id);
    assertEquals(
      full.projectTasks?.map((t) => t.id),
      [task1.id, task2.id],
    );
    assertEquals(
      Object.keys(full.openedSessions ?? {}).sort(),
      [s1.id, sChild.id, s2.id].sort(),
    );
    assertEquals(
      full.taskSessions?.map((row) => [row.id, row.title, row.parentID]).sort(),
      [
        [s1.id, "Beta Root 1", undefined],
        [sChild.id, "Beta Helper", s1.id],
        [s2.id, "Beta Root 2", undefined],
      ].sort(),
    );

    // Native reads may never settle. Retained project metadata still answers
    // the normal project default without touching either native endpoint.
    const heldIdentities = Promise.withResolvers<never>();
    const heldList = Promise.withResolvers<never>();
    let nativeReads = 0;
    const retained = await nav.resolve({
      identities: () => {
        nativeReads++;
        return heldIdentities.promise;
      },
      listSessions: () => {
        nativeReads++;
        return heldList.promise;
      },
    }, { directory: "/beta", includeDestination: true });
    assertEquals(nativeReads, 0);
    assertEquals(retained.projectTasks?.map((task) => task.id), [
      task1.id,
      task2.id,
    ]);
    assertEquals(
      Object.keys(retained.openedSessions ?? {}).sort(),
      [s1.id, sChild.id, s2.id].sort(),
    );

    // Also verify projectDefaultResult omits empty optional fields cleanly.
    assertEquals(
      projectDefaultResult(null, undefined, undefined, {
        tasks: [],
        openedSessions: {},
        taskSessions: [],
      }),
      { destination: null },
    );
  } finally {
    inbox.close();
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
