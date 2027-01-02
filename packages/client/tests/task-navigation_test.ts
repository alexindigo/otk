// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createTabs } from "../tabs.ts";
import {
  createTaskNavigation,
  requiredTaskRootIDs,
  resolveActiveTaskPath,
  resolveTaskAnchors,
} from "../task-navigation.ts";
import { entityKey, type TaskRecord } from "@otk/protocol";
import { createEntityStateStore, presentedEntity } from "../entity-state.ts";
import type { TrailCrumb } from "../task-breadcrumbs.ts";

const trailCrumb = (id: string, depth = 0): TrailCrumb => ({
  id,
  kind: "member",
  helper: depth > 0,
  depth,
  status: "none",
});

Deno.test("crumb snapshots preserve keys across reorder, shrink and empty rows and link only visible parents", () => {
  const project = { sidecarId: "local", directory: "/project" };
  let task: TaskRecord = {
    id: "editor",
    directory: project.directory,
    name: "Editor",
    order: 0,
    sessions: ["root", "other"],
  };
  const replica = createEntityStateStore({ read: () => undefined });
  try {
    const navigation = createTaskNavigation(() => task, undefined, {
      entry: (_, id) => ({
        title: id,
        ...(id === "helper" || id === "peer"
          ? { hierarchy: { rootID: "root" }, parentID: "root" }
          : {}),
      }),
      entities: () => replica,
      opened: () =>
        new Map([
          ["root", {}],
          ["peer", { openedAt: 1 }],
          ["helper", { openedAt: 2 }],
          ["other", {}],
        ]),
    });
    navigation.accept({
      ...project,
      kind: "task",
      taskID: task.id,
      member: "other",
    });
    const view = navigation.current([trailCrumb("other")]);
    assertEquals(
      Object.is(view, navigation.current([trailCrumb("other")])),
      true,
    );
    const facts = (rows: typeof view.crumbs) =>
      rows.map((item) => [item.key, item.childOfPrevious, item.current]);
    assertEquals(facts(view.crumbs), [
      ["root", false, false],
      ["peer", true, false],
      ["helper", false, false],
      ["other", false, true],
    ]);
    const visible = view.visibleCrumbs(["root", "helper", "other"]);
    assertEquals(
      Object.is(visible, view.visibleCrumbs(["root", "helper", "other"])),
      true,
    );
    assertEquals(facts(visible), [
      ["root", false, false],
      ["helper", true, false],
      ["other", false, true],
    ]);
    assertEquals(facts(view.visibleCrumbs(["peer", "helper", "other"])), [
      ["peer", false, false],
      ["helper", false, false],
      ["other", false, true],
    ]);
    const retained = view.crumbs[2];
    assertEquals(facts(view.visibleCrumbs(["helper"])), [[
      "helper",
      false,
      false,
    ]]);
    assertEquals(view.visibleCrumbs([]), []);
    task = { ...task, sessions: ["other", "root"] };
    assertEquals(facts(navigation.current([trailCrumb("other")]).crumbs), [
      ["other", false, true],
      ["root", false, false],
      ["peer", true, false],
      ["helper", false, false],
    ]);
    assertEquals(retained.key, "helper");
    assertEquals("sessionID" in retained && retained.sessionID, "helper");
    navigation.accept(undefined);
    assertEquals(navigation.current().crumbs, []);
  } finally {
    replica.stop();
  }
});

Deno.test("task navigation keeps both members after + and switching is selection only", () => {
  const project = { sidecarId: "local", directory: "/project" };
  let task: TaskRecord = {
    id: "editor",
    directory: "/project",
    name: "Editor",
    order: 0,
    sessions: ["old"],
  };
  const opened = new Map([["old", {}]]);
  const replica = createEntityStateStore({ read: () => undefined });
  const navigation = createTaskNavigation(
    (_, id) => id === task.id ? task : undefined,
    undefined,
    { entry: () => undefined, entities: () => replica, opened: () => opened },
  );
  const home = { ...project, kind: "task" as const, taskID: task.id };
  navigation.accept(home);
  assertEquals(navigation.creation(), home);
  const row = (current?: string) =>
    navigation.current(current ? [trailCrumb(current)] : []);
  const members = (current?: string) =>
    row(current).members.map(({ id }) => id);
  assertEquals(members(), ["old"]);
  task = { ...task, sessions: ["old", "new"] };
  opened.set("new", {});
  navigation.accept({ ...home, member: "new" });
  assertEquals(members("new"), ["old", "new"]);
  assertEquals(row("new").selected, "new");
  navigation.accept({ ...home, member: "old" });
  assertEquals(members("old"), ["old", "new"]);
  assertEquals(row("old").selected, "old");
  assertEquals(navigation.creation(), home);
  replica.stop();
});

