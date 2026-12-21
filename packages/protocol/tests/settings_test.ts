// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  DEFAULT_HYDRATION_SETTINGS,
  encodeTaskCursor,
  hydrationSettingsFrom,
  isHydrationLimit,
  paginateTasks,
  parseHydrationLimit,
  parseTaskCursor,
  resolveHydrationSettings,
  type TaskRecord,
} from "@otk/protocol";

Deno.test("hydration settings validation and resolution enforce 1..500 whole numbers", () => {
  assertEquals(DEFAULT_HYDRATION_SETTINGS, {
    recentSessionsPerProject: 10,
    tasksPageSize: 50,
  });
  for (const valid of [1, 10, 50, 500]) {
    assertEquals(isHydrationLimit(valid), true);
    assertEquals(parseHydrationLimit(String(valid)), valid);
  }
  for (const invalid of [0, -1, 501, 1.5, NaN, Infinity, "10", null]) {
    assertEquals(isHydrationLimit(invalid), false);
  }
  for (const raw of ["", "0", "-5", "501", "10.5", "abc"]) {
    assertEquals(parseHydrationLimit(raw), null);
  }
  assertEquals(
    hydrationSettingsFrom({ recentSessionsPerProject: 25, tasksPageSize: 100 }),
    { recentSessionsPerProject: 25, tasksPageSize: 100 },
  );
  assertThrows(() =>
    hydrationSettingsFrom({ recentSessionsPerProject: 0, tasksPageSize: 50 })
  );
  assertThrows(() =>
    hydrationSettingsFrom({ recentSessionsPerProject: 10, tasksPageSize: 501 })
  );
  assertEquals(
    resolveHydrationSettings(
      { recentSessionsPerProject: 20, tasksPageSize: 80 },
      {
        hydrationRecentSessionsPerProject: "default",
        hydrationTasksPageSize: 30,
      },
    ),
    { recentSessionsPerProject: 20, tasksPageSize: 30 },
  );
});

Deno.test("task cursor encoding and pagination stay deterministic even if cursor row disappears", () => {
  const tasks: TaskRecord[] = [
    { id: "a", directory: "/p", name: "A", order: 0, sessions: [] },
    { id: "b", directory: "/p", name: "B", order: 1, sessions: [] },
    { id: "c", directory: "/p", name: "C", order: 1, sessions: [] },
    { id: "d", directory: "/p", name: "D", order: 2, sessions: [] },
  ];
  assertEquals(parseTaskCursor(encodeTaskCursor(tasks[1])), {
    order: 1,
    id: "b",
  });
  for (const bad of ["", ":a", "1:", "-1:a", "abc:a"]) {
    assertEquals(parseTaskCursor(bad), null);
  }
  const first = paginateTasks(tasks, undefined, 2);
  assertEquals(first.map((t) => t.id), ["a", "b"]);
  const cursor = encodeTaskCursor(first.at(-1)!);
  const second = paginateTasks(tasks, cursor, 2);
  assertEquals(second.map((t) => t.id), ["c", "d"]);
  assertEquals(paginateTasks(tasks, encodeTaskCursor(second.at(-1)!), 2), []);

  // Deleting the cursor row does not break cursor advancement.
  const withoutB = tasks.filter((t) => t.id !== "b");
  assertEquals(
    paginateTasks(withoutB, cursor, 2).map((t) => t.id),
    ["c", "d"],
  );
  assertThrows(() => paginateTasks(tasks, "bad-cursor", 2));
});
