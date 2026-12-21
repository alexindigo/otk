// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { SessionIndex } from "@otk/harness";
import {
  entityKey,
  type IndexMetadata,
  type TaskMembership,
} from "@otk/protocol";
import { EntityStates } from "../../../core/index/entity-states.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";

function historicalRow(id: string, parentID?: string): IndexMetadata {
  return {
    id,
    parentID,
    projectID: "project",
    directory: "/project",
    title: id,
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 1,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
}

Deno.test("a 15-row packet does not reassign 5,000 members of a proven task", function changesOnlyKeyedMembership() {
  const index = new SessionIndex();
  const root = historicalRow("root");
  index.upsertMetadata(root); // An existing hierarchy proof, not an EntityState.
  let membershipReads = 0;
  const publishedSessions = new Set<string>();
  const states = new EntityStates(
    new SessionSupervision(),
    index,
    (rows) => {
      for (const row of rows) {
        if (row.kind === "session") publishedSessions.add(row.id);
      }
    },
    undefined,
    undefined,
    undefined,
    (id): TaskMembership => {
      membershipReads++;
      if (id === root.id || index.getMetadata(id)?.parentID === root.id) {
        return {
          kind: "assigned",
          rootID: root.id,
          taskID: "saved",
          taskDirectory: root.directory,
        };
      }
      return { kind: "unassigned", rootID: id };
    },
  );
  states.publicationPacket(() => {
    for (let n = 0; n < 5_000; n++) {
      const row = historicalRow(`helper-${n}`, root.id);
      index.upsertMetadata(row);
      states.session(row, 0);
    }
  });
  assertEquals(states.taskOf("helper-4999"), "task/saved");
  membershipReads = 0;
  publishedSessions.clear();
  const packet = [
    root,
    ...Array.from({ length: 14 }, (_, n) => historicalRow(`other-${n}`)),
  ];
  states.publicationPacket(() => {
    for (const entry of packet) {
      const row = {
        ...entry,
        activity: { work: { keys: [`run-${entry.id}`], fresh: true } },
      };
      index.upsertMetadata(row);
      states.session(row, 0);
    }
  });
  assertEquals(membershipReads, packet.length);
  assertEquals(
    [...publishedSessions].sort(),
    packet.map(({ id }) => id).sort(),
  );
  assertEquals(states.get(entityKey("task", "task/saved"))?.counts.working, 1);
  assertEquals(states.get(entityKey("global", "global"))?.counts.working, 15);
  assertEquals(states.taskOf("helper-4999"), "task/saved");
});
