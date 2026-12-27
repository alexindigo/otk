// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createTabs } from "../tabs.ts";
import {
  createTaskNavigation,
  requiredTaskRootIDs,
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
      rows.map((item) => [item.key, item.family, item.link, item.current]);
    assertEquals(facts(view.crumbs), [
      ["root", "root", undefined, false],
      ["peer", "root", "child", false],
      ["helper", "root", "peer", false],
      ["other", "other", undefined, true],
    ]);
    const visible = view.visibleCrumbs(["root", "helper", "other"]);
    assertEquals(
      Object.is(visible, view.visibleCrumbs(["root", "helper", "other"])),
      true,
    );
    assertEquals(facts(visible), [
      ["root", "root", undefined, false],
      ["helper", "root", "child", false],
      ["other", "other", undefined, true],
    ]);
    assertEquals(facts(view.visibleCrumbs(["peer", "helper", "other"])), [
      ["peer", "root", undefined, false],
      ["helper", "root", "peer", false],
      ["other", "other", undefined, true],
    ]);
    const retained = view.crumbs[2];
    assertEquals(facts(view.visibleCrumbs(["helper"])), [[
      "helper",
      "root",
      undefined,
      false,
    ]]);
    assertEquals(view.visibleCrumbs([]), []);
    task = { ...task, sessions: ["other", "root"] };
    assertEquals(facts(navigation.current([trailCrumb("other")]).crumbs), [
      ["other", "other", undefined, true],
      ["root", "root", undefined, false],
      ["peer", "root", "child", false],
      ["helper", "root", "peer", false],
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
