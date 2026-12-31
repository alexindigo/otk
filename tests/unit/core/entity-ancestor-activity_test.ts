// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { SessionIndex } from "@otk/harness";
import { entityKey, type IndexMetadata } from "@otk/protocol";
import { EntityStates } from "../../../core/index/entity-states.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";

function row(id: string, parentID?: string): IndexMetadata {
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

function working(entry: IndexMetadata, startedAt = 10): IndexMetadata {
  const id = `run-${entry.id}`;
  return {
    ...entry,
    activity: {
      work: {
        keys: [id],
        fresh: true,
        items: [{
          id,
          kind: "execution",
          label: "Execution",
          title: entry.title,
          startedAt,
        }],
      },
    },
  };
}

function fixture() {
  const index = new SessionIndex();
  const descendantReads: string[] = [];
  const published = new Set<string>();
  const states = new EntityStates(new SessionSupervision(), {
    getMetadata: (id) => index.getMetadata(id),
    ancestors: (id) => index.ancestors(id),
    descendants(id) {
      descendantReads.push(id);
      return index.descendants(id);
    },
  }, (upserts) => {
    for (const value of upserts) {
      if (value.kind === "session") published.add(value.id);
    }
  });
  return {
    states,
    descendantReads,
    published,
    put(entry: IndexMetadata) {
      const { deleted, ...metadata } = entry;
      index.upsertMetadata(metadata);
      if (deleted) {
        index.applyDigest({
          id: entry.id,
          revision: 1,
          summary: { state: "digesting", revision: 1 },
          deleted,
          turns: { upsert: {}, remove: [] },
        });
      }
      states.session(entry, 0);
    },
    remove(id: string) {
      index.remove(id);
      states.remove(id);
    },
    get: (id: string) => states.get(entityKey("session", id))?.evidence,
  };
}

Deno.test("15 changed leaves do not scan 5,000 already observed siblings for ancestor activity", function keyedAncestorActivity() {
  const { states, put, get, descendantReads, published } = fixture();
  put(working(row("root")));
  put(working(row("active", "root")));
  states.publicationPacket(() => {
    for (let n = 0; n < 5_000; n++) put(row(`child-${n}`, "root"));
  });
  const before = get("root")?.liveWork;
  assertEquals(before?.map(({ id }) => id), ["run-root", "active"]);
  descendantReads.length = 0;
  published.clear();
  const ids = Array.from({ length: 15 }, (_, n) => `child-${n}`);
  states.publicationPacket(() => {
    for (const id of ids) {
      put({ ...row(id, "root"), activity: { terminal: 20 } });
    }
  });
  assertEquals(descendantReads, []);
  assertEquals([...published].sort(), ["root", ...ids].sort());
  assertEquals(get("root")?.descendants, {
    activeWork: 1,
    pendingInputs: 0,
    blocked: 0,
    working: 1,
    finished: 15,
    unseen: 15,
  });
  assertStrictEquals(get("root")?.liveWork, before);
});

Deno.test("ancestor activity follows late parent edges, moves, cycles and physical removal", function ancestorTopology() {
  const { put, get, remove } = fixture();
  const helperIDs = (id: string) =>
    get(id)?.liveWork?.filter((item) => item.kind === "helper").map(({ id }) =>
      id
    );
  put(row("old"));
  put(row("new"));
  put(working(row("a", "middle"), 40));
  put(working(row("b", "middle"), 20));
  put(row("middle", "old"));
  assertEquals(helperIDs("old"), ["b", "a"]);
  assertEquals(helperIDs("middle"), ["b", "a"]);
  put(working({ ...row("a", "middle"), title: "Renamed" }, 10));
  assertEquals(get("old")?.liveWork?.map(({ title }) => title), [
    "Renamed",
    "b",
  ]);
  put(row("middle", "new"));
  assertEquals(get("old")?.descendants.working, 0);
  assertEquals(get("new")?.descendants.working, 2);
  // The cycle admits each other member once and never includes self.
  put(working(row("new", "a"), 30));
  assertEquals(helperIDs("new"), ["a", "b"]);
  assertEquals(helperIDs("a"), ["b", "new"]);
  assertEquals(get("a")?.descendants.working, 2);
  put({ ...row("middle", "new"), deleted: { at: 50, how: "provider" } });
  assertEquals(get("middle"), undefined);
  assertEquals(helperIDs("new"), ["a", "b"]);
  remove("middle");
  assertEquals(helperIDs("new"), []);
  assertEquals(get("new")?.descendants.working, 0);
  assertEquals(helperIDs("a"), ["new"]);
});