Deno.test("task navigation publishes ordered root verdicts even when a helper is foreground", () => {
  const project = { sidecarId: "local", directory: "/project" };
  const task: TaskRecord = {
    id: "editor",
    directory: project.directory,
    name: "Editor",
    order: 0,
    sessions: ["running", "idle", "blocked", "unseen"],
  };
  const blocked = {
    ...presentedEntity("session", "blocked", "blocked"),
    dependencies: 2,
  };
  const replica = createEntityStateStore({
    read: () => ({
      [entityKey("session", "running")]: presentedEntity(
        "session",
        "running",
        "working",
      ),
      [entityKey("session", "blocked")]: blocked,
      [entityKey("session", "unseen")]: presentedEntity(
        "session",
        "unseen",
        "finished",
        true,
      ),
    }),
  });
  const navigation = createTaskNavigation(() => task, undefined, {
    entry: (_project, id) =>
      id === "helper"
        ? {
          title: "Not a root",
          hierarchy: { rootID: "idle" },
        }
        : { title: ` ${id} title ` },
    entities: () => replica,
    opened: () => new Map(task.sessions.map((id) => [id, {}])),
  });
  const home = { ...project, kind: "task" as const, taskID: task.id };
  navigation.accept({ ...home, member: "helper" });
  // D103: the other sessions paint their existing verdicts when opened.
  const current = navigation.current([
    trailCrumb("idle"),
    trailCrumb("helper", 1),
  ]);
  assertEquals(current.selected, "idle");
  assertEquals(current.follow?.member, "helper");
  assertEquals(
    current.members.map((
      { id, title, lamp, required, dependencies },
    ) => [id, title, lamp.state, required, dependencies]),
    [
      ["running", "running title", "working", true, undefined],
      ["idle", "idle title", "none", false, undefined],
      ["blocked", "blocked title", "blocked", true, 2],
      ["unseen", "unseen title", "finished", true, undefined],
    ],
  );
  navigation.accept({ ...project, kind: "discovered", member: "external" });
  assertEquals(navigation.current().members, []);
  assertEquals(navigation.current().selected, undefined);
  replica.stop();
});

Deno.test("closed task roots with unseen or active lamps remain visible in the strip", () => {
  const project = { sidecarId: "local", directory: "/project" };
  const task: TaskRecord = {
    id: "main",
    directory: project.directory,
    name: "Main",
    order: 0,
    sessions: ["open-idle", "closed-unseen", "closed-idle"],
  };
  const replica = createEntityStateStore({
    read: () => ({
      [entityKey("session", "open-idle")]: presentedEntity(
        "session",
        "open-idle",
        "none",
      ),
      [entityKey("session", "closed-unseen")]: presentedEntity(
        "session",
        "closed-unseen",
        "finished",
        true,
      ),
      [entityKey("session", "closed-idle")]: presentedEntity(
        "session",
        "closed-idle",
        "none",
      ),
    }),
  });
  try {
    assertEquals(
      requiredTaskRootIDs(task.sessions, replica, new Set(["open-idle"])),
      ["closed-unseen"],
    );
    const navigation = createTaskNavigation(() => task, undefined, {
      entry: (_project, id) => ({ title: id }),
      entities: () => replica,
      opened: () => new Map([["open-idle", {}]]),
    });
    navigation.accept({
      ...project,
      kind: "task",
      taskID: task.id,
      member: "open-idle",
    });
    const current = navigation.current([trailCrumb("open-idle")]);
    assertEquals(
      current.members.map(({ id, lamp, required }) => [
        id,
        lamp.state,
        required,
      ]),
      [
        ["open-idle", "none", false],
        ["closed-unseen", "finished", true],
      ],
    );
    // Keep required roots visible across brief reconnects while suppressing live lamps.
    replica.stale(true);
    const disconnected = navigation.current([trailCrumb("open-idle")]);
    assertEquals(
      disconnected.members.map(({ id, lamp }) => [id, lamp.state]),
      [
        ["open-idle", "none"],
        ["closed-unseen", "none"],
      ],
    );
    replica.stale(false);
    const reconnected = navigation.current([trailCrumb("open-idle")]);
    assertEquals(
      reconnected.members.map(({ id, lamp, required }) => [
        id,
        lamp.state,
        required,
      ]),
      [
        ["open-idle", "none", false],
        ["closed-unseen", "finished", true],
      ],
    );
  } finally {
    replica.stop();
  }
});

