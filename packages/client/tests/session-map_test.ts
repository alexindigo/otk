// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  openSessionMapSession,
  projectSessionMap,
  sessionMapFace,
  sessionMapRows,
  type SessionMapSession,
  taskHomeOutcome,
  taskMapReadout,
  taskMapRows,
} from "@otk/client";
import { projectSessionHierarchy, type TaskRecord } from "@otk/protocol";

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
    { id: "closed", title: "Closed root" },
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
  const map = projectSessionMap({ directory: "/project" }, [other, task], rows);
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
      "Opened tasks & their opened sessions",
      "feats",
      "Opened sessions (no task)",
      "Discovered / unassigned sessions",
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
    status: "Opened",
    action: "Open",
  });
  assertEquals(sessionMapFace({ opened: false }), {
    status: "Closed",
    action: "Open",
  });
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

Deno.test("Session Map search keeps ancestry and an empty opened task remains reachable", () => {
  const map = projectSessionMap({ directory: "/project" }, [task], sessions());
  const rows = sessionMapRows({ directory: "/project" }, map);
  assertEquals(
    rows.some((row) => row.kind === "heading" && row.group === "feats"),
    true,
  );
  const found = sessionMapRows(
    { directory: "/project" },
    map,
    "Discovered helper",
  );
  assertEquals(
    found.filter((row) => row.kind === "session").map((row) => row.id),
    ["found", "found-helper"],
  );
});

Deno.test("all-closed feats task lands on its root map, retaining archive flags and excluding helpers and retired copies", () => {
  const rows = sessions();
  const before = structuredClone(rows);
  const outcome = taskHomeOutcome(task, [], { tag: "ready", value: rows });
  assertEquals(outcome.kind, "map");
  if (outcome.kind !== "map") throw new Error("Expected task map");
  assertEquals(outcome.sessions.value?.map((s) => [s.id, !!s.archived]), [
    ["archived", true],
    ["closed", false],
  ]);
  assertEquals(taskMapReadout(outcome).tag, "ready");
  assertEquals(
    taskMapRows(task, outcome.sessions.value ?? [], "Archived").map((row) =>
      row.key
    ),
    ["archived"],
  );
  assertEquals(taskMapReadout(outcome, "missing").tag, "empty");
  assertEquals(rows, before);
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
  assertEquals(taskMapReadout({ kind: "unselected" }), { tag: "loading" });
});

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
