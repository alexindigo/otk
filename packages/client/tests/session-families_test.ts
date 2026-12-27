// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  entityKey,
  type EntityState,
  taskEntityID,
  type TaskRecord,
} from "@otk/protocol";
import { createEntityStateStore, presentedEntity } from "../entity-state.ts";
import {
  familyAnchor,
  linkSessionFamilyRows,
  nearestVisibleAncestor,
  orderSessionFamily,
  orderTaskFamilies,
  requiredTaskHelpers,
  stabilizeSiblingOrder,
} from "../session-families.ts";
import { createTaskNavigation } from "../task-navigation.ts";
import type { TrailCrumb } from "../task-breadcrumbs.ts";

const trailCrumb = (id: string, depth = 0): TrailCrumb => ({
  id,
  kind: "member",
  helper: depth > 0,
  depth,
  status: "none",
});

function sessionEntity(
  id: string,
  state: EntityState["state"],
  extra?: Partial<EntityState>,
): EntityState {
  return {
    ...presentedEntity("session", id, state, state === "finished"),
    ...extra,
  };
}

Deno.test("requiredTaskHelpers selects working, blocked, finished-not-taken helpers and keeps them across stale disconnects", () => {
  const taskID = "t1";
  const taskKey = entityKey("task", taskEntityID("task", taskID));
  const entities: Record<string, EntityState> = {
    [taskKey]: {
      ...presentedEntity("task", taskEntityID("task", taskID), "blocked"),
      helpers: {
        counts: { running: 1, needsYou: 1, finished: 1, opened: 1 },
        ids: [
          "working",
          "blocked",
          "finished-unseen",
          "finished-helper",
          "quiet",
          "opened-idle",
          "working",
        ],
      },
    },
    [entityKey("session", "working")]: sessionEntity("working", "working"),
    [entityKey("session", "blocked")]: sessionEntity("blocked", "blocked"),
    [entityKey("session", "finished-unseen")]: sessionEntity(
      "finished-unseen",
      "finished",
    ),
    [entityKey("session", "finished-helper")]: sessionEntity(
      "finished-helper",
      "none",
      {
        evidence: {
          helper: "finished",
          work: false,
          permissions: 0,
          questions: 0,
          descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
        },
      },
    ),
    [entityKey("session", "quiet")]: sessionEntity("quiet", "none"),
    [entityKey("session", "opened-idle")]: sessionEntity(
      "opened-idle",
      "none",
      {
        opened: true,
        evidence: {
          helper: "opened",
          work: false,
          permissions: 0,
          questions: 0,
          descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
        },
      },
    ),
  };
  let connected = true;
  const replica = createEntityStateStore({
    read: () => entities,
    connected: () => connected,
  });
  try {
    assertEquals(requiredTaskHelpers(replica, taskID), [
      "working",
      "blocked",
      "finished-unseen",
      "finished-helper",
    ]);
    // Disconnect makes the store stale, but last known required helpers remain.
    connected = false;
    replica.stale(true);
    assertEquals(replica.isStale, true);
    assertEquals(requiredTaskHelpers(replica, taskID), [
      "working",
      "blocked",
      "finished-unseen",
      "finished-helper",
    ]);
    assertEquals(requiredTaskHelpers(replica, "missing-task"), []);
    assertEquals(requiredTaskHelpers(undefined, taskID), []);
  } finally {
    replica.stop();
  }
});

Deno.test("stabilizeSiblingOrder keeps existing siblings in place and appends newcomers", () => {
  assertEquals(
    stabilizeSiblingOrder(["root", "h1", "h2"], ["h2", "h1"]),
    ["h1", "h2"],
  );
  assertEquals(
    stabilizeSiblingOrder(["root", "h1", "h2"], ["h3", "h2", "h1", "h4"]),
    ["h1", "h2", "h3", "h4"],
  );
  assertEquals(
    stabilizeSiblingOrder([], ["h2", "h1"]),
    ["h2", "h1"],
  );
});

