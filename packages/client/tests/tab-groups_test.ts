// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  InboxSnapshot,
  IndexEntry,
  SessionHierarchyNode,
  TaskRecord,
} from "@otk/protocol";
import { entityKey, projectSessionHierarchy } from "@otk/protocol";
import { presentedEntity } from "../entity-state.ts";
import {
  createTabs as canonicalTabs,
  publishedTaskGroups,
  taskBreadcrumbs,
} from "@otk/client";
import {
  createTabs,
  fixtureEntries,
  projected,
} from "./supervision-fixture.ts";

function projectTabGroups(
  rows: readonly IndexEntry[],
  tasks: readonly TaskRecord[],
  fixture: {
    hierarchy?: ReadonlyMap<string, SessionHierarchyNode>;
    directory?: string;
    directories?: readonly string[];
    mandatory?: ReadonlySet<string>;
    followParent?: boolean;
  } = {},
) {
  const scope = fixture.directories ??
    (fixture.directory ? [fixture.directory] : undefined);
  return publishedTaskGroups(
    rows,
    tasks.filter((task) => !scope || scope.includes(task.directory)),
    fixture.hierarchy ?? projectSessionHierarchy(rows, tasks),
  );
}

const entry = (
  id: string,
  parentID?: string,
  directory = "/p",
): IndexEntry => ({
  id,
  parentID,
  directory,
  projectID: "p",
  title: id,
  timeCreated: 1,
  timeUpdated: 1,
  archived: false,
  status: "idle",
  digest: { state: "digesting", revision: 0, turns: {} },
  attention: {
    permissions: 0,
    questions: 0,
    childPermissions: 0,
    childQuestions: 0,
  },
});
const task = (
  id: string,
  sessions: string[],
  directory = "/p",
): TaskRecord => ({
  id,
  sessions,
  directory,
  name: id,
  order: 0,
});
const inbox = (tasks: TaskRecord[] = []): InboxSnapshot => ({
  tasks,
  projects: [],
  seen: {},
  finishes: {},
  pathTemplates: [],
});
const model = () => createTabs(() => Promise.reject(Error("No promotion")));
const owned = (tabs: ReturnType<typeof model>, ids: string[]) =>
  Object.fromEntries(
    tabs.tabs().map((tab) => [
      tab.id,
      ids.filter((id) => tabs.belongsToTab(tab.id, id)),
    ]),
  );

Deno.test("tab groups row 1: sibling helpers share one human group and quiet viewing stays with its ancestor", () => {
  const rows = [entry("R"), entry("A", "R"), entry("B", "R"), entry("C", "R")];
  for (const row of rows.slice(0, 3)) row.status = "busy";
  const tabs = model();
  try {
    tabs.update({ directory: "/p", entries: rows, inbox: inbox() });
    assertEquals(owned(tabs, rows.map((row) => row.id)), {
      discovered: ["R", "A", "B", "C"],
    });
    for (const id of ["R", "A", "B"]) {
      tabs.observeSelection(id);
      assertEquals(tabs.state.selected, {
        kind: "discovered",
        sessionID: tabs.state.sessionID,
      });
      assertEquals(tabs.trail().task, "task:session/R");
      assertEquals(
        tabs.crumbs().filter((crumb) => !crumb.external).map((crumb) =>
          crumb.id
        ),
        id === "R" ? ["R"] : ["R", id],
      );
      assertEquals(
        tabs.crumbs().filter((crumb) => crumb.external).map((crumb) =>
          crumb.id
        ),
        [],
      );
    }
    tabs.observeSelection("C");
    assertEquals(tabs.state.selected, {
      kind: "discovered",
      sessionID: tabs.state.sessionID,
    });
    assertEquals(tabs.trail().task, "task:session/R");
    assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["R", "C"]);
    tabs.select({ kind: "discovered", sessionID: "R" });
    assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["R"]);
  } finally {
    tabs.stop();
  }
});

