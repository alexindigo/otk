// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createTaskActions } from "@otk/client";
import { previewTaskMembership } from "../task-actions.ts";

Deno.test("a proposed move paints the whole known family without rewriting the settled records", () => {
  const directory = "/repo";
  const task = {
    id: "task",
    directory,
    name: "Source",
    order: 0,
    sessions: ["tstv1-root"],
  };
  const root = {
    id: "tstv1-root",
    directory,
    title: "Root",
    timeCreated: 1,
    hierarchy: {
      familyID: "tstv1-root",
      rootID: "tstv1-root",
      anchorID: "tstv1-root",
      projectDirectory: directory,
      ancestry: "complete" as const,
      mandatory: false,
      followParent: false,
      taskID: task.id,
      membership: {
        kind: "assigned" as const,
        rootID: "tstv1-root",
        taskID: task.id,
        taskDirectory: directory,
      },
    },
  };
  const child = { ...root, id: "tstv1-child", parentID: root.id };
  const entries = new Map([[root.id, root], [child.id, child]]);
  const preview = previewTaskMembership(
    [{
      intent: { clientID: "browser", key: "move" },
      value: {
        method: "tasks.moveSession",
        params: {
          id: task.id,
          sessionID: root.id,
          destination: { kind: "discovered" },
        },
      },
    }],
    entries,
    [task],
    new Map(),
  );
  assertEquals(preview?.tasks[0].sessions, []);
  assertEquals([...preview!.pending], [root.id, child.id]);
  assertEquals([...preview!.roster.keys()], [root.id]);
  assertEquals(preview?.entries.get(child.id)?.hierarchy?.membership, {
    kind: "unassigned",
    rootID: root.id,
  });
  assertEquals(task.sessions, [root.id]);
  assertEquals(entries.get(child.id)?.hierarchy.membership.kind, "assigned");
});
Deno.test("task action editors retain the owning RPC connection and directory", async () => {
  const calls: unknown[] = [];
  const actions = createTaskActions({
    call(method, params) {
      calls.push([method, params]);
      const task = {
        id: "t",
        directory: "/owner",
        name: "Plan",
        order: 0,
        sessions: ["first"],
      };
      return Promise.resolve(
        method === "tasks.createSession" ? { task } : task,
      ) as never;
    },
  }, "/owner");
  const task = await actions.create("Plan");
  await actions.rename(task.id, "Build");
  await actions.reorder([task.id]);
  await actions.add(task, "s");
  await actions.remove(task, "s");
  await actions.close(task.id);
  assertEquals(calls, [
    ["tasks.createSession", {
      directory: "/owner",
      name: "Plan",
    }],
    ["tasks.rename", { id: "t", name: "Build" }],
    ["tasks.reorder", { directory: "/owner", ids: ["t"] }],
    ["tasks.addSession", { id: "t", sessionID: "s" }],
    ["tasks.removeSession", { id: "t", sessionID: "s" }],
    ["tasks.close", { id: "t" }],
  ]);
});
