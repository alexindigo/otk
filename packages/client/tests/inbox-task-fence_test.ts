// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { InboxBaseline, TaskRecord } from "@otk/protocol";
import { createInbox, type InboxRpc } from "../inbox.ts";

const unusedRpc: InboxRpc = {
  call: () => Promise.reject(new Error("unused")),
};

function snapshot(
  generation: string,
  revision: number,
  taskRevision: number,
  tasks: TaskRecord[],
): InboxBaseline {
  return {
    generation,
    revision,
    taskRevision,
    epoch: 1,
    inbox: {
      projects: [{
        directory: "/p",
        added: true,
        inactive: false,
        lastVisit: 1,
      }],
      tasks,
      seen: {},
      finishes: {},
      pathTemplates: [],
    },
  };
}

Deno.test("Static Finding 2: task-bearing inbox.snapshot baselines fence stale replayed taskProjection receipts", () => {
  const inbox = createInbox(
    unusedRpc,
    undefined,
    undefined,
    () => 1,
    () => true,
    () => "/p",
  );
  const renamed: TaskRecord = {
    id: "t1",
    directory: "/p",
    name: "Newest Name",
    order: 0,
    sessions: ["tstv1-s1"],
  };
  const staleClosed: TaskRecord = {
    ...renamed,
    name: "Stale Name",
    closed: true,
    closeRevision: 1,
  };

  // Baseline at taskRevision 5 establishes the generation-scoped fence.
  inbox.receive({
    t: "inbox.snapshot",
    ...snapshot("gen-1", 10, 5, [renamed]),
  });
  assertEquals(inbox.state.inbox.tasks, [renamed]);

  // An older replayed Close/Rename receipt (revision 4 <= 5) cannot overwrite the baseline.
  inbox.taskProjection({
    generation: "gen-1",
    revision: 4,
    tasks: [staleClosed],
    entityRevision: 0,
    entities: [],
  });
  assertEquals(inbox.state.inbox.tasks, [renamed]);

  // Equal revision (5 <= 5) also cannot overwrite the baseline.
  inbox.taskProjection({
    generation: "gen-1",
    revision: 5,
    tasks: [staleClosed],
    entityRevision: 0,
    entities: [],
  });
  assertEquals(inbox.state.inbox.tasks, [renamed]);

  // A strictly newer receipt (revision 6 > 5) IS accepted and protected against an older baseline/patch.
  const newer: TaskRecord = { ...renamed, name: "Receipt v6" };
  inbox.taskProjection({
    generation: "gen-1",
    revision: 6,
    tasks: [newer],
    entityRevision: 0,
    entities: [],
  });
  assertEquals(inbox.state.inbox.tasks, [newer]);

  // Older patch at taskRevision 5 cannot regress t1 back to an older version.
  inbox.receive({
    t: "inbox.patch",
    generation: "gen-1",
    from: 10,
    revision: 11,
    taskRevision: 5,
    ops: [{ op: "task.upsert", task: staleClosed }],
  });
  assertEquals(inbox.state.inbox.tasks, [newer]);

  // A patch at taskRevision 6 advances normally.
  const liveV6: TaskRecord = { ...renamed, name: "Live v6" };
  inbox.receive({
    t: "inbox.patch",
    generation: "gen-1",
    from: 11,
    revision: 12,
    taskRevision: 6,
    ops: [{ op: "task.upsert", task: liveV6 }],
  });
  assertEquals(inbox.state.inbox.tasks, [liveV6]);

  // Welcome resets the generation-scoped fence cleanly.
  inbox.receive({
    t: "inbox.snapshot",
    ...snapshot("gen-1", 12, 7, [liveV6]),
  });
  inbox.taskProjection({
    generation: "gen-1",
    revision: 6,
    tasks: [{
      id: "t-other",
      directory: "/p",
      name: "Old",
      order: 1,
      sessions: [],
    }],
    entityRevision: 0,
    entities: [],
  });
  assertEquals(inbox.state.inbox.tasks, [liveV6]);
  inbox.stop();
});
