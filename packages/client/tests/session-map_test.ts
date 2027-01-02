// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  createDisclosures,
  createEntityStateStore,
  createSessionMapPreferences,
  openSessionMapSession,
  projectSessionMap,
  sessionMapDisclosure,
  sessionMapFace,
  sessionMapFilterCounts,
  sessionMapRows,
  type SessionMapSession,
  sessionTreeView,
  taskHomeOutcome,
  taskMapReadout,
  taskMapRows,
} from "@otk/client";
import { projectSessionHierarchy, type TaskRecord } from "@otk/protocol";
import { presentedEntity } from "../entity-state.ts";
import { collectSessionMapInputs, sessionMapClosed } from "../tabs.ts";

const task: TaskRecord = {
  id: "feats",
  name: "feats",
  directory: "/project",
  order: 0,
  sessions: ["archived", "closed", "retired"],
};
function sessions(): SessionMapSession[] {
  const rows = [
    { id: "archived", title: "Archived root", archived: true },
    { id: "closed", title: "Closed root", opened: false },
    { id: "retired", title: "Retired root", deleted: true },
    { id: "helper", title: "Helper", parentID: "closed" },
    { id: "loose", title: "Opened outside OTK", opened: true },
    { id: "found", title: "Discovered root" },
    { id: "found-helper", title: "Discovered helper", parentID: "found" },
  ].map((row) => ({ ...row, directory: "/project", timeCreated: 1 }));
  const hierarchy = projectSessionHierarchy(rows, [task]);
  return rows.map((row) => ({ ...row, hierarchy: hierarchy.get(row.id) }));
}

Deno.test("project Session Map partitions opened tasks, taskless opened sessions and discovered families without duplicates", () => {
  const rows = sessions().map((session) =>
    session.id === "closed" || session.id === "helper"
      ? { ...session, opened: true }
      : session
  );
  const other = { ...task, id: "other", directory: "/other", sessions: [] };
  const map = projectSessionMap(
    { directory: "/project" },
    [other, task],
    rows,
    { showClosed: false, showSubsessions: true },
  );
  assertEquals(
    map.openedTasks.map(({ task, sessions }) => [
      task.id,
      sessions.map((s) => s.id),
    ]),
    [
      ["feats", ["closed", "helper"]],
    ],
  );
  assertEquals(map.tasklessOpened.map((s) => s.id), ["loose"]);
  assertEquals(map.discovered.map((s) => s.id), ["found", "found-helper"]);
  const projected = sessionMapRows({ directory: "/project" }, map);
  assertEquals(
    projected.filter((row) => row.kind === "session").map((
      row,
    ) => [row.id, row.title, row.depth]),
    [
      ["closed", "Closed root", 0],
      ["helper", "Helper", 1],
      ["loose", "Opened outside OTK", 0],
      ["found", "Discovered root", 0],
      ["found-helper", "Discovered helper", 1],
    ],
  );
  assertEquals(
    projected.filter((row) => row.kind === "heading").map((row) => row.title),
    [
      "Opened tasks",
      "feats",
      "Opened sessions",
      "Discovered",
    ],
  );
  const discoveredHeading = projected.find((row) =>
    row.key === "heading:discovered"
  );
  assertEquals(
    discoveredHeading?.kind === "heading" ? discoveredHeading.count : undefined,
    1,
  );
});

Deno.test("Map offers share honest opened, closed and archived faces", () => {
  assertEquals(sessionMapFace({ archived: true, opened: false }), {
    status: "Archived",
    action: "Reopen",
  });
  assertEquals(sessionMapFace({ opened: true }), {
    status: "",
    action: "Open",
  });
  assertEquals(sessionMapFace({ opened: false }), {
    status: "Closed",
    action: "Reopen",
  });
});

Deno.test("active attention is never hidden under Closed, including archived roots", () => {
  for (const archived of [false, true]) {
    assertEquals(
      sessionMapClosed({ archived, opened: false, active: true }),
      false,
    );
  }
  assertEquals(
    sessionMapFace({ archived: true, opened: false, active: true }),
    {
      status: "Archived",
      action: "Reopen",
    },
  );
});