Deno.test("a crumb without metadata uses the session's own title, and its ID only as the last resort", () => {
  const project = { sidecarId: "local", directory: "/project" };
  const task: TaskRecord = {
    id: "t",
    directory: project.directory,
    name: "Task",
    order: 0,
    sessions: ["indexed", "known", "unknown"],
  };
  const replica = createEntityStateStore({ read: () => undefined });
  try {
    const navigation = createTaskNavigation(() => task, undefined, {
      entry: (_, id) => id === "indexed" ? { title: "Indexed" } : undefined,
      title: (_, id) => id === "unknown" ? undefined : "Own title",
      entities: () => replica,
      opened: () => new Map(task.sessions.map((id) => [id, {}])),
    });
    navigation.accept({
      ...project,
      kind: "task",
      taskID: task.id,
      member: "known",
    });
    assertEquals(
      navigation.current([trailCrumb("known")]).crumbs
        .map(({ key, title }) => [key, title]),
      [["indexed", "Indexed"], ["known", "Own title"], ["unknown", "unknown"]],
    );
  } finally {
    replica.stop();
  }
});

Deno.test("project tabs name an unindexed session from its own record", () => {
  const tabs = createTabs(
    () => Promise.reject(new Error("No promotion")),
    undefined,
    {
      input: () => ({
        directory: "/project",
        entries: [],
        inbox: {
          projects: [],
          tasks: [],
          seen: {},
          finishes: {},
          pathTemplates: [],
        },
      }),
      session: () => Promise.reject(new Error("No read")),
      title: (id) => id === "known" ? "Own title" : undefined,
    },
  );
  try {
    assertEquals(tabs.sessionTitle("known"), "Own title");
    assertEquals(tabs.sessionTitle("unknown"), "unknown");
  } finally {
    tabs.stop();
  }
});

Deno.test("resolveActiveTaskPath keeps the accepted task route session when activePath is empty", () => {
  const opened = new Map([["source", {}]]);
  assertEquals(
    resolveActiveTaskPath({
      activePath: [],
      routeID: "fork-1",
      opened,
      hasTask: true,
      parentOf: () => undefined,
    }),
    [{
      id: "fork-1",
      kind: "member",
      helper: false,
      depth: 0,
      status: "none",
    }],
  );
  assertEquals(
    resolveActiveTaskPath({
      activePath: [],
      routeID: "helper-1",
      opened,
      hasTask: true,
      parentOf: (id) => id === "helper-1" ? "source" : undefined,
    }),
    [
      {
        id: "source",
        kind: "member",
        helper: false,
        depth: 0,
        status: "none",
      },
      {
        id: "helper-1",
        kind: "helper",
        helper: true,
        depth: 1,
        status: "none",
      },
    ],
  );
  assertEquals(
    resolveActiveTaskPath({
      activePath: [trailCrumb("fork-1")],
      routeID: "fork-1",
      opened,
      hasTask: true,
      parentOf: () => undefined,
    }),
    [trailCrumb("fork-1")],
  );
  assertEquals(
    resolveActiveTaskPath({
      activePath: [],
      routeID: "external",
      opened,
      hasTask: false,
      parentOf: () => undefined,
    }),
    [],
  );
});

