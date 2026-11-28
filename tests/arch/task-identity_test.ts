// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertStringIncludes,
} from "@std/assert";
import { Source } from "./analysis.ts";

function taskClickViolations(code: string): string[] {
  const source = new Source(code);
  return source.calls("onSelectTask").flatMap((call) =>
    call.arguments.length === 1 &&
      source.name(call.arguments[0])?.endsWith(".task.id")
      ? []
      : ["task selection requires the saved record identity"]
  );
}

Deno.test("tabs and trails consume membership published by SessionHierarchy", async () => {
  const tabs = await Deno.readTextFile("packages/client/tabs.ts");
  assertStringIncludes(tabs, "publishedTaskGroups(");
  const partition = await Deno.readTextFile("packages/protocol/tab-groups.ts");
  const client = await Deno.readTextFile("packages/client/tab-groups.ts");
  assertStringIncludes(client, 'from "@otk/protocol"');
  assert(!partition.includes("projectSessionHierarchy("));
  assert(!partition.includes(".parentID"));
  assertStringIncludes(partition, "rootID");
  const crumbs = await Deno.readTextFile("packages/client/task-breadcrumbs.ts");
  assertStringIncludes(crumbs, "publishedTaskGroups(");
  const actions = await Deno.readTextFile("packages/client/session-actions.ts");
  assertStringIncludes(actions, "hierarchy?.membership");
  assert(!actions.includes("familyTask("));
});

Deno.test("task tab clicks cannot carry a captured member", async () => {
  const [strip, tabs, navigation, hierarchy] = await Promise.all([
    Deno.readTextFile("packages/ui/components/ProjectTabs.tsx"),
    Deno.readTextFile("packages/client/tabs.ts"),
    Deno.readTextFile("packages/client/shell-navigation.ts"),
    Deno.readTextFile("core/index/session-hierarchy.ts"),
  ]);
  assertStringIncludes(strip, "props.onSelectTask(tab.task.id)");
  assertEquals(taskClickViolations(strip), []);
  assert(!strip.includes(".sessionFor("));
  assert(!tabs.includes("Unknown task session"));
  assertMatch(navigation, /\.rpc\.call\(\s*"tasks\.select"/);
  assertStringIncludes(hierarchy, "projectSessionHierarchy(");
});

Deno.test("task-tab click guard rejects captured sessions, even cast or aliased", () => {
  assertEquals(taskClickViolations("props.onSelectTask(tab.task.id);"), []);
  for (
    const code of [
      "props.onSelectTask(sessionID as TaskID);",
      "const select = props.onSelectTask; select(sessionID as TaskID);",
      "props.onSelectTask(tab.task.id, sessionID);",
    ]
  ) {
    assertEquals(taskClickViolations(code), [
      "task selection requires the saved record identity",
    ]);
  }
});
