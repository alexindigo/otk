// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { MessageFact, SessionID } from "@otk/contract";
import { derivedValue, type HelperSummary } from "@otk/protocol";
import { ReportedHelperProgress } from "../../../../core/reports/helper-progress.ts";

Deno.test("helper revalidation patches visible progress, not revision-only updates", function testSemanticProgress() {
  const parent = "fake-parent" as SessionID, child = "fake-child" as SessionID;
  const demand: [SessionID, boolean][] = [], updates: HelperSummary[] = [];
  const owner = new ReportedHelperProgress({
    retain: function retain(id, held) {
      demand.push([id, held]);
    },
    publish: function publish(_link, value) {
      updates.push(value);
    },
  });
  const reply: MessageFact = {
    id: "one",
    role: "assistant",
    time: { created: 1 },
    parts: [{
      id: "p",
      kind: "tool",
      call: {
        callID: "c",
        kind: "read",
        status: "running",
        time: { start: 2 },
      },
    }],
  };
  owner.message(child, reply);
  assertEquals(updates, []);
  owner.links(parent, [{ parent, child, partID: "p", messageID: "m" }]);
  assertEquals(demand, [[child, true]]);
  owner.message(child, { ...reply, revision: "irrelevant" });
  assertEquals(updates, []);
  const initial = owner.summary(child)!.revision;
  owner.activity({ session: child, state: "ended", at: 4 });
  assertEquals(
    updates.map(function revision(summary) {
      return summary.revision;
    }),
    [initial + 1],
  );
  assertEquals(derivedValue(owner.summary(child)?.progress)?.toolCount, 1);
  assertEquals(derivedValue(updates[0].progress)?.time?.end, 4);
  owner.message(child, { ...reply, revision: "new-native-revision" });
  assertEquals(updates.length, 1);
  owner.unavailable(child);
  assertEquals(owner.summary(child)?.state, "unavailable");
  assertEquals(derivedValue(owner.summary(child)?.progress)?.toolCount, 1);
  const progress = owner.summary(child)?.progress;
  owner.message(child, { ...reply, revision: "changed-body" });
  owner.unavailable(child);
  assertEquals(updates.length, 2);
  owner.confirm(child);
  assertEquals(owner.summary(child)?.state, "ready");
  assertEquals(owner.summary(child)?.progress, progress);
  owner.confirm(child);
  owner.links(parent, []);
  assertEquals(demand, [[child, true], [child, false]]);
  owner.remove(child, "one");
  assertEquals(updates.length, 3);
  assertEquals(derivedValue(owner.summary(child)?.progress)?.toolCount, 0);
});

Deno.test("reported helper inventory releases only the last exact link to a child", function testHelperInventory() {
  const first = "first" as SessionID, second = "second" as SessionID;
  const child = "helper" as SessionID;
  const changes: [SessionID, boolean][] = [];
  const owner = new ReportedHelperProgress({
    retain: function retain(id, held) {
      changes.push([id, held]);
    },
    publish: function publish() {},
  });
  const older = { parent: first, child, messageID: "old", partID: "part" };
  const newer = { ...older, messageID: "new" };
  owner.links(first, [newer], "page");
  owner.links(first, [older], "page");
  owner.links(second, [{ ...older, parent: second }], "page");
  owner.pruneLinks(first, function insideSnapshot(link) {
    return link.messageID === "old";
  });
  owner.links(second, []);
  assertEquals(changes, [[child, true]]);
  owner.batch(first, function moveCard() {
    owner.links(first, [], {
      messageID: older.messageID,
      partID: older.partID,
    });
    owner.links(first, [newer], { messageID: newer.messageID });
  });
  assertEquals(changes, [[child, true]]);
  owner.releaseSession(child);
  owner.clear();
  assertEquals(changes, [[child, true], [child, false]]);
});

Deno.test("unavailable helper progress notifies each live parent, never a retired or replaced link", function testUnavailableSiblings() {
  const first = "first" as SessionID, second = "second" as SessionID;
  const child = "helper" as SessionID, replacement = "replacement" as SessionID;
  const patched: [SessionID, SessionID, HelperSummary["state"]][] = [];
  const owner = new ReportedHelperProgress({
    retain() {},
    publish(link, summary) {
      patched.push([link.parent, link.child, summary.state]);
    },
  });
  owner.links(first, [{
    parent: first,
    child,
    messageID: "reply",
    partID: "task",
  }]);
  owner.links(second, [{
    parent: second,
    child,
    messageID: "reply",
    partID: "task",
  }]);
  owner.activity({ session: child, state: "busy" });
  patched.length = 0;
  owner.unavailable(child);
  assertEquals(patched, [[first, child, "unavailable"], [
    second,
    child,
    "unavailable",
  ]]);
  owner.links(first, []);
  owner.links(second, [{
    parent: second,
    child: replacement,
    messageID: "reply",
    partID: "task",
  }]);
  patched.length = 0;
  owner.activity({ session: child, state: "ended", at: 2 });
  assertEquals(patched, []);
  owner.activity({ session: replacement, state: "ended", at: 2 });
  assertEquals(patched.length, 1);
  assertEquals(patched[0]?.slice(0, 2), [second, replacement]);
});

Deno.test("helper link refreshes coalesce and stopping retires every parent's publication", function testHelperStop() {
  const parent = "parent" as SessionID;
  const other = "other" as SessionID;
  const child = "child" as SessionID;
  const demand: [SessionID, boolean][] = [];
  const updates: [SessionID, number][] = [];
  const owner = new ReportedHelperProgress({
    retain(id, held) {
      demand.push([id, held]);
    },
    publish(link, summary) {
      updates.push([link.parent, summary.revision]);
    },
  });
  const link = { parent, child, messageID: "reply", partID: "task" };
  owner.links(parent, [link]);
  owner.links(parent, [link]);
  owner.links(other, [{ ...link, parent: other }]);
  const running = { session: child, state: "busy" as const };
  for (let index = 0; index < 100; index++) owner.activity(running);
  assertEquals(demand, [[child, true]]);
  assertEquals(updates, [[parent, 1], [other, 1]]);
  owner.activity({ session: child, state: "ended", at: 3 });
  assertEquals(updates, [[parent, 1], [other, 1], [parent, 2], [other, 2]]);
  owner.clear();
  owner.activity(running);
  assertEquals(demand, [[child, true], [child, false]]);
  assertEquals(updates.length, 4);
});