Deno.test("tab groups row 2: legacy child tasks cannot split human membership", () => {
  const rows = [entry("X"), entry("Y", "X")],
    tasks = [task("T1", ["X"]), task("T2", ["Y"])];
  rows[1].status = "busy";
  const tabs = model();
  try {
    tabs.update({ directory: "/p", entries: rows, inbox: inbox(tasks) });
    assertEquals(owned(tabs, ["X", "Y"]), { T1: ["X", "Y"] });
    tabs.observeSelection("X");
    assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["X"]);
    tabs.observeSelection("Y");
    // D103: closed ancestors remain part of the path, not the row.
    assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["Y"]);
    assertEquals(tabs.path().map((crumb) => [crumb.id, !!crumb.external]), [[
      "X",
      false,
    ], ["Y", false]]);
  } finally {
    tabs.stop();
  }
});

Deno.test("2.67 helper-only saved groups render no task tab", () => {
  const rows = [entry("R"), entry("H", "R")];
  const tabs = model();
  try {
    tabs.update({
      directory: "/p",
      entries: rows,
      inbox: inbox([task("helper-only", ["H"])]),
    });
    tabs.observeSelection("H");
    assertEquals(tabs.tabs().map((tab) => [tab.kind, tab.id]), [[
      "discovered",
      "discovered",
    ]]);
    assertEquals(tabs.tasks(), [task("helper-only", ["H"])]);
    assertEquals(tabs.taskFor("H"), undefined);
    assertEquals(tabs.state.selected, {
      kind: "discovered",
      sessionID: tabs.state.sessionID,
    });
    assertEquals(tabs.trail().task, "task:session/R");
    assertEquals(tabs.state.sessionID, "H");
  } finally {
    tabs.stop();
  }
});

Deno.test("tab groups row 3: metadata, reload, promotion, close and checkout toggles preserve the partition", async () => {
  const rows = [entry("R"), entry("A", "R"), entry("B", "R"), entry("C", "A")];
  for (const row of rows.slice(0, 3)) row.status = "busy";
  const meta = inbox();
  const tabs = createTabs((root) =>
    Promise.resolve(task("persisted", [root.id]))
  );
  const update = () =>
    tabs.update({ directory: "/p", entries: rows, inbox: meta });
  try {
    update();
    tabs.observeSelection("A");
    rows[1].title = "Updated A";
    update();
    assertEquals(tabs.state.selected, {
      kind: "discovered",
      sessionID: tabs.state.sessionID,
    });
    assertEquals(tabs.trail().task, "task:session/R");
    assertEquals(owned(tabs, rows.map((row) => row.id)), {
      discovered: ["R", "A", "B", "C"],
    });
    const fresh = model();
    fresh.update({ directory: "/p", entries: rows, inbox: meta });
    fresh.observeSelection("A");
    assertEquals(fresh.crumbs(), tabs.crumbs());
    fresh.stop();
    meta.tasks = [task("T", ["A"])];
    update();
    assertEquals(tabs.state.selected, {
      kind: "discovered",
      sessionID: tabs.state.sessionID,
    });
    assertEquals(tabs.trail().task, "task:session/R");
    assertEquals(owned(tabs, rows.map((row) => row.id)), {
      discovered: ["R", "A", "B", "C"],
    });
    meta.tasks = [];
    update();
    assertEquals(tabs.state.selected, {
      kind: "discovered",
      sessionID: tabs.state.sessionID,
    });
    assertEquals(tabs.trail().task, "task:session/R");
    assertEquals(owned(tabs, rows.map((row) => row.id)), {
      discovered: ["R", "A", "B", "C"],
    });
    const persisted = await tabs.pin("A");
    assertEquals(persisted, task("persisted", ["R"]));
    meta.tasks = [persisted];
    update();
    assertEquals(tabs.state.sessionID, "A");
    assertEquals(owned(tabs, rows.map((row) => row.id)), {
      persisted: ["R", "A", "B", "C"],
    });
    const closed: TaskRecord = { ...persisted, closed: true, closeRevision: 1 };
    meta.tasks = [closed];
    update();
    assertEquals(tabs.tabs(), []);
    assertEquals(tabs.taskFor("A"), closed);
    assertEquals(tabs.rememberedFor(persisted.id), undefined);
    const reloaded = model();
    reloaded.update({ directory: "/p", entries: rows, inbox: meta });
    assertEquals(reloaded.tabs(), []);
    assertEquals(reloaded.taskFor("A"), closed);
    meta.tasks = [{ ...persisted, closeRevision: 1, reopenSession: "A" }];
    reloaded.update({ directory: "/p", entries: rows, inbox: meta });
    assertEquals(reloaded.rememberedFor(persisted.id), undefined);
    reloaded.select({ kind: "task", id: persisted.id });
    assertEquals(reloaded.state.sessionID, undefined); // D103: reopen hint isn't Open.
    assertEquals(reloaded.tabs().map((row) => row.id), [persisted.id]);
    reloaded.stop();
    const parent = entry("P", undefined, "/other"), child = entry("L", "P");
    const foreign = [parent, child], saved = [task("foreign", ["P"], "/other")];
    for (const followParent of [false, true]) {
      for (const sparse of [false, true]) {
        const context = fixtureEntries(foreign, saved);
        const input = {
          directory: "/p",
          entries: [context[1]],
          context: sparse ? context.slice(1) : context,
          followParent,
          inbox: { ...inbox(saved), ...projected(foreign, inbox(saved)) },
        };
        tabs.update(input);
        tabs.observeSelection("L", true);
        assertEquals(tabs.state.selected, undefined);
        assertEquals(tabs.state.selected?.kind === "discovered", false);
        assertEquals(tabs.tabs(), []);
        tabs.update({ ...input, directory: "/other" });
        tabs.observeSelection("L", true);
        assertEquals(tabs.state.selected, {
          kind: "task",
          id: "foreign",
        });
        assertEquals(
          tabs.path().map((crumb) => [crumb.id, !!crumb.external]),
          sparse ? [["L", false]] : [["P", true], ["L", false]],
        );
        assertEquals(
          tabs.state.selected?.kind === "task" &&
            tabs.belongsToTab(tabs.state.selected.id, "L"),
          true,
        );
        assertEquals(tabs.belongsToTab("foreign", "P"), !sparse);
        assertEquals(tabs.state.sessionID, "L");
        assertEquals(tabs.entry("L")?.directory, "/p");
      }
    }
  } finally {
    tabs.stop();
  }
});