Deno.test("collectSessionMapInputs owns deduplicated cross-checkout tasks, rows, records and lookup", () => {
  const childTask = {
    ...task,
    id: "child",
    directory: "/child",
    sessions: ["opened"],
  };
  const listed = [{
    id: "opened",
    directory: "/child",
    title: "Listed",
    timeCreated: 1,
  }];
  const hierarchy = projectSessionHierarchy(listed, [childTask]);
  const roots = [
    {
      id: "live-title",
      directory: "/child",
      title: "Live",
      timeCreated: 4,
      timeUpdated: 5,
    },
    {
      id: "empty-title",
      directory: "/child",
      title: "",
      timeCreated: 6,
      timeUpdated: 7,
    },
  ];
  const input = collectSessionMapInputs({
    directory: "/project",
    directories: ["/project", "/child", "/child"],
    tasks: [childTask, childTask],
    listed: listed.map((session) => ({
      ...session,
      hierarchy: hierarchy.get(session.id),
    })),
    entries: listed.map((session) => ({
      ...session,
      title: "Indexed",
      hierarchy: hierarchy.get(session.id),
    })),
    discoveredRoots: new Map(roots.map((root) => [root.id, root])),
    opened: new Set(["opened"]),
    sessionRecord: () => ({ title: "Cached", archived: true }),
    isActive: (id) => id !== "opened",
  });
  assertEquals(input.tasks, [childTask]);
  assertEquals(input.project.directories, ["/project", "/child"]);
  assertEquals(input.sessions.length, 3);
  assertEquals([...input.sessionsByID.values()], input.sessions);
  assertEquals(input.sessionsByID.get("opened")?.opened, true);
  assertEquals(input.sessionsByID.get("opened")?.title, "Indexed");
  assertEquals(input.sessionsByID.get("live-title")?.title, "Live");
  assertEquals(input.sessionsByID.get("empty-title")?.title, "Cached");
  for (const id of ["live-title", "empty-title"]) {
    assertEquals(input.sessionsByID.get(id)?.archived, true);
    assertEquals(input.sessionsByID.get(id)?.active, true);
  }
  const map = projectSessionMap(input.project, input.tasks, input.sessions);
  assertEquals(map.openedTasks[0].task.id, "child");
  assertEquals(map.discovered.map((s) => s.id), ["live-title", "empty-title"]);
  assertEquals(
    sessionMapRows(input.project, map).filter((r) => r.kind === "session").map((
      r,
    ) => r.id),
    ["opened", "live-title", "empty-title"],
  );
});

Deno.test("failed Task Map retries the same catalog read", async () => {
  let retries = 0;
  const outcome = taskHomeOutcome(task, [], {
    tag: "failed",
    cause: { kind: "error", text: "Unavailable" },
  });
  const read = taskMapReadout(outcome, "", () => {
    retries++;
    return Promise.resolve();
  });
  if (read.tag !== "failed") throw new Error("Expected failed read");
  assertEquals(read.cause.action?.label, "Retry");
  await read.cause.action?.run();
  assertEquals(retries, 1);
});

Deno.test("Session Map omits empty task bands and searches helpers only when enabled", () => {
  const input = { directory: "/project" };
  const map = projectSessionMap(input, [task], sessions());
  const rows = sessionMapRows({ directory: "/project" }, map);
  assertEquals(
    rows.some((row) => row.kind === "heading" && row.group === "feats"),
    false,
  );
  assertEquals(sessionMapRows(input, map, "Discovered helper"), []);
  const found = sessionMapRows(
    input,
    projectSessionMap(input, [task], sessions(), {
      showClosed: false,
      showSubsessions: true,
    }),
    "Discovered helper",
  );
  assertEquals(
    found.filter((row) => row.kind === "session").map((row) => row.id),
    ["found", "found-helper"],
  );
});

