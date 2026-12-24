// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  coverageAdvance,
  foldEventTail,
  liveSequenceCoverable,
  reconcilableDomain,
  reconcileRoute,
  sameScanDomain,
  scanSource,
  scanUpToDate,
  transcriptEventEffect,
} from "../transcript-events.ts";

// opencode v2.5.1 packages/schema/src/session-event.ts DurableDefinitions.
const durable = [
  "session.agent.selected.1",
  "session.archived.1",
  "session.compaction.ended.1",
  "session.compaction.failed.1",
  "session.compaction.started.1",
  "session.created.1",
  "session.deleted.2",
  "session.execution.failed.1",
  "session.execution.interrupted.1",
  "session.execution.started.1",
  "session.execution.succeeded.1",
  "session.forked.2",
  "session.inbox.cancelled.1",
  "session.inbox.delivered.1",
  "session.inbox.delivery.changed.1",
  "session.inbox.enqueued.1",
  "session.instructions.updated.2",
  "session.message.content.updated.1",
  "session.metadata.updated.1",
  "session.model.selected.1",
  "session.moved.1",
  "session.permissions.1",
  "session.reasoning.ended.1",
  "session.reasoning.started.1",
  "session.renamed.1",
  "session.retry.scheduled.1",
  "session.revert.cleared.1",
  "session.revert.committed.1",
  "session.revert.staged.1",
  "session.shell.ended.1",
  "session.shell.started.1",
  "session.skill.activated.1",
  "session.step.ended.1",
  "session.step.failed.1",
  "session.step.first-token.1",
  "session.step.started.1",
  "session.step.streamed.1",
  "session.synthetic.1",
  "session.text.ended.1",
  "session.text.started.1",
  "session.tool.called.1",
  "session.tool.durable.1",
  "session.tool.failed.2",
  "session.tool.input.ended.1",
  "session.tool.input.started.1",
  "session.tool.success.2",
  "session.unarchived.1",
  "session.usage.recorded.1",
  "session.viewed.1",
];

Deno.test("transcript event map classifies every v2.5.1 durable session event", () => {
  const data = { assistantMessageID: "a", messageID: "m", to: "t" };
  const kinds = Object.fromEntries(
    durable.map((type) => [type, transcriptEventEffect(type, data).kind]),
  );
  assertEquals(
    durable.filter((type) => kinds[type] === "rewind"),
    ["session.deleted.2", "session.forked.2"],
    "only fork and delete are unmapped",
  );
  assertEquals(kinds["session.step.ended.1"], "ids");
  assertEquals(kinds["session.viewed.1"], "none");
  assertEquals(kinds["session.agent.selected.1"], "insert");
  assertEquals(kinds["session.execution.succeeded.1"], "latest");
  assertEquals(kinds["session.revert.committed.1"], "revert");
  assertEquals(transcriptEventEffect("session.tool.success.2", data), {
    kind: "ids",
    ids: ["a"],
  });
  assertEquals(
    transcriptEventEffect("session.message.content.updated.1", data),
    { kind: "ids", ids: ["m"] },
  );
  // Live events carry no version; stored ones must match it.
  assertEquals(transcriptEventEffect("session.step.ended", data).kind, "ids");
  assertEquals(
    transcriptEventEffect("session.tool.success.1", data).kind,
    "rewind",
  );
  assertEquals(
    transcriptEventEffect("session.text.delta.1", data).kind,
    "rewind",
  );
  assertEquals(
    transcriptEventEffect("session.step.ended.1", {}).kind,
    "rewind",
  );
  assertEquals(transcriptEventEffect("toString", {}).kind, "rewind");
});

Deno.test("live coverage accepts only effects the digest can reproduce", () => {
  assertEquals(liveSequenceCoverable({ kind: "none" }, undefined), true);
  assertEquals(liveSequenceCoverable({ kind: "insert" }, undefined), true);
  assertEquals(
    liveSequenceCoverable({ kind: "latest", type: "assistant" }, undefined),
    true,
  );
  assertEquals(
    liveSequenceCoverable({ kind: "latest", type: "shell" }, undefined),
    false,
  );
  assertEquals(
    liveSequenceCoverable({ kind: "latest", type: "compaction" }, "c"),
    true,
  );
  assertEquals(liveSequenceCoverable({ kind: "ids", ids: ["a"] }, "a"), true);
  assertEquals(liveSequenceCoverable({ kind: "ids", ids: ["a"] }, "b"), false);
  assertEquals(
    liveSequenceCoverable({ kind: "ids", ids: ["a"] }, undefined),
    false,
  );
  assertEquals(liveSequenceCoverable({ kind: "revert", to: "a" }, "a"), false);
  assertEquals(liveSequenceCoverable({ kind: "rewind" }, "a"), false);
});

