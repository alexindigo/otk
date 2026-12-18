// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import {
  INBOX_FRAGMENT_UNITS,
  INBOX_PACKET_BYTES,
  type InboxBulk,
  type InboxSnapshot,
  type ServerFrame,
} from "@otk/protocol";
import { InboxReceiver } from "@otk/client";
import {
  FIXTURE_INBOX_FRAGMENT_BYTES,
  FIXTURE_INBOX_FRAGMENT_UNITS,
  FIXTURE_INBOX_PACKET_BYTES,
  rewriteFixtureInbox,
  transformFixtureInbox,
} from "../support/inbox-bulk.ts";

const inbox: InboxSnapshot = {
  projects: [{
    directory: "/fixture",
    added: true,
    inactive: false,
    lastVisit: 1,
  }],
  tasks: [],
  seen: {},
  finishes: {},
  pathTemplates: [],
};
const snapshot: Extract<InboxBulk, { t: "inbox.snapshot" }> = {
  t: "inbox.snapshot",
  generation: "fixture",
  epoch: 1,
  revision: 4,
  summaryRevision: 7,
  taskRevision: 2,
  entityRevision: 3,
  inbox: { ...inbox, pathTemplates: ["x".repeat(2 * INBOX_FRAGMENT_UNITS)] },
};
const patch: Extract<InboxBulk, { t: "inbox.patch" }> = {
  t: "inbox.patch",
  generation: "fixture",
  from: 4,
  revision: 6,
  admitted: true,
  taskRevision: 3,
  entityRevision: 4,
  ops: [
    { op: "project.remove", directory: "/fixture" },
    { op: "seen", sessionID: "real", time: 1 },
  ],
};
const summaries: Extract<InboxBulk, { t: "inbox.summaries" }> = {
  t: "inbox.summaries",
  generation: "fixture",
  from: 7,
  revision: 9,
  summaries: [{
    directory: "/native",
    authority: "current",
    availability: "present",
    hasSessions: true,
    status: "finished",
    sessionCount: 1,
    unseenCount: 1,
    lastActivity: 1,
  }],
  remove: ["/fixture"],
};

Deno.test("fixture Inbox rewrite preserves credited packets and logical revisions", () => {
  const rewrite = rewriteFixtureInbox(inbox);
  const receiver = new InboxReceiver();
  receiver.receive(
    rewrite({
      t: "welcome",
      inboxFlow: true,
    } as ServerFrame)!,
  );

  let credit = 0;
  function deliver(frame: InboxBulk, units: number): ServerFrame | undefined {
    const data = JSON.stringify(frame);
    for (let at = 0; at < data.length; at += units) {
      const packet = {
        t: "inbox.fragment",
        data: data.slice(at, at + units),
        last: at + units >= data.length,
        inboxCredit: ++credit,
      } as const;
      const rewritten = rewrite(packet);
      assert(rewritten?.t === "inbox.fragment");
      assertEquals({ ...rewritten, data: packet.data }, packet);
      assert(rewritten.data.length <= INBOX_FRAGMENT_UNITS);
      const received = receiver.receive(rewritten);
      assertEquals(received.credit, packet.inboxCredit);
      if (packet.last) return received.frame;
      assertEquals(rewritten.data, " ");
      assertEquals(received.frame, undefined);
      const ping = { t: "ping" } as const;
      assertStrictEquals(rewrite(ping), ping);
      assertEquals(receiver.receive(ping), { frame: ping });
    }
  }

  assertEquals(deliver(snapshot, INBOX_FRAGMENT_UNITS), { ...snapshot, inbox });
  assertEquals(credit, 3);
  const maskedPatch = deliver(patch, 64);
  assert(maskedPatch?.t === "inbox.patch");
  const sentinel = maskedPatch.ops[0];
  assert(sentinel?.op === "project.remove");
  assert(
    inbox.projects.every((project) => project.directory !== sentinel.directory),
  );
  assertEquals(maskedPatch, { ...patch, ops: [sentinel, sentinel] });
  assertEquals(deliver(summaries, 64), {
    ...summaries,
    summaries: [],
    remove: [sentinel.directory, sentinel.directory],
  });
});

