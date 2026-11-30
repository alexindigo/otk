// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createTaskNavigation } from "../task-navigation.ts";
import { entityKey, type TaskRecord } from "@otk/protocol";
import { createEntityStateStore, presentedEntity } from "../entity-state.ts";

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
  const members = () => navigation.current().members.map(({ id }) => id);
  assertEquals(members(), ["old"]);
  task = { ...task, sessions: ["old", "new"] };
  navigation.accept({ ...home, member: "new" });
  assertEquals(members(), ["old", "new"]);
  assertEquals(navigation.current().selected, "new");
  navigation.accept({ ...home, member: "old" });
  assertEquals(members(), ["old", "new"]);
  assertEquals(navigation.current().selected, "old");
  assertEquals(navigation.creation(), home);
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
  });
  const home = { ...project, kind: "task" as const, taskID: task.id };
  navigation.accept({ ...home, member: "helper" });
  const current = navigation.current();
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
