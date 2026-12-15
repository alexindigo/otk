// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import { mapIndex } from "../map.ts";
import { TerminalInventory } from "../terminal-inventory.ts";

Deno.test("V1 reader scans positive terminals and hydrates their ancestry by key", function testTerminalInventory() {
  function session(id: string, parentID?: string) {
    return mapIndex({
      id,
      parentID,
      title: id,
      directory: "/directory",
      projectID: "project",
      time: { created: 1, updated: 2 },
    });
  }
  const child = {
    ...session("child", "parent"),
    activity: {
      terminal: 3,
      runID: "m1",
      outcome: "failed" as const,
      terminalOrigin: "historical" as const,
    },
  };
  const parent = session("parent", "root");
  const root = session("root");
  const reads: unknown[] = [];
  const inventory = new TerminalInventory({
    terminals(after, limit) {
      reads.push([after, limit]);
      return after ? [] : [child];
    },
    lookup(ids) {
      reads.push(ids);
      return ids[0] === parent.id ? [parent] : [root];
    },
  });
  assertEquals(inventory.scan(1), { done: false });
  assertEquals(inventory.scan(1).report?.sessions?.[0].id, parent.id);
  assertEquals(inventory.scan(1).report?.sessions?.[0].id, root.id);
  const [fact] = inventory.scan(1).report!.sessions!;
  assertEquals(fact.id, child.id);
  assertEquals(fact.parentID, parent.id);
  assertEquals(fact.activity?.terminal?.runID, "m1");
  assertEquals(fact.activity?.terminal?.outcome, "failed");
  assertEquals(inventory.scan(1).done, false);
  assertEquals(inventory.scan(1), {
    done: true,
    report: {
      complete: {
        scope: { kind: "terminals" },
        ids: ["opcv1-child" as SessionID],
        authority: "current",
      },
    },
  });
  assertEquals(reads, [["", 1], [parent.id], [root.id], [child.id, 1]]);
});