Deno.test("all-closed feats task retains branch context but offers only roots by default", () => {
  const rows = sessions();
  const before = structuredClone(rows);
  const outcome = taskHomeOutcome(task, [], { tag: "ready", value: rows });
  assertEquals(outcome.kind, "map");
  if (outcome.kind !== "map") throw new Error("Expected task map");
  assertEquals(outcome.sessions.value?.map((s) => [s.id, !!s.archived]), [
    ["archived", true],
    ["closed", false],
    ["helper", false],
  ]);
  assertEquals(taskMapReadout(outcome).tag, "ready");
  assertEquals(
    taskMapReadout(outcome).value?.filter((row) => row.kind === "session")
      .every((row) => row.taskTitle === undefined),
    true,
  );
  assertEquals(
    taskMapRows(task, outcome.sessions.value ?? [], "Archived", {
      showClosed: true,
      showSubsessions: false,
    }).filter((row) => row.kind === "session").map((row) => row.key),
    ["archived"],
  );
  assertEquals(taskMapReadout(outcome, "missing").tag, "empty");
  assertEquals(rows, before);
});

Deno.test("map visibility counts exact history and eligible descendants before search", () => {
  const project = { directory: "/project" };
  const input = sessions();
  const defaults = sessionMapFilterCounts(project, [task], input);
  assertEquals(defaults.closedCount, 2);
  assertEquals(defaults.subsessionCount, 1);
  assertEquals([...defaults.hiddenSubCounts], [["found", 1]]);
  const map = projectSessionMap(project, [task], input);
  const projected = sessionMapRows(project, map);
  assertEquals(
    projected.filter((row) => row.kind === "session").map((
      row,
    ) => [row.id, row.hiddenSubs]),
    [
      ["loose", undefined],
      ["found", 1],
    ],
  );
  assertEquals(
    projected.filter((row) => row.role === "section").map((
      row,
    ) => [row.title, row.kind === "heading" && row.count]),
    [
      ["Opened sessions", 1],
      ["Discovered", 1],
    ],
  );
  assertEquals(sessionMapRows(project, map, "missing"), []);
  assertEquals(map.filterCounts, defaults);
  const all = projectSessionMap(project, [task], input, {
    showClosed: true,
    showSubsessions: true,
  });
  assertEquals(all.filterCounts.closedCount, 2);
  assertEquals(all.filterCounts.subsessionCount, 2);
  assertEquals([...all.filterCounts.hiddenSubCounts], []);
  const history = sessionMapRows(project, all).filter((row) =>
    row.group === "map-history"
  );
  assertEquals(
    history.filter((row) => row.kind === "session").map((
      row,
    ) => [row.id, row.taskTitle, row.depth]),
    [
      ["archived", "feats", 0],
      ["closed", "feats", 0],
      ["helper", "feats", 1],
    ],
  );
  assertEquals(history[0].kind === "heading" && history[0].count, 2);
});

Deno.test("Closed hides entire branches even when helpers are opened; active discoveries keep Open", () => {
  const input = sessions().map((row) =>
    row.id === "helper" ? { ...row, opened: true } : row
  );
  input.push({
    id: "unassigned-closed",
    directory: "/project",
    title: "Closed discovery",
    timeCreated: 1,
    opened: false,
  });
  input.push({
    id: "unassigned-child",
    directory: "/project",
    title: "Closed helper",
    timeCreated: 1,
    parentID: "unassigned-closed",
  });
  input.push({
    id: "working",
    directory: "/project",
    title: "Working discovery",
    timeCreated: 1,
    opened: false,
    active: true,
  });
  const hierarchy = projectSessionHierarchy(input, [task]);
  const data = input.map((row) => ({
    ...row,
    hierarchy: hierarchy.get(row.id),
  }));
  const project = { directory: "/project" };
  const map = projectSessionMap(project, [task], data, {
    showClosed: false,
    showSubsessions: true,
  });
  assertEquals(map.filterCounts.closedCount, 3);
  assertEquals(map.filterCounts.subsessionCount, 1);
  assertEquals(sessionMapRows(project, map, "Closed helper"), []);
  assertEquals(sessionMapFace(data.find((row) => row.id === "working")), {
    status: "",
    action: "Open",
  });
  const history = projectSessionMap(project, [task], data, {
    showClosed: true,
    showSubsessions: true,
  });
  assertEquals(
    sessionMapRows(project, history, "Closed helper").filter((row) =>
      row.kind === "session"
    ).map((row) => row.id),
    ["unassigned-closed", "unassigned-child"],
  );
});

