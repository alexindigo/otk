// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { EntityState, ServerFrame } from "@otk/protocol";
import { InboxPublisher } from "../../../core/features/inbox-publication.ts";

function inboxFixture() {
  const maps = {
    projects: new Map(),
    tasks: new Map(),
    seen: new Map([["session", 10]]),
    finishes: new Map(),
    entities: new Map(),
    summaries: new Map(),
  };
  return {
    maps,
    publisher: new InboxPublisher({
      closed: () => false,
      identity() {},
      maps: () => maps,
      templates: () => ["/projects/{project}"],
      discovered: () => ["/projects/test"],
      discoveryError: () => "",
      snapshotRows: () => 1,
      snapshotPending: () => 16,
    }),
  };
}

Deno.test("reconnecting callers share an immutable Inbox baseline without sharing cancellation", async () => {
  const { maps, publisher } = inboxFixture();
  const lifetime = new AbortController();
  const departed = publisher.baseline(lifetime.signal);
  const one = publisher.baseline(), two = publisher.baseline();
  lifetime.abort();
  await assertRejects(() => departed, DOMException);
  const first = await one;
  assert(first === await two);
  assert(first === await publisher.baseline());
  assert(Object.isFrozen(first.inbox.seen));

  maps.seen.set("session", 20);
  publisher.capture("seen", "session");
  publisher.queue("seen:session", {
    op: "seen",
    sessionID: "session",
    time: 20,
  });
  const current = await publisher.baseline();
  assert(current !== first);
  assertEquals(first.inbox.seen.session, 10);
  assertEquals(current.inbox.seen.session, 20);
  assertEquals(current.revision, first.revision + 1);
});

Deno.test("live Inbox listeners receive one immutable frame per publication", () => {
  const { publisher } = inboxFixture();
  const frames: ServerFrame[] = [];
  publisher.listen((frame) => frames.push(frame));
  publisher.listen((frame) => frames.push(frame));
  publisher.queue("seen:session", {
    op: "seen",
    sessionID: "session",
    time: 20,
  });
  publisher.flush();
  assertEquals(frames.length, 2);
  assert(frames[0] === frames[1]);
  assert(frames[0].t === "inbox.patch");
  assert(Object.isFrozen(frames[0].ops[0]));
});

Deno.test("Inbox snapshots with the same facts have identical bytes in either insertion order", async () => {
  const left = inboxFixture(), right = inboxFixture();
  for (
    const [fixture, ids] of [[left, ["b", "a"]], [right, ["a", "b"]]] as const
  ) {
    for (const id of ids) {
      const entity: EntityState = {
        kind: "session",
        id,
        state: "none",
        previous: "none",
        counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      };
      fixture.maps.entities.set(`session:${id}`, entity);
      fixture.maps.seen.set(id, 20);
      fixture.maps.finishes.set(id, 10);
    }
  }
  const a = await left.publisher.baseline();
  const b = await right.publisher.baseline();
  assertEquals(JSON.stringify(a.inbox), JSON.stringify(b.inbox));
  // Use one publisher so the transport generation and shared cache agree.
  assertEquals(
    left.publisher.socketSnapshot({ ...a, inbox: a.inbox }).join(""),
    left.publisher.socketSnapshot({ ...a, inbox: b.inbox }).join(""),
  );
});

Deno.test("2.468a: InboxPublisher flushes entity changes on inbox.entities without putting entities on inbox.patch", () => {
  const { publisher } = inboxFixture();
  const frames: ServerFrame[] = [];
  const batches: unknown[] = [];
  publisher.listen((frame) => frames.push(frame));
  publisher.publications.add((batch) => batches.push(batch));
  const value: EntityState = {
    kind: "session",
    id: "s1",
    state: "working",
    previous: "none",
    counts: { blocked: 0, working: 1, finished: 0, unseen: 0 },
  };
  publisher.entityRevision = 7;
  publisher.entity({
    kind: "upsert",
    key: "session:s1",
    value,
    sessionID: "s1",
  });
  publisher.entity({ kind: "remove", key: "task:task/old" });
  publisher.flush();
  assertEquals(frames.length, 1);
  assertEquals(frames[0], {
    t: "inbox.entities",
    generation: publisher.generation,
    entityRevision: 7,
    entities: { "session:s1": value },
    remove: ["task:task/old"],
    live: true,
  });
  assertEquals(batches, [{
    publications: [],
    entities: [
      { kind: "upsert", key: "session:s1", value, sessionID: "s1" },
      { kind: "remove", key: "task:task/old" },
    ],
    entityRevision: 7,
  }]);
});