Deno.test("resolveTaskAnchors preserves an active route root even before TaskRecord.sessions catches up", () => {
  assertEquals(
    resolveTaskAnchors({
      taskSessions: ["source"],
      routeID: "fork-1",
    }),
    { activeRoot: "fork-1", anchors: ["source", "fork-1"] },
  );
  assertEquals(
    resolveTaskAnchors({
      taskSessions: ["source", "fork-1"],
      routeID: "fork-1",
    }),
    { activeRoot: "fork-1", anchors: ["source", "fork-1"] },
  );
  assertEquals(
    resolveTaskAnchors({
      taskSessions: ["source"],
      routeID: "helper-1",
      entryRootID: "source",
    }),
    { activeRoot: "source", anchors: ["source"] },
  );
  assertEquals(
    resolveTaskAnchors({
      taskSessions: ["source"],
      routeID: undefined,
    }),
    { activeRoot: undefined, anchors: ["source"] },
  );
});

Deno.test("forked session stays in the same task crumb strip before index or opened catches up and switches cleanly", () => {
  const project = { sidecarId: "local", directory: "/katana" };
  let task: TaskRecord = {
    id: "main",
    directory: project.directory,
    name: "main",
    order: 0,
    sessions: ["source"],
  };
  const opened = new Map([["source", { openedAt: 1 }]]);
  const indexed = new Map<string, { title: string; parentID?: string }>([
    ["source", { title: "PDF digest into topic markdown files" }],
  ]);
  const replica = createEntityStateStore({ read: () => undefined });
  try {
    const navigation = createTaskNavigation(() => task, undefined, {
      entry: (_, id) => indexed.get(id),
      title: (_, id) =>
        id === "fork-1"
          ? "PDF digest into topic markdown files (fork #1)"
          : undefined,
      entities: () => replica,
      opened: () => opened,
    });
    const home = { ...project, kind: "task" as const, taskID: task.id };

    // 1. Even before client task.sessions, index, or opened includes fork-1,
    //    fork-1 must appear immediately as the active clickable crumb in main.
    navigation.accept({ ...home, member: "fork-1" });
    const beforeSync = navigation.current([]);
    assertEquals(
      beforeSync.crumbs.map((c) => [c.key, c.title, c.current, c.required]),
      [
        ["source", "PDF digest into topic markdown files", false, false],
        [
          "fork-1",
          "PDF digest into topic markdown files (fork #1)",
          true,
          true,
        ],
      ],
    );
    assertEquals(beforeSync.selected, "fork-1");

    // 2. Once task.sessions includes fork-1 (still before index/opened arrive),
    //    fork-1 stays in the strip without duplication.
    task = { ...task, sessions: ["source", "fork-1"] };
    const afterTaskSync = navigation.current([]);
    assertEquals(
      afterTaskSync.crumbs.map((c) => [c.key, c.current, c.required]),
      [["source", false, false], ["fork-1", true, true]],
    );

    // 3. Once index + opened catch up, switching between source and fork-1
    //    keeps both sessions clickable in main's strip.
    indexed.set("fork-1", {
      title: "PDF digest into topic markdown files (fork #1)",
    });
    opened.set("fork-1", { openedAt: 2 });
    navigation.accept({ ...home, member: "source" });
    const onSource = navigation.current([trailCrumb("source")]);
    assertEquals(
      onSource.crumbs.map((c) => [c.key, c.current]),
      [["source", true], ["fork-1", false]],
    );
    navigation.accept({ ...home, member: "fork-1" });
    const backOnFork = navigation.current([trailCrumb("fork-1")]);
    assertEquals(
      backOnFork.crumbs.map((c) => [c.key, c.current]),
      [["source", false], ["fork-1", true]],
    );
  } finally {
    replica.stop();
  }
});