Deno.test("orderSessionFamily orders root-first depth-first across siblings, nested, hidden parent, cycles and unknown parents", () => {
  const entries: Record<
    string,
    { parentID?: string; timeCreated?: number }
  > = {
    root: { timeCreated: 1 },
    a: { parentID: "root", timeCreated: 30 },
    b: { parentID: "root", timeCreated: 10 },
    c: { parentID: "root", timeCreated: 20 },
    mid: { parentID: "a", timeCreated: 15 },
    leaf: { parentID: "mid", timeCreated: 5 },
    orphan: { parentID: "missing-parent", timeCreated: 2 },
    cyc1: { parentID: "cyc2", timeCreated: 40 },
    cyc2: { parentID: "cyc1", timeCreated: 50 },
  };
  const parentOf = (id: string) => entries[id]?.parentID;
  const createdAt = (id: string) => entries[id]?.timeCreated;

  // Opened siblings come before automatic siblings; automatic ones sort by timeCreated then id.
  assertEquals(
    orderSessionFamily({
      anchor: "root",
      ids: ["root", "a", "b", "c"],
      opened: new Map([["root", { openedAt: 1 }], ["a", { openedAt: 5 }]]),
      parentOf,
      createdAt,
    }),
    ["root", "a", "b", "c"],
  );

  // Nested helper follows its parent depth-first.
  assertEquals(
    orderSessionFamily({
      anchor: "root",
      ids: ["root", "leaf", "mid", "a", "b"],
      opened: new Map([["root", { openedAt: 1 }], ["a", { openedAt: 2 }]]),
      parentOf,
      createdAt,
    }),
    ["root", "a", "mid", "leaf", "b"],
  );

  // Hidden intermediate parent (`mid` absent): `leaf` attaches under nearest visible ancestor `a`.
  assertEquals(
    nearestVisibleAncestor("leaf", new Set(["root", "a", "leaf"]), parentOf),
    "a",
  );
  assertEquals(
    orderSessionFamily({
      anchor: "root",
      ids: ["root", "leaf", "a", "b"],
      opened: new Map([["root", { openedAt: 1 }], ["a", { openedAt: 2 }]]),
      parentOf,
      createdAt,
    }),
    ["root", "a", "leaf", "b"],
  );

  // Unknown parent and cycles never loop or drop rows; root stays first.
  assertEquals(
    orderSessionFamily({
      anchor: "root",
      ids: ["orphan", "cyc2", "cyc1", "root"],
      opened: new Map([["root", { openedAt: 1 }]]),
      parentOf,
      createdAt,
    }),
    ["root", "orphan", "cyc1", "cyc2"],
  );

  // Previous order keeps siblings in place even when the second sibling becomes opened.
  assertEquals(
    orderSessionFamily({
      anchor: "root",
      ids: ["root", "b", "c", "a"],
      opened: new Map([["root", { openedAt: 1 }], ["c", { openedAt: 99 }]]),
      parentOf,
      createdAt,
      previous: ["root", "b", "c"],
    }),
    ["root", "b", "c", "a"],
  );
});

Deno.test("orderTaskFamilies groups across two roots, auto-surfaces required roots, and never fabricates ancestry", () => {
  const entries: Record<
    string,
    { parentID?: string; timeCreated?: number; hierarchy?: { rootID: string } }
  > = {
    r1: { timeCreated: 1 },
    r2: { timeCreated: 2 },
    h1: { parentID: "r1", timeCreated: 10, hierarchy: { rootID: "r1" } },
    h1Child: { parentID: "h1", timeCreated: 15 },
    h2: { parentID: "r2", timeCreated: 20, hierarchy: { rootID: "r2" } },
    stray: { parentID: "unknown", timeCreated: 30 },
  };
  const entry = (id: string) => entries[id];
  const anchors = new Set(["r1", "r2"]);
  assertEquals(familyAnchor("h1", anchors, entry), "r1");
  assertEquals(familyAnchor("h1Child", anchors, entry), "r1");
  assertEquals(familyAnchor("stray", anchors, entry), undefined);

  // r1 is unopened, but its active helper h1 surfaces r1 as a required root.
  const ordered = orderTaskFamilies({
    roots: ["r1", "r2"],
    activePath: ["r2"],
    opened: new Map([["r2", { openedAt: 1 }]]),
    requiredHelpers: ["h1", "h2", "stray"],
    entry,
    activeRoot: "r2",
  });
  assertEquals(ordered, [
    { id: "r1", family: "r1", requiredRoot: true },
    { id: "h1", family: "r1", requiredRoot: false },
    { id: "r2", family: "r2", requiredRoot: true },
    { id: "h2", family: "r2", requiredRoot: false },
    { id: "stray", family: "stray", requiredRoot: false },
  ]);
});

