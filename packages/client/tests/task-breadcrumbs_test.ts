// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { taskBreadcrumbs } from "./supervision-fixture.ts";
import {
  type IndexEntry,
  projectSessionHierarchy,
  publishedTaskGroups,
} from "@otk/protocol";
Deno.test("D67 breadcrumbs keep only the selected root without siblings or cycles", () => {
  const make = (id: string, parentID?: string): IndexEntry => ({
    id,
    parentID,
    directory: "/p",
    projectID: "p",
    title: id,
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "busy",
    digest: { state: "digesting", revision: 0, turns: {} },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  });
  const task = {
    id: "task",
    directory: "/p",
    name: "exec",
    order: 0,
    sessions: ["a", "b"],
  };
  const entries = [
    make("a"),
    make("helper", "a"),
    make("nested", "helper"),
    make("b", "a"),
  ];
  assertEquals(
    taskBreadcrumbs(task, entries).map((c) => [c.id, c.depth]),
    [["a", 0]],
  );
  assertEquals(taskBreadcrumbs(task, entries).map((c) => c.id), [
    "a",
  ]);
  entries[0].parentID = "nested";
  // A cycle remains in Sessions but cannot establish a human task identity.
  const nodes = projectSessionHierarchy(entries, [task]);
  assertEquals(nodes.get("a")?.membership, { kind: "pending" });
  const groups = publishedTaskGroups(entries, [task], nodes);
  assertEquals(groups.owners.size, 0);
  assertEquals(groups.groups[0].roots, []);
  assertEquals(
    new Set(
      taskBreadcrumbs(task, entries, [task], undefined, undefined, false, nodes)
        .map((c) => c.id),
    ).size,
    0,
  );
});