Deno.test("map preferences isolate scope and auto-history ends on the first opened root without losing explicit choices", () => {
  const prefs = createSessionMapPreferences();
  const project = prefs.filters("project");
  assertEquals(project, { showClosed: false, showSubsessions: false });
  const task = prefs.filters("feats", true, 4);
  assertEquals(task, { showClosed: true, showSubsessions: false });
  prefs.toggle("feats", "showClosed", task);
  assertEquals(prefs.filters("feats", true, 4).showClosed, false);
  prefs.toggle("project", "showSubsessions", project);
  assertEquals(prefs.filters("project"), {
    showClosed: false,
    showSubsessions: true,
  });
  assertEquals(prefs.filters("feats", true, 4), {
    showClosed: false,
    showSubsessions: false,
  });
  assertEquals(prefs.filters("untouched", true, 4).showClosed, true);
  assertEquals(prefs.filters("untouched", false, 4).showClosed, false);
  assertEquals(prefs.filters("empty", true, 0).showClosed, false);
});

Deno.test("map search expansion borrows the disclosure owner and restores the saved fold without writing it", async () => {
  const owner = createDisclosures({});
  const saved = owner.bind("taskHeading", { scope: "local", id: "feats" });
  await saved.set(false);
  let query = "";
  const shown = sessionMapDisclosure(saved, () => !!query);
  assertEquals(shown.open(), false);
  query = "helper";
  assertEquals(shown.open(), true);
  await shown.set(false);
  assertEquals(saved.open(), false);
  query = "";
  assertEquals(shown.open(), false);
  await shown.set(true);
  assertEquals(saved.open(), true);
  assertEquals(shown.open(), true);
});

Deno.test("map roles keep sections static, tasks foldable and helper depth separate from section totals", () => {
  const data = sessions().map((row) =>
    row.id === "closed" ? { ...row, opened: true } : row
  );
  const rows = sessionMapRows(
    { directory: "/project" },
    projectSessionMap({ directory: "/project" }, [task], data, {
      showClosed: false,
      showSubsessions: true,
    }),
  );
  const scope = { sidecarId: "local", directory: "/project" };
  const folded = sessionTreeView(rows, scope, () => false);
  assertEquals(folded.filter((item) => item.row.role === "section").length, 3);
  assertEquals(folded.some((item) => item.key === "closed"), false);
  const expanded = sessionTreeView(rows, scope, () => true);
  assertEquals(expanded.find((item) => item.key === "closed")?.depth, 2);
  assertEquals(expanded.find((item) => item.key === "helper")?.depth, 3);
  assertEquals(expanded.find((item) => item.key === "found")?.depth, 1);
  assertEquals(expanded.find((item) => item.key === "closed")?.path.length, 1);
  assertEquals(expanded.find((item) => item.key === "helper")?.path.length, 2);
  assertEquals(expanded.find((item) => item.key === "found")?.path.length, 0);
  assertEquals(
    rows.filter((row) => row.role === "section").map((row) =>
      row.kind === "heading" && row.count
    ),
    [1, 1, 1],
  );
  const taskSearch = sessionMapRows(
    { directory: "/project" },
    projectSessionMap({ directory: "/project" }, [task], data),
    "feats",
  );
  assertEquals(
    taskSearch.filter((row) => row.kind === "session").map((row) => row.id),
    ["closed"],
  );
});

Deno.test("task home distinguishes unselected, opened member, loading, failed and genuinely empty", () => {
  assertEquals(taskHomeOutcome(undefined, [], { tag: "unsupported" }), {
    kind: "unselected",
  });
  assertEquals(
    taskHomeOutcome(task, [{ id: "closed" }], { tag: "first-loading" }),
    { kind: "member", sessionID: "closed" },
  );
  const loading = taskHomeOutcome(task, [], { tag: "first-loading" });
  assertEquals(loading.kind === "map" && loading.sessions.tag, "loading");
  assertEquals(loading.kind === "map" && loading.empty, false);
  const failed = taskHomeOutcome(task, [], {
    tag: "failed",
    cause: { kind: "error", text: "No connection" },
  });
  assertEquals(taskMapReadout(failed).tag, "failed");
  const empty = taskHomeOutcome({ ...task, sessions: [] }, [], {
    tag: "ready",
    value: [],
  });
  assertEquals(taskMapReadout(empty), { tag: "empty", value: [] });
  assertEquals(empty.kind === "map" && empty.empty, true);
  assertEquals(taskMapReadout({ kind: "unselected" }), { tag: "loading" });
});