Deno.test("presentation partition never promotes cycles or missing parents and keeps rooted helpers exactly once with wire parity", () => {
  const rows = [
    entry("R"),
    entry("A", "R"),
    entry("B", "A"),
    entry("C", "B"),
    entry("orphan", "missing"),
    entry("U", "V"),
    entry("V", "U"),
  ];
  const saved = [task("parent", ["R"]), task("child", ["B"])];
  const mandatory = new Set(["A", "V", "orphan"]);
  let expected: unknown;
  for (const wire of [false, true]) {
    const hierarchy = projectSessionHierarchy(rows, saved);
    const result = projectTabGroups(rows, saved, {
      mandatory,
      hierarchy: wire ? hierarchy : undefined,
    });
    const all = result.groups.flatMap((group) => group.members);
    assertEquals(all.length, new Set(all).size);
    assertEquals(all.toSorted(), ["A", "B", "C", "R"]);
    for (const group of result.groups) {
      for (const id of group.members) {
        assertEquals(result.owners.get(id), group);
      }
    }
    const snapshot = result.groups.map((
      group,
    ) => [group.kind, group.id, group.members]);
    if (!wire) expected = snapshot;
    else assertEquals(snapshot, expected);
    assertEquals(result.owners.get("A")?.id, "parent");
    assertEquals(result.owners.get("C")?.id, "parent");
    assertEquals(result.owners.has("U"), false);
    assertEquals(result.owners.has("orphan"), false);
  }
});

