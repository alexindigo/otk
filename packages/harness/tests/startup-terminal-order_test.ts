// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { IndexMetadata, SessionMetadata } from "@otk/protocol";
import { StartupTerminalOrder } from "../startup-terminal-order.ts";

function terminal(id: string, parentID?: string): SessionMetadata {
  return {
    id,
    parentID,
    directory: "/test",
    projectID: "project",
    title: id,
    timeCreated: 1,
    timeUpdated: 3,
    archived: false,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    activity: { terminal: 3, terminalOrigin: "historical" },
  };
}

Deno.test("terminal history copies only eligible keyed ancestors and preserves original rows on cycles", async () => {
  const missing = terminal("a", "w"), idle = terminal("b", "x");
  const cycle1 = terminal("c", "z"), cycle2 = terminal("z", "c");
  const orphan = terminal("d", "y"), parent = terminal("y");
  const requested: string[][] = [];
  const live = new Map<string, IndexMetadata>();
  const order = new StartupTerminalOrder({
    current: () => true,
    signal: new AbortController().signal,
    batch: 4,
    snapshot: (id) => live.get(id),
    read(keys) {
      requested.push(keys);
      return Promise.resolve([
        cycle2,
        parent,
        { ...terminal("x"), activity: undefined },
        terminal("unrequested"),
      ]);
    },
  });
  const first = await order.page([missing, idle, cycle1, orphan]);
  assertEquals(first, [missing, idle, cycle2, cycle1, parent, orphan]);
  assertEquals(requested, [["w", "x", "z", "y"]]);
  for (const row of first) live.set(row.id, row);
  const advanced = { ...parent, activity: { terminal: 4 } };
  assertEquals(await order.page([advanced, cycle2]), [advanced]);
});

Deno.test("terminal preparation uses current edges, ignores tombstones, and retires held reads", async () => {
  const moved = terminal("a", "z-old-missing");
  const deleted = terminal("b", "z-old-deleted");
  const activeParent = terminal("z-current");
  const tombstone = terminal("z-retired");
  const live = new Map<string, IndexMetadata>([
    [moved.id, { ...moved, parentID: activeParent.id }],
    [deleted.id, { ...deleted, deleted: { at: 4, how: "provider" } }],
    [activeParent.id, activeParent],
    [tombstone.id, { ...tombstone, deleted: { at: 4, how: "provider" } }],
  ]);
  const requested: string[][] = [];
  const entered = Promise.withResolvers<void>();
  const response = Promise.withResolvers<SessionMetadata[]>();
  let current = true;
  const order = new StartupTerminalOrder({
    current: () => current,
    signal: new AbortController().signal,
    batch: 3,
    snapshot: (id) => live.get(id),
    read(keys) {
      requested.push(keys);
      entered.resolve();
      return response.promise;
    },
  });
  const surviving = terminal("c", tombstone.id);
  assertEquals(await order.page([moved, deleted, surviving]), [
    moved,
    surviving,
  ]);
  assertEquals(requested, []);
  const held = order.page([terminal("d", "z-held")]);
  await entered.promise;
  current = false;
  response.resolve([terminal("z-held")]);
  assertEquals(await held, []);
  assertEquals(requested, [["z-held"]]);
});
