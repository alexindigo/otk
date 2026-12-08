// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { ServerFrame } from "@otk/protocol";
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