Deno.test("scan domain is the native identity when sequences exist", () => {
  const native = { identity: "1:2:3", eventSequences: true };
  assertEquals(scanSource(native, 4), "sql:1:2:3");
  assertEquals(
    scanSource({ ...native, eventSequences: false }, 4),
    "sql:1:2:3:connection:4",
  );
  assertEquals(sameScanDomain("sql:1:2:3", "sql:1:2:3"), true);
  assertEquals(sameScanDomain("sql:1:2:3:77:connection:9", "sql:1:2:3"), true);
  assertEquals(sameScanDomain("sql:1:2:4", "sql:1:2:3"), false);
  assertEquals(sameScanDomain("sql:1:2:3:x", "sql:1:2:3"), false);
  assertEquals(sameScanDomain(null, "sql:1:2:3"), false);
  assertEquals(
    sameScanDomain("sql:1:2:3:connection:1", "sql:1:2:3:connection:2"),
    false,
  );
  assertEquals(reconcilableDomain("sql:1:2:3"), true);
  assertEquals(reconcilableDomain("sql:1:2:3:connection:1"), false);
  assertEquals(reconcilableDomain("api:1:connection:1"), false);
  assertEquals(reconcilableDomain(null), false);
});

Deno.test("complete scans stay current across connections until the native sequence moves", () => {
  const sql = { source: "sql:1:2:3", event_seq: 7 };
  const current = { source: "sql:1:2:3", connection: 9, nativeSeq: 7 };
  assertEquals(scanUpToDate(sql, current), true);
  assertEquals(scanUpToDate(sql, { ...current, nativeSeq: 8 }), false);
  assertEquals(scanUpToDate(sql, { ...current, nativeSeq: 6 }), false);
  assertEquals(scanUpToDate({ ...sql, event_seq: null }, current), false);
  assertEquals(scanUpToDate(sql, { ...current, source: "sql:9" }), false);
  assertEquals(scanUpToDate(sql, { ...current, source: undefined }), false);
  const plain = { source: "sql:1:connection:9", event_seq: null };
  assertEquals(
    scanUpToDate(plain, { source: "sql:1:connection:9", connection: 9 }),
    true,
  );
  const api = { source: "api:5:connection:9", event_seq: null };
  assertEquals(scanUpToDate(api, { connection: 9 }), true);
  assertEquals(scanUpToDate(api, { connection: 10 }), false);
});

Deno.test("coverage advances the event mark only from its successor", () => {
  assertEquals(coverageAdvance(5, { from: 6, through: 8 }), 8);
  assertEquals(coverageAdvance(5, { from: 3, through: 8 }), 8);
  assertEquals(coverageAdvance(5, { from: 7, through: 8 }), undefined);
  assertEquals(coverageAdvance(5, { from: 2, through: 5 }), undefined);
  assertEquals(coverageAdvance(null, { from: 1, through: 2 }), undefined);
  assertEquals(coverageAdvance(5, undefined), undefined);
  assertEquals(reconcileRoute(null, 3), "rewind");
  assertEquals(reconcileRoute(4, 3), "rewind");
  assertEquals(reconcileRoute(3, 3), "head");
  assertEquals(reconcileRoute(3, 4), "events");
});

Deno.test("event tail folds a contiguous page and rewinds on gaps or unknown effects", () => {
  const event = (seq: number, type: string, data: unknown = {}) => ({
    seq,
    type,
    data,
  });
  assertEquals(
    foldEventTail(
      [
        event(4, "session.step.ended.1", { assistantMessageID: "a" }),
        event(5, "session.viewed.1"),
        event(6, "session.execution.succeeded.1"),
        event(7, "session.revert.committed.1", { to: "u" }),
        event(8, "session.tool.called.1", { assistantMessageID: "a" }),
      ],
      3,
      8,
    ),
    { ids: ["a"], assistant: true, reverts: ["u"] },
  );
  assertEquals(foldEventTail([event(5, "session.viewed.1")], 3, 5), undefined);
  assertEquals(
    foldEventTail(
      [event(4, "session.viewed.1"), event(6, "session.viewed.1")],
      3,
      5,
    ),
    undefined,
  );
  assertEquals(foldEventTail([event(4, "session.forked.2")], 3, 4), undefined);
  assertEquals(
    foldEventTail([event(4, "session.shell.ended.1")], 3, 4),
    undefined,
  );
  assertEquals(foldEventTail([], 3, 3), {
    ids: [],
    assistant: false,
    reverts: [],
  });
});
