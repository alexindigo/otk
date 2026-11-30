// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createTaskNavigation } from "../task-navigation.ts";
import type { TaskRecord } from "@otk/protocol";

Deno.test("task navigation keeps both members after + and switching is selection only", () => {
  const project = { sidecarId: "local", directory: "/project" };
  let task: TaskRecord = {
    id: "editor",
    directory: "/project",
    name: "Editor",
    order: 0,
    sessions: ["old"],
  };
  const navigation = createTaskNavigation((_, id) =>
    id === task.id ? task : undefined
  );
  const home = { ...project, kind: "task" as const, taskID: task.id };
  navigation.accept(home);
  assertEquals(navigation.creation(), home);
  assertEquals(navigation.current().members, ["old"]);
  task = { ...task, sessions: ["old", "new"] };
  navigation.accept({ ...home, member: "new" });
  assertEquals(navigation.current().members, ["old", "new"]);
  assertEquals(navigation.current().selected, "new");
  navigation.accept({ ...home, member: "old" });
  assertEquals(navigation.current().members, ["old", "new"]);
  assertEquals(navigation.current().selected, "old");
  assertEquals(navigation.creation(), home);
});