Deno.test("linkSessionFamilyRows computes child, peer, folded links, visibleDepth and waiting rows", () => {
  const parents: Record<string, string | undefined> = {
    copy: "readme",
    examples: "readme",
    nested: "copy",
    peer2: "readme",
    otherChild: "other",
  };
  const parentOf = (id: string) => parents[id];
  const full = [
    { key: "readme", sessionID: "readme", family: "readme" },
    { key: "copy", sessionID: "copy", family: "readme" },
    { key: "nested", sessionID: "nested", family: "readme" },
    { key: "examples", sessionID: "examples", family: "readme" },
    { key: "other", sessionID: "other", family: "other" },
    { key: "otherChild", sessionID: "otherChild", family: "other" },
    { key: "pending-1", waiting: { kind: "pending" }, family: undefined },
  ] as const;

  assertEquals(
    linkSessionFamilyRows(full, parentOf).map((r) => [
      r.key,
      r.family,
      r.link,
      r.visibleDepth,
    ]),
    [
      ["readme", "readme", undefined, 0],
      ["copy", "readme", "child", 1],
      ["nested", "readme", "child", 2],
      ["examples", "readme", "peer", 1],
      ["other", "other", undefined, 0],
      ["otherChild", "other", "child", 1],
      ["pending-1", undefined, undefined, 0],
    ],
  );

  // Folded intermediate row (`copy` folded): `nested` connects to `readme` as `child` at visibleDepth 1.
  const foldedMid = full.filter((r) => r.key !== "copy");
  assertEquals(
    linkSessionFamilyRows(foldedMid, parentOf).map((r) => [
      r.key,
      r.link,
      r.visibleDepth,
    ]),
    [
      ["readme", undefined, 0],
      ["nested", "child", 1],
      ["examples", "peer", 1],
      ["other", undefined, 0],
      ["otherChild", "child", 1],
      ["pending-1", undefined, 0],
    ],
  );

  // Folded root (`readme` folded): first visible sibling gets no link, second gets `peer`.
  const foldedRoot = [
    { key: "copy", sessionID: "copy", family: "readme" },
    { key: "examples", sessionID: "examples", family: "readme" },
  ];
  assertEquals(
    linkSessionFamilyRows(foldedRoot, parentOf).map((r) => [
      r.key,
      r.link,
      r.visibleDepth,
    ]),
    [
      ["copy", undefined, 0],
      ["examples", "peer", 0],
    ],
  );
});