Deno.test("forked child session stays under its parent session in the task crumb strip without becoming a task root", () => {
  const project = { sidecarId: "local", directory: "/katana" };
  const task: TaskRecord = {
    id: "main",
    directory: project.directory,
    name: "main",
    order: 0,
    sessions: ["root"],
  };
  const opened = new Map([
    ["root", { openedAt: 1 }],
    ["child-1", { openedAt: 2 }],
  ]);
  const indexed = new Map<string, { title: string; parentID?: string }>([
    ["root", { title: "Root session" }],
    ["child-1", { title: "Child task", parentID: "root" }],
    ["child-fork", { title: "Child task (fork #1)", parentID: "root" }],
  ]);
  const replica = createEntityStateStore({ read: () => undefined });
  try {
    const navigation = createTaskNavigation(() => task, undefined, {
      entry: (_, id) => indexed.get(id),
      entities: () => replica,
      opened: () => opened,
    });
    const home = { ...project, kind: "task" as const, taskID: task.id };

    // Forked child stays anchored under "root" (never appended as a new root),
    // even before activePath or hierarchy metadata arrives.
    navigation.accept({ ...home, member: "child-fork" });
    const onFork = navigation.current([]);
    assertEquals(
      onFork.crumbs.map((c) => [
        c.key,
        c.childOfPrevious,
        c.current,
        c.required,
      ]),
      [
        ["root", false, false, true],
        ["child-fork", true, true, true],
        ["child-1", false, false, false],
      ],
    );
    assertEquals(onFork.selected, "root");

    // Once opened catches up, switching back to child-1 keeps both siblings under root.
    opened.set("child-fork", { openedAt: 3 });
    navigation.accept({ ...home, member: "child-1" });
    const onOriginalChild = navigation.current([
      trailCrumb("root", 0),
      trailCrumb("child-1", 1),
    ]);
    assertEquals(
      onOriginalChild.crumbs.map((c) => [c.key, c.childOfPrevious, c.current]),
      [
        ["root", false, false],
        ["child-1", true, true],
        ["child-fork", false, false],
      ],
    );
  } finally {
    replica.stop();
  }
});

Deno.test("2.471: resolveActiveTaskPath and createTaskNavigation synthesize offline discovered crumbs without changing project/omitted behavior", () => {
  const parents = new Map<string, string>([
    ["legacy-child", "legacy-root"],
  ]);
  const parentOf = (id: string) => parents.get(id);

  // Omitted or "project" locationKind preserves existing hasTask: false behavior (no synthetic crumb).
  assertEquals(
    resolveActiveTaskPath({
      activePath: [],
      routeID: "legacy-root",
      opened: new Map(),
      hasTask: false,
      parentOf,
    }),
    [],
  );
  assertEquals(
    resolveActiveTaskPath({
      activePath: [],
      routeID: "legacy-root",
      opened: new Map(),
      hasTask: false,
      locationKind: "project",
      parentOf,
    }),
    [],
  );

  // Discovered offline root builds [routeID].
  assertEquals(
    resolveActiveTaskPath({
      activePath: [],
      routeID: "legacy-root",
      opened: new Map(),
      hasTask: false,
      locationKind: "discovered",
      parentOf,
    }).map((c) => [c.id, c.depth, c.helper]),
    [["legacy-root", 0, false]],
  );

  // Discovered offline child builds [parent, routeID] without requiring opened marks.
  assertEquals(
    resolveActiveTaskPath({
      activePath: [],
      routeID: "legacy-child",
      opened: new Map(),
      hasTask: false,
      locationKind: "discovered",
      parentOf,
    }).map((c) => [c.id, c.depth, c.helper]),
    [
      ["legacy-root", 0, false],
      ["legacy-child", 1, true],
    ],
  );

  // End-to-end createTaskNavigation.current([]) in kind: "discovered" renders the legacy crumb with its record title.
  const project = { sidecarId: "local", directory: "/proj" };
  const replica = createEntityStateStore({ read: () => undefined });
  try {
    const navigation = createTaskNavigation(() => undefined, undefined, {
      entry: () => undefined,
      record: (_, id) =>
        id === "legacy-root"
          ? { title: "Legacy Root Title", directory: "/proj" }
          : id === "legacy-child"
          ? {
            title: "Legacy Helper Title",
            parentID: "legacy-root",
            directory: "/proj",
          }
          : undefined,
      entities: () => replica,
      opened: () => new Map(),
    });
    navigation.accept({
      ...project,
      kind: "discovered",
      member: "legacy-child",
    });
    const view = navigation.current([]);
    assertEquals(
      view.crumbs.map((c) => [c.key, c.title, c.current, c.childOfPrevious]),
      [
        ["legacy-root", "Legacy Root Title", false, false],
        ["legacy-child", "Legacy Helper Title", true, true],
      ],
    );
  } finally {
    replica.stop();
  }
});