Deno.test("task records and independently arriving wire verdicts never override one another", () => {
  const rows = [entry("R"), entry("A", "R"), entry("C", "A")];
  const saved = [task("T", ["R"])];
  const old = fixtureEntries(rows, []), assigned = fixtureEntries(rows, saved);
  for (const wireFirst of [false, true]) {
    const tabs = canonicalTabs(() => Promise.reject(Error("No promotion")));
    const update = (entries: IndexEntry[], records: TaskRecord[]) =>
      tabs.update({ directory: "/p", entries, inbox: inbox(records) });
    try {
      update(old, []);
      tabs.observeSelection("A");
      update(wireFirst ? assigned : old, wireFirst ? [] : saved);
      assertEquals(tabs.taskFor("A"), undefined);
      assertEquals(tabs.belongsToTab("T", "C"), false);
      assertEquals(tabs.state.sessionID, "A");
      assertEquals(
        tabs.state.selected,
        wireFirst
          ? undefined
          : { kind: "discovered", sessionID: tabs.state.sessionID },
      );
      update(assigned, saved);
      assertEquals(tabs.state.selected, { kind: "task", id: "T" });
      assertEquals(tabs.belongsToTab("T", "C"), true);
      assertEquals(tabs.tabs().map((tab) => tab.id), ["T"]);
      assertEquals(tabs.state.sessionID, "A");
      assertEquals(tabs.path().map((crumb) => [crumb.id, crumb.kind]), [
        ["R", "member"],
        ["A", "member"],
      ]);
      update(assigned, []);
      assertEquals(tabs.state.selected, undefined);
      assertEquals(tabs.state.selected?.kind === "discovered", false);
      assertEquals(tabs.state.sessionID, "A");
      assertEquals(tabs.tabs(), []);
      update(old, []);
      assertEquals(tabs.state.selected, { kind: "discovered", sessionID: "A" });
      tabs.observeSelection("A");
      assertEquals(tabs.state.selected, {
        kind: "discovered",
        sessionID: tabs.state.sessionID,
      });
      assertEquals(tabs.trail().task, "task:session/R");
      assertEquals(tabs.tabs().map((tab) => tab.id), []); // No aggregate was published by this fake wire.
      assertEquals(
        tabs.crumbs().filter((crumb) => crumb.kind === "member").map((crumb) =>
          crumb.id
        ),
        ["R", "A"],
      );
    } finally {
      tabs.stop();
    }
  }
});

for (
  const state of [
    "working",
    "needsYou",
    "finishedUnseen",
  ] as const
) {
  Deno.test(`human group rolls up helper ${state}, survives selection and retires only after departure`, () => {
    const rows = [entry("R"), entry("A", "R"), entry("C", "A")];
    const meta = inbox();
    meta.supervision = {
      A: {
        state,
        terminal: 1,
      },
    };
    const tabs = createTabs(() => Promise.reject(Error("No promotion")));
    const update = () =>
      tabs.update({ directory: "/p", entries: rows, inbox: meta });
    try {
      update();
      tabs.observeSelection("A");
      assertEquals(tabs.state.selected, {
        kind: "discovered",
        sessionID: tabs.state.sessionID,
      });
      assertEquals(tabs.trail().task, "task:session/R");
      const discovered = tabs.discovered()!;
      assertEquals(
        discovered.status,
        state === "needsYou"
          ? "blocked"
          : state === "finishedUnseen"
          ? "finished"
          : state,
      );
      assertEquals(tabs.belongsToTab("discovered", "C"), true);
      assertEquals(tabs.crumbs().map((crumb) => [crumb.id, crumb.kind]), [[
        "R",
        "member",
      ], ["A", "member"]]);
      meta.supervision = {};
      update();
      assertEquals(tabs.state.selected, {
        kind: "discovered",
        sessionID: tabs.state.sessionID,
      });
      assertEquals(tabs.trail().task, "task:session/R");
      tabs.observeSelection("R");
      assertEquals(tabs.tabs().map((tab) => tab.id), ["discovered"]);
      assertEquals(tabs.belongsToTab("discovered", "A"), true);
      assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["R"]);
    } finally {
      tabs.stop();
    }
  });
}