Deno.test("task map borrows current opened marks so automatic history stops after reopening", () => {
  const home = taskHomeOutcome(
    task,
    [],
    { tag: "ready", value: sessions() },
    new Map([["closed", {}]]),
  );
  if (home.kind !== "map") throw new Error("Expected map");
  assertEquals(
    home.sessions.value?.find((row) => row.id === "closed")?.opened,
    true,
  );
  const counts = sessionMapFilterCounts(
    { directory: "/project" },
    [task],
    home.sessions.value ?? [],
  );
  assertEquals(counts.closedCount, 1);
  const prefs = createSessionMapPreferences();
  const empty = home.empty;
  assertEquals(
    prefs.filters("feats", empty, counts.closedCount).showClosed,
    false,
  );
  assertEquals(
    taskMapReadout(
      home,
      "",
      undefined,
      prefs.filters("feats", empty, counts.closedCount),
    ).value?.filter((row) => row.kind === "session").map((row) => row.id),
    ["closed"],
  );
});

for (const attention of ["working", "blocked", "finished"] as const) {
  Deno.test(`task map counts and rendered rows retain ${attention} roots across stale attention`, () => {
    const currentTask = { ...task, sessions: ["active", "idle"] };
    const listed = ["active", "idle"].map((id) => ({
      id,
      title: id,
      directory: task.directory,
      timeCreated: 1,
      active: false,
    }));
    const hierarchy = projectSessionHierarchy(listed, [currentTask]);
    const members = listed.map((row) => ({
      ...row,
      hierarchy: hierarchy.get(row.id),
    }));
    let state = attention as typeof attention | "none";
    const entities = createEntityStateStore({
      read: () => ({
        "session:active": presentedEntity("session", "active", state),
      }),
    });
    try {
      for (const stale of [false, true]) {
        entities.stale(stale);
        assertEquals(entities.isStale, stale);
        const home = taskHomeOutcome(
          currentTask,
          [],
          { tag: "ready", value: members },
          new Map(),
          entities,
        );
        if (home.kind !== "map") throw new Error("Expected task map");
        assertEquals(home.sessions.value?.map((row) => [row.id, row.active]), [
          ["active", true],
          ["idle", false],
        ]);
        assertEquals(
          sessionMapFilterCounts(
            currentTask,
            [currentTask],
            home.sessions.value ?? [],
          ).closedCount,
          1,
        );
        assertEquals(
          taskMapReadout(home, "", undefined, {
            showClosed: false,
            showSubsessions: false,
          })
            .value?.filter((row) => row.kind === "session").map((row) =>
              row.id
            ),
          ["active"],
        );
        assertEquals(sessionMapFace(home.sessions.value?.[0]), {
          status: "",
          action: "Open",
        });
      }
      state = "none";
      entities.stale(false);
      const settled = taskHomeOutcome(
        currentTask,
        [],
        { tag: "ready", value: members },
        new Map(),
        entities,
      );
      assertEquals(
        taskMapReadout(settled, "", undefined, {
          showClosed: false,
          showSubsessions: false,
        })
          .value?.filter((row) => row.kind === "session"),
        [],
      );
    } finally {
      entities.stop();
    }
  });
}

Deno.test("explicit Map Reopen unarchives only after accepted Open; closed Open and refusal never unarchive", async () => {
  const calls: string[] = [];
  const actions = {
    open: (id: string) => {
      calls.push(`open:${id}`);
      return Promise.resolve(true);
    },
    unarchive: (id: string) => {
      calls.push(`unarchive:${id}`);
      return Promise.resolve();
    },
  };
  assertEquals<unknown>(
    await openSessionMapSession({ id: "archived", archived: true }, actions),
    true,
  );
  assertEquals<unknown>(
    await openSessionMapSession({ id: "closed" }, actions),
    true,
  );
  for (const result of [false, undefined]) {
    assertEquals<unknown>(
      await openSessionMapSession({ id: "refused", archived: true }, {
        ...actions,
        open: () => Promise.resolve(result),
      }),
      false,
    );
  }
  assertEquals(calls, ["open:archived", "unarchive:archived", "open:closed"]);
});