Deno.test("createTaskNavigation surfaces automatic helpers without moving siblings on select/open/finish or writing marks", () => {
  const project = { sidecarId: "local", directory: "/project" };
  const task: TaskRecord = {
    id: "marketing",
    directory: project.directory,
    name: "Marketing",
    order: 0,
    sessions: ["readme", "notes"],
  };
  const taskKey = entityKey("task", taskEntityID("task", task.id));
  const entities: Record<string, EntityState> = {
    [taskKey]: {
      ...presentedEntity("task", taskEntityID("task", task.id), "working"),
      helpers: {
        counts: { running: 2, needsYou: 0, finished: 0 },
        ids: ["copy", "examples"],
      },
    },
    [entityKey("session", "copy")]: sessionEntity("copy", "working"),
    [entityKey("session", "examples")]: sessionEntity("examples", "working"),
  };
  const opened = new Map<string, { openedAt?: number }>([
    ["notes", { openedAt: 1 }],
  ]);
  const entries: Record<
    string,
    {
      title: string;
      parentID?: string;
      timeCreated?: number;
      hierarchy?: { rootID: string };
    }
  > = {
    readme: { title: "README refresh", timeCreated: 1 },
    copy: {
      title: "Copy review",
      parentID: "readme",
      timeCreated: 10,
      hierarchy: { rootID: "readme" },
    },
    examples: {
      title: "Check examples",
      parentID: "readme",
      timeCreated: 20,
      hierarchy: { rootID: "readme" },
    },
    notes: { title: "Release notes", timeCreated: 30 },
  };
  const replica = createEntityStateStore({ read: () => entities });
  try {
    const nav = createTaskNavigation(() => task, undefined, {
      entry: (_, id) => entries[id],
      entities: () => replica,
      opened: () => opened,
    });
    nav.accept({
      ...project,
      kind: "task",
      taskID: task.id,
      member: "notes",
    });

    // Unopened `readme` is auto-surfaced as required root beside its two working helpers.
    const initial = nav.current([trailCrumb("notes")]);
    assertEquals(
      initial.crumbs.map((
        c,
      ) => [c.key, c.family, c.link, c.required, c.current]),
      [
        ["readme", "readme", undefined, true, false],
        ["copy", "readme", "child", true, false],
        ["examples", "readme", "peer", true, false],
        ["notes", "notes", undefined, true, true],
      ],
    );
    // Compatibility `members` still excludes automatic unopened rows.
    assertEquals(initial.members.map((m) => m.id), ["notes"]);
    // No opened mark was written.
    assertEquals([...opened.keys()], ["notes"]);

    // Selecting and opening the second helper (`examples`) does not move it ahead of `copy`.
    opened.set("examples", { openedAt: 50 });
    nav.accept({
      ...project,
      kind: "task",
      taskID: task.id,
      member: "examples",
    });
    const selectedSecond = nav.current([
      trailCrumb("readme"),
      trailCrumb("examples", 1),
    ]);
    assertEquals(
      selectedSecond.crumbs.map((c) => [c.key, c.link, c.current]),
      [
        ["readme", undefined, false],
        ["copy", "child", false],
        ["examples", "peer", true],
        ["notes", undefined, false],
      ],
    );

    // Blocking/finishing `copy` does not move it either.
    entities[entityKey("session", "copy")] = sessionEntity("copy", "blocked");
    replica.observe([entityKey("session", "copy")], "live");
    assertEquals(
      nav.current([trailCrumb("readme"), trailCrumb("examples", 1)]).crumbs.map(
        (c) => c.key,
      ),
      ["readme", "copy", "examples", "notes"],
    );

    // Once both helpers become quiet and unselected/unopened, `readme` leaves with its last helper.
    opened.delete("examples");
    entities[entityKey("session", "copy")] = sessionEntity("copy", "none");
    entities[entityKey("session", "examples")] = sessionEntity(
      "examples",
      "none",
    );
    entities[taskKey] = {
      ...presentedEntity("task", taskEntityID("task", task.id), "none"),
      helpers: { counts: { running: 0, needsYou: 0, finished: 0 }, ids: [] },
    };
    replica.observe(
      [
        taskKey,
        entityKey("session", "copy"),
        entityKey("session", "examples"),
      ],
      "live",
    );
    nav.accept({
      ...project,
      kind: "task",
      taskID: task.id,
      member: "notes",
    });
    assertEquals(
      nav.current([trailCrumb("notes")]).crumbs.map((c) => c.key),
      ["notes"],
    );
  } finally {
    replica.stop();
  }
});

Deno.test("createTaskNavigation keeps stale automatic helpers with neutral lamps on disconnect", () => {
  const project = { sidecarId: "local", directory: "/project" };
  const task: TaskRecord = {
    id: "t1",
    directory: project.directory,
    name: "Task",
    order: 0,
    sessions: ["root"],
  };
  const taskKey = entityKey("task", taskEntityID("task", task.id));
  const entities: Record<string, EntityState> = {
    [taskKey]: {
      ...presentedEntity("task", taskEntityID("task", task.id), "working"),
      helpers: {
        counts: { running: 1, needsYou: 0, finished: 0 },
        ids: ["h1"],
      },
    },
    [entityKey("session", "h1")]: sessionEntity("h1", "working"),
  };
  let connected = true;
  const replica = createEntityStateStore({
    read: () => entities,
    connected: () => connected,
  });
  try {
    const nav = createTaskNavigation(() => task, undefined, {
      entry: (_, id) =>
        id === "h1"
          ? { title: "Helper", parentID: "root", hierarchy: { rootID: "root" } }
          : { title: "Root" },
      entities: () => replica,
      opened: () => new Map([["root", {}]]),
    });
    nav.accept({ ...project, kind: "task", taskID: task.id, member: "root" });
    assertEquals(
      nav.current([trailCrumb("root")]).crumbs.map((
        c,
      ) => [c.key, c.lamp.state]),
      [["root", "none"], ["h1", "working"]],
    );
    connected = false;
    replica.stale(true);
    assertEquals(
      nav.current([trailCrumb("root")]).crumbs.map((
        c,
      ) => [c.key, c.lamp.state]),
      [["root", "none"], ["h1", "none"]],
    );
  } finally {
    replica.stop();
  }
});