Deno.test("D103: task defaults in the owning checkout prefer only open destinations", () => {
  const rows = [
    entry("P", undefined, "/other"),
    entry("L1", "P"),
    entry("L2", "P"),
  ];
  for (const sessions of [["P"], ["P", "L2"]]) {
    const saved = [task("foreign", sessions, "/other")];
    for (const followParent of [false, true]) {
      const context = fixtureEntries(rows, saved);
      const tabs = canonicalTabs(() => Promise.reject(Error("No promotion")));
      const open = (...ids: string[]) =>
        Object.fromEntries(ids.map((id) => [
          entityKey("session", id),
          { ...presentedEntity("session", id, "none"), opened: true as const },
        ]));
      const update = (
        directory: string,
        remaining = context.slice(1),
        records = saved,
      ) =>
        tabs.update({
          directory,
          entries: remaining,
          context: [context[0], ...remaining],
          followParent,
          inbox: { ...inbox(records), entities: open("P", "L1", "L2") },
        });
      try {
        update("/p");
        tabs.observeSelection("L1", true);
        assertEquals(tabs.sessionFor("foreign"), undefined);
        assertEquals(tabs.tabs(), []);
        assertEquals(tabs.state.selected?.kind === "discovered", false);
        update("/other");
        assertEquals(tabs.sessionFor("foreign"), "P");
        tabs.select({ kind: "task", id: "foreign" });
        assertEquals(tabs.state.sessionID, "P");
        assertEquals(owned(tabs, ["P", "L1", "L2"]), {
          foreign: ["P", "L1", "L2"],
        });
        tabs.observeSelection("L1");
        assertEquals(tabs.sessionFor("foreign"), "L1");
        assertEquals(tabs.entry("L1")?.directory, "/p");
        update("/other", [context[2]]);
        assertEquals(tabs.sessionFor("foreign"), "P");
        update("/other", [context[2]], [{ ...saved[0], reopenSession: "L2" }]);
        assertEquals(tabs.sessionFor("foreign"), "L2");
        tabs.select({ kind: "task", id: "foreign" });
        assertEquals(tabs.state.sessionID, "L2");
        assertEquals(tabs.state.selected?.kind === "discovered", false);
      } finally {
        tabs.stop();
      }
    }
  }
});

Deno.test("sparse publication cannot manufacture ownership or phantoms", () => {
  const rows = [entry("C", "P")];
  const hierarchy = new Map();
  const orphan = projectTabGroups(rows, [], { hierarchy });
  assertEquals(orphan.owners.get("C"), undefined);
  assertEquals(orphan.owners.has("P"), false);
  assertEquals(orphan.groups, []);
  const reserved = projectTabGroups(rows, [task("T", ["P"])], { hierarchy });
  assertEquals(reserved.owners.get("C"), undefined);
  assertEquals(reserved.groups.map((group) => group.members), [[]]);
  assertEquals(
    reserved.groups.map(({ roots, launchable }) => [roots, launchable]),
    [[[], true]],
  );
});

Deno.test("explicit helper tasks cannot cut a cross-checkout subtree out of its human root's tab", () => {
  const rows = [
    entry("R"),
    entry("H", "R", "/other"),
    entry("G", "H", "/third"),
  ];
  const root = task("root", ["R"]);
  const conflict = task("conflict", ["H"], "/other");
  const saved = [conflict, root];
  const wire = projectSessionHierarchy(rows, saved, { followParent: true });
  const sparse = new Map(wire);
  sparse.delete("R");
  for (
    const [catalog, hierarchy] of [[rows, undefined], [rows, wire], [
      rows.slice(1),
      sparse,
    ]] as const
  ) {
    const groups = projectTabGroups(catalog, saved, {
      directory: "/p",
      followParent: true,
      hierarchy,
    });
    assertEquals(groups.groups.map((group) => [group.id, group.members]), [
      ["root", catalog.map((row) => row.id)],
    ]);
    assertEquals(groups.owners.get("H")?.id, "root");
    assertEquals(groups.owners.get("G")?.id, "root");
  }
  const tabs = model();
  try {
    tabs.update({
      directory: "/p",
      entries: [rows[0]],
      context: rows,
      followParent: true,
      inbox: inbox(saved),
    });
    tabs.select({ kind: "task", id: "root" });
    assertEquals(tabs.belongsToTab("root", "H"), true);
  } finally {
    tabs.stop();
  }
});

Deno.test("a persisted root anchor alone is not proof that a missing node is a parent", () => {
  const rows = [entry("C", "P")];
  for (const directory of [undefined, "/p"]) {
    const saved = [task("T", ["P"])];
    const nodes = projectSessionHierarchy(rows, saved);
    for (const hierarchy of [undefined, new Map(), nodes]) {
      const result = projectTabGroups(rows, saved, { directory, hierarchy });
      assertEquals(result.owners.get("C"), undefined);
      assertEquals(result.groups.map((group) => group.members), [[]]);
    }
    const foreign = [task("foreign", ["P"], "/other")];
    for (
      const hierarchy of [
        undefined,
        new Map(),
        projectSessionHierarchy(rows, foreign),
      ]
    ) {
      const result = projectTabGroups(rows, foreign, { directory, hierarchy });
      assertEquals(result.owners.get("C"), undefined);
    }
  }
  const catalog = [entry("P", undefined, "/other"), ...rows];
  assertEquals(
    projectTabGroups(catalog, [], { hierarchy: new Map() }).owners.get("C")?.id,
    undefined,
  );
  const nested = projectTabGroups(rows, [task("nested", ["P"], "/p/src")], {
    directory: "/p",
    directories: ["/p", "/p/src"],
  });
  assertEquals(nested.owners.get("C"), undefined);
});