Deno.test("fixture Inbox rewrite keeps direct legacy delivery and suppression", () => {
  const rewrite = rewriteFixtureInbox(inbox);
  const ping = { t: "ping" } as const;
  assertStrictEquals(rewrite(ping), ping);
  assertEquals(rewrite(snapshot), { ...snapshot, inbox });
  assertEquals(rewrite(patch), undefined);
  assertEquals(rewrite(summaries), undefined);
});

Deno.test("fixture Inbox rewrite bounds the final credited payload", () => {
  assert(FIXTURE_INBOX_FRAGMENT_BYTES <= INBOX_FRAGMENT_UNITS);
  const emptyTemplate = { ...inbox, pathTemplates: [""] };
  const available = FIXTURE_INBOX_FRAGMENT_BYTES -
    JSON.stringify({ ...snapshot, inbox: emptyTemplate }).length;
  const packet = {
    t: "inbox.fragment",
    inboxCredit: 1,
    last: true,
    data: JSON.stringify({ ...snapshot, inbox }),
  } as const;
  const bounded = rewriteFixtureInbox({
    ...inbox,
    pathTemplates: ["x".repeat(available)],
  })(packet);
  assert(bounded?.t === "inbox.fragment");
  assertEquals(bounded.data.length, FIXTURE_INBOX_FRAGMENT_BYTES);
  const oversized = rewriteFixtureInbox({
    ...inbox,
    // Same UTF-16 length, but one more byte than the ASCII replacement.
    pathTemplates: ["x".repeat(available - 1) + "\u00e9"],
  });
  assertThrows(() => oversized(packet), RangeError, "final fragment budget");
});

Deno.test("fixture Inbox transform changes only the selected logical frame", () => {
  assertEquals(FIXTURE_INBOX_FRAGMENT_UNITS, INBOX_FRAGMENT_UNITS);
  assertEquals(FIXTURE_INBOX_PACKET_BYTES, INBOX_PACKET_BYTES);
  const baseline = {
    ...snapshot,
    inbox: { ...inbox, pathTemplates: ["x".repeat(INBOX_FRAGMENT_UNITS)] },
  };
  const entities = {
    "session:tstv1-fixture": {
      kind: "session" as const,
      id: "tstv1-fixture",
      state: "finished" as const,
      previous: "working" as const,
      counts: { working: 0, finished: 1, unseen: 1, blocked: 0 },
    },
  };
  const expected = {
    ...baseline,
    inbox: { ...baseline.inbox, entities },
  };
  const transform = transformFixtureInbox(function injectEntity(frame) {
    if (frame.t !== "inbox.snapshot") return frame;
    return {
      ...frame,
      inbox: { ...frame.inbox, entities },
    };
  });
  assertEquals(transform(baseline), expected);
  assertStrictEquals(transform(patch), patch);
  const welcome = { t: "welcome", inboxFlow: true } as ServerFrame;
  assertStrictEquals(transform(welcome), welcome);

  const receiver = new InboxReceiver();
  receiver.receive(welcome);
  for (
    const [index, [before, after]] of [[baseline, expected], [patch, patch]]
      .entries()
  ) {
    const data = JSON.stringify(before), inboxCredit = index * 2 + 1;
    const split = Math.min(INBOX_FRAGMENT_UNITS, data.length - 1);
    const first = {
      t: "inbox.fragment",
      last: false,
      data: data.slice(0, split),
      inboxCredit,
    } as const;
    const prefix = transform(first);
    assertStrictEquals(prefix, first);
    assertEquals(receiver.receive(prefix), { credit: inboxCredit });
    const last = transform({
      t: "inbox.fragment",
      last: true,
      data: data.slice(split),
      inboxCredit: inboxCredit + 1,
    });
    assertEquals(receiver.receive(last), {
      credit: inboxCredit + 1,
      frame: after,
    });
  }
});