Deno.test("createTaskNavigation current() without a path does not rewrite remembered sibling order", () => {
  const project = { sidecarId: "local", directory: "/project" };
  const task: TaskRecord = {
    id: "t1",
    directory: project.directory,
    name: "Task",
    order: 0,
    sessions: ["root"],
  };
  const taskKey = entityKey("task", taskEntityID("task", task.id));
  const entities: Record<string, EntityState> = {
    [taskKey]: {
      ...presentedEntity("task", taskEntityID("task", task.id), "working"),
      helpers: {
        counts: { running: 2, needsYou: 0, finished: 0 },
        ids: ["first", "last"],
      },
    },
    [entityKey("session", "first")]: sessionEntity("first", "working"),
    [entityKey("session", "middle")]: sessionEntity("middle", "none"),
    [entityKey("session", "last")]: sessionEntity("last", "working"),
  };
  const entries: Record<
    string,
    {
      title: string;
      parentID?: string;
      timeCreated?: number;
      hierarchy?: { rootID: string };
    }
  > = {
    root: { title: "Root", timeCreated: 1 },
    first: {
      title: "First",
      parentID: "root",
      timeCreated: 10,
      hierarchy: { rootID: "root" },
    },
    middle: {
      title: "Middle",
      parentID: "root",
      timeCreated: 20,
      hierarchy: { rootID: "root" },
    },
    last: {
      title: "Last",
      parentID: "root",
      timeCreated: 30,
      hierarchy: { rootID: "root" },
    },
  };
  const replica = createEntityStateStore({ read: () => entities });
  try {
    const nav = createTaskNavigation(() => task, undefined, {
      entry: (_, id) => entries[id],
      entities: () => replica,
      opened: () => new Map([["root", { openedAt: 1 }]]),
    });
    nav.accept({
      ...project,
      kind: "task",
      taskID: task.id,
      member: "middle",
    });
    const path = [trailCrumb("root"), trailCrumb("middle", 1)];
    assertEquals(
      nav.current(path).crumbs.map((c) => c.key),
      ["root", "first", "middle", "last"],
    );
    // Calls without a path (e.g. shell-navigation.ts) must not drop `middle` from memory.
    nav.current();
    assertEquals(
      nav.current(path).crumbs.map((c) => c.key),
      ["root", "first", "middle", "last"],
    );
  } finally {
    replica.stop();
  }
});

