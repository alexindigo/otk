// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createTabs } from "@otk/client";
import { projectSessionHierarchy } from "@otk/protocol";
import { shellEntry, shellTask } from "./shell-fixture.ts";

Deno.test("upgrade keeps saved tasks and legacy unassigned preview without resurfacing quiet sessions", () => {
  const entries = ["root", "preview", "quiet"].map((id) => shellEntry(id));
  const tasks = [shellTask("saved", ["root"]), shellTask("empty", [])];
  const nodes = projectSessionHierarchy(entries, tasks);
  const model = createTabs(() => Promise.reject(new Error("Unexpected write")));
  const input = {
    directory: "/p",
    entries: entries.map((entry) => ({
      ...entry,
      hierarchy: nodes.get(entry.id),
    })),
    inbox: { tasks, projects: [], seen: {}, finishes: {}, pathTemplates: [] },
  };
  try {
    model.update(input);
    model.observeSelection("preview");
    assertEquals(model.tabs().map(({ id }) => id), [
      "saved",
      "empty",
      "preview",
    ]);
    assertEquals(
      model.tabs().find(({ id }) => id === "preview")?.preview,
      true,
    );
    model.observeSelection("root");
    assertEquals(model.tabs().map(({ id }) => id), ["saved", "empty"]);
    assertEquals(model.state.selected, { kind: "task", id: "saved" });
    model.update({
      ...input,
      inbox: {
        ...input.inbox,
        tasks: [
          { ...tasks[0], closed: true as const, closeRevision: 1 },
          tasks[1],
        ],
      },
    });
    assertEquals(model.tabs().map(({ id }) => id), ["empty"]);
    assertEquals(model.state.selected, undefined);
    assertEquals(model.taskFor("root")?.id, "saved");
  } finally {
    model.stop();
  }
});
