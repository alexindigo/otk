// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import {
  INBOX_FRAGMENT_UNITS,
  type InboxBulk,
  type InboxSnapshot,
  type ServerFrame,
} from "@otk/protocol";
import { InboxReceiver } from "@otk/client";
import {
  FIXTURE_INBOX_FRAGMENT_BYTES,
  rewriteFixtureInbox,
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