Deno.test("closed unseen task root shows alone without a surface, deduplicates with an active helper, keeps sibling order, and leaves once seen", () => {
  const project = { sidecarId: "local", directory: "/project" };
  const task: TaskRecord = {
    id: "main",
    directory: project.directory,
    name: "Main",
    order: 0,
    sessions: ["open-root", "closed-root"],
  };
  const taskKey = entityKey("task", taskEntityID("task", task.id));
  const entities: Record<string, EntityState> = {
    [taskKey]: {
      ...presentedEntity("task", taskEntityID("task", task.id), "working"),
      helpers: {
        counts: { running: 2, needsYou: 0, finished: 0 },
        ids: ["h1", "h2"],
      },
    },
    [entityKey("session", "open-root")]: sessionEntity("open-root", "none"),
    [entityKey("session", "h1")]: sessionEntity("h1", "working"),
    [entityKey("session", "h2")]: sessionEntity("h2", "working"),
    [entityKey("session", "closed-root")]: sessionEntity(
      "closed-root",
      "finished",
    ),
  };
  const opened = new Map<string, { openedAt?: number }>([
    ["open-root", { openedAt: 1 }],
  ]);
  const entries: Record<
    string,
    {
      title: string;
      parentID?: string;
      timeCreated?: number;
      hierarchy?: { rootID: string };
    }
  > = {
    "open-root": { title: "Open root", timeCreated: 1 },
    h1: {
      title: "H1",
      parentID: "open-root",
      timeCreated: 10,
      hierarchy: { rootID: "open-root" },
    },
    h2: {
      title: "H2",
      parentID: "open-root",
      timeCreated: 20,
      hierarchy: { rootID: "open-root" },
    },
    "closed-root": { title: "Closed root", timeCreated: 30 },
    "closed-helper": {
      title: "Closed helper",
      parentID: "closed-root",
      timeCreated: 40,
      hierarchy: { rootID: "closed-root" },
    },
  };
  const replica = createEntityStateStore({ read: () => entities });
  try {
    const nav = createTaskNavigation(() => task, undefined, {
      entry: (_, id) => entries[id],
      entities: () => replica,
      opened: () => opened,
    });
    nav.accept({
      ...project,
      kind: "task",
      taskID: task.id,
      member: "open-root",
    });

    // Establish sibling order on open-root before closed-root appears.
    entities[entityKey("session", "closed-root")] = sessionEntity(
      "closed-root",
      "none",
    );
    replica.observe([entityKey("session", "closed-root")], "live");
    opened.set("h2", { openedAt: 50 });
    assertEquals(
      nav.current([trailCrumb("open-root")]).crumbs.map((c) => c.key),
      ["open-root", "h2", "h1"],
    );

    // Closed unseen root with no helpers appears alone (1 item in its family,
    // so OverflowRow paints no shared surface) and does not move open-root's siblings.
    entities[entityKey("session", "closed-root")] = sessionEntity(
      "closed-root",
      "finished",
    );
    replica.observe([entityKey("session", "closed-root")], "live");
    const solo = nav.current([trailCrumb("open-root")]);
    assertEquals(
      solo.crumbs.map((c) => [c.key, c.family, c.link, c.required]),
      [
        ["open-root", "open-root", undefined, true],
        ["h2", "open-root", "child", true],
        ["h1", "open-root", "peer", true],
        ["closed-root", "closed-root", undefined, true],
      ],
    );
    // Compatibility members keeps closed-root and excludes automatic helper h1.
    assertEquals(
      solo.members.map((m) => m.id),
      ["open-root", "h2", "closed-root"],
    );

    // With an active helper on closed-root, the family appears once with one root.
    entities[entityKey("session", "closed-helper")] = sessionEntity(
      "closed-helper",
      "working",
    );
    entities[taskKey] = {
      ...presentedEntity("task", taskEntityID("task", task.id), "working"),
      helpers: {
        counts: { running: 3, needsYou: 0, finished: 0 },
        ids: ["h1", "h2", "closed-helper"],
      },
    };
    replica.observe([taskKey, entityKey("session", "closed-helper")], "live");
    const withHelper = nav.current([trailCrumb("open-root")]);
    assertEquals(
      withHelper.crumbs.map((c) => [c.key, c.family, c.link, c.required]),
      [
        ["open-root", "open-root", undefined, true],
        ["h2", "open-root", "child", true],
        ["h1", "open-root", "peer", true],
        ["closed-root", "closed-root", undefined, true],
        ["closed-helper", "closed-root", "child", true],
      ],
    );
    assertEquals(
      withHelper.members.map((m) => m.id),
      ["open-root", "h2", "closed-root"],
    );

    // Once closed-root is seen and its helper leaves, closed-root leaves the row.
    entities[entityKey("session", "closed-root")] = sessionEntity(
      "closed-root",
      "none",
    );
    entities[entityKey("session", "closed-helper")] = sessionEntity(
      "closed-helper",
      "none",
    );
    entities[taskKey] = {
      ...presentedEntity("task", taskEntityID("task", task.id), "working"),
      helpers: {
        counts: { running: 2, needsYou: 0, finished: 0 },
        ids: ["h1", "h2"],
      },
    };
    replica.observe(
      [
        taskKey,
        entityKey("session", "closed-root"),
        entityKey("session", "closed-helper"),
      ],
      "live",
    );
    const afterSeen = nav.current([trailCrumb("open-root")]);
    assertEquals(
      afterSeen.crumbs.map((c) => c.key),
      ["open-root", "h2", "h1"],
    );
    assertEquals(afterSeen.members.map((m) => m.id), ["open-root", "h2"]);
  } finally {
    replica.stop();
  }
});