Deno.test("review: hierarchy-only mandatory membership cannot invent trail activity", () => {
  const rows = [entry("R"), entry("C", "R")], saved = [task("T", ["R"])];
  const nodes = projectSessionHierarchy(rows, saved, {
    mandatory: (id) => id === "C",
  });
  const context = rows.map((row) => ({ ...row, hierarchy: nodes.get(row.id) }));
  const meta = inbox(saved);
  const tabs = canonicalTabs(() => Promise.reject(Error("No promotion")));
  try {
    tabs.update({ directory: "/p", entries: context, inbox: meta });
    tabs.observeSelection("R");
    assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["R"]);
    for (
      const [entries, projection] of [[context, undefined], [
        rows,
        nodes,
      ], [
        [rows[0], context[1]],
        new Map([["R", nodes.get("R")!]]),
      ], [
        [context[0], rows[1]],
        new Map([["C", nodes.get("C")!]]),
      ]] as const
    ) {
      assertEquals(
        taskBreadcrumbs(
          saved[0],
          entries,
          saved,
          undefined,
          meta,
          false,
          projection,
        ),
        tabs.crumbs(),
      );
    }
    const mismatched = [context[0], {
      ...context[1],
      hierarchy: { ...context[1].hierarchy!, followParent: true },
    }];
    tabs.update({ directory: "/p", entries: mismatched, inbox: meta });
    assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["R"]);
    assertEquals(
      taskBreadcrumbs(saved[0], mismatched, saved, undefined, meta),
      tabs.crumbs(),
    );
    const sparse = [rows[0], context[1]];
    tabs.update({ directory: "/p", entries: sparse, inbox: meta });
    tabs.select({ kind: "task", id: "T" });
    assertEquals(tabs.state.sessionID, undefined);
    assertEquals(tabs.crumbs(), []);
    assertEquals(taskBreadcrumbs(saved[0], sparse, saved, undefined, meta), []);
    assertEquals(tabs.taskFor("R"), undefined);
    tabs.observeSelection("C");
    assertEquals(
      tabs.path().map((crumb) => [crumb.id, crumb.kind, crumb.status]),
      [["R", "ancestor", "none"], ["C", "member", "none"]],
    );
    assertEquals(tabs.tabs().map((tab) => tab.status), ["none"]);
    tabs.update({
      directory: "/p",
      entries: context,
      inbox: {
        ...meta,
        entities: {
          "session:C": {
            kind: "session",
            id: "C",
            state: "working",
            previous: "none",
            counts: { working: 1, blocked: 0, finished: 0, unseen: 0 },
          },
        },
      },
    });
    assertEquals(tabs.path().map((crumb) => [crumb.id, crumb.status]), [
      ["R", "none"],
      ["C", "working"],
    ]);
  } finally {
    tabs.stop();
  }
});

Deno.test("D67/D3: quiet selection and every known ancestor are real breadcrumbs", () => {
  const rows = [entry("R"), entry("Q", "R"), entry("C", "Q"), entry("S", "R")];
  const tabs = model();
  try {
    tabs.update({ directory: "/p", entries: rows, inbox: inbox() });
    tabs.observeSelection("C");
    assertEquals(tabs.belongsToTab("R", "Q"), true);
    assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["R", "Q", "C"]);
    assertEquals(tabs.path().map((crumb) => crumb.id), ["R", "Q", "C"]);
    tabs.select({ kind: "discovered", sessionID: "R" });
    assertEquals(tabs.crumbs().map((crumb) => crumb.id), ["R"]);
  } finally {
    tabs.stop();
  }
});
