// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { MessageFact, SessionID } from "@otk/contract";
import { derivedValue, type HelperSummary } from "@otk/protocol";
import { ReportedHelperProgress } from "../../../../core/reports/helper-progress.ts";

Deno.test("V2 helper revalidation publishes only semantic changes, not scan generations", function testSemanticProgress() {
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
  owner.activity({ session: child, state: "ended", at: 4 });
  assertEquals(derivedValue(owner.summary(child)?.progress)?.toolCount, 1);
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

Deno.test("reported helper progress names the current tool by its shared OTK kind", function testSharedToolName() {
  const parent = "name-parent" as SessionID, child = "name-child" as SessionID;
  const owner = new ReportedHelperProgress({
    retain() {},
    publish() {},
  });
  owner.links(parent, [{ parent, child, partID: "p", messageID: "m" }]);
  owner.message(child, {
    id: "reply",
    role: "assistant",
    time: { created: 1 },
    parts: [{
      id: "p",
      kind: "tool",
      call: {
        callID: "c",
        kind: "bash",
        sourceName: "shell",
        status: "running",
        title: "printf helper-name",
        time: { start: 2 },
      },
    }],
  });
  assertEquals(derivedValue(owner.summary(child)?.progress)?.current, {
    name: "bash",
    title: "printf helper-name",
    startedAt: 2,
  });
});
