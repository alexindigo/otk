// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals } from "@std/assert";
import {
  entityHasActiveLamp,
  entityKey,
  type EntityKind,
  entityRequiresVisibility,
  type EntityState,
  type InboxSnapshot,
  parseEntityKey,
  type ServerFrame,
} from "../mod.ts";

const counts = { blocked: 1, working: 0, finished: 0, unseen: 0 };

Deno.test("active lamp evidence includes counts, dependencies and concurrent work", () => {
  const idle: EntityState = {
    kind: "project",
    id: "/p",
    previous: "working",
    state: "none",
    counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    dependencies: 0,
  };
  assertEquals(entityHasActiveLamp(undefined), false);
  assertEquals(entityHasActiveLamp(idle), false);
  const evidence: Partial<EntityState>[] = [
    { state: "working" },
    { dependencies: 1 },
    { unsentDrafts: 1 },
    { liveWork: true },
    ...(["blocked", "working", "finished", "unseen"] as const).map((key) => ({
      counts: { ...idle.counts, [key]: 1 },
    })),
  ];
  for (const facts of evidence) {
    assertEquals(
      entityHasActiveLamp({ ...idle, ...facts }),
      true,
      JSON.stringify(facts),
    );
  }
  assertEquals(entityRequiresVisibility(idle), false);
  assertEquals(entityRequiresVisibility({ ...idle, unsentDrafts: 1 }), true);
});

Deno.test("parseEntityKey reverses entityKey and rejects invalid keys", () => {
  const kinds: EntityKind[] = [
    "session",
    "task",
    "checkout",
    "project",
    "program",
    "archive",
    "global",
  ];
  for (const kind of kinds) {
    const id = "with:colon/path";
    assertEquals(parseEntityKey(entityKey(kind, id)), [kind, id]);
  }
  assertEquals(parseEntityKey("unknown:id"), undefined);
  assertEquals(parseEntityKey("nocolon"), undefined);
  assertEquals(parseEntityKey(":leading"), undefined);
});

Deno.test("entity keys preserve kind and opaque identity without path normalization", () => {
  const kinds: EntityKind[] = [
    "session",
    "task",
    "checkout",
    "project",
    "archive",
    "global",
  ];
  assertEquals(
    new Set(kinds.map((kind) => entityKey(kind, "same:id"))).size,
    kinds.length,
  );
  assertEquals(
    entityKey("checkout", "/repo/worktree"),
    "checkout:/repo/worktree",
  );
  assertNotEquals(
    entityKey("project", "/repo"),
    entityKey("checkout", "/repo"),
  );
});

Deno.test("entity state inbox contract retains request identity evidence without requiring client clocks on the server", () => {
  const entity: EntityState = {
    kind: "session",
    id: "s",
    state: "blocked",
    cause: "permission",
    previous: "working",
    counts,
    evidence: {
      work: true,
      permissions: 2,
      questions: 1,
      descendants: { ...counts, blocked: 0 },
      requests: {
        permissions: [{ id: "survives", arrivedAt: 0 }, {
          id: "replacement",
          arrivedAt: 300,
        }],
        questions: [{ id: "question" }],
      },
    },
  };
  const key = entityKey(entity.kind, entity.id);
  const inbox: InboxSnapshot = {
    projects: [],
    tasks: [],
    seen: {},
    finishes: {},
    pathTemplates: [],
    entities: { [key]: entity },
  };
  const frame: Extract<ServerFrame, { t: "inbox.entities" }> = {
    t: "inbox.entities",
    generation: "test",
    entityRevision: 1,
    entities: { [key]: entity },
    remove: [key],
    live: true,
  };
  assertEquals(JSON.parse(JSON.stringify(inbox)).entities[key], entity);
  assertEquals(JSON.parse(JSON.stringify(frame)), frame);
  assertEquals(
    entity.evidence?.requests?.permissions.map((request) => request.arrivedAt),
    [0, 300],
  );
});
