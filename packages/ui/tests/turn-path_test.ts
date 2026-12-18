// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ActivityGroup, TranscriptReply } from "@otk/client";
import type { Message, Part } from "@otk/protocol";
import type { WorkRun } from "../components/work-log.ts";
import {
  projectMilestoneStop,
  projectReplyTurnPath,
  turnPathRunStop,
} from "../components/turn-path.ts";

function run(overrides: Partial<WorkRun> = {}): WorkRun {
  return {
    key: "r1",
    lane: "action",
    label: "Used 1 Shell",
    partIDs: ["p-tool-1"],
    live: false,
    failed: false,
    ...overrides,
  };
}

Deno.test("turnPathRunStop formats action, repeated count, delegation agent, and failure reason", () => {
  const action = turnPathRunStop("reply:u1", run());
  assertEquals(action, {
    id: "reply:u1:run:r1",
    kind: "tool",
    label: "Used 1 Shell",
    preview: "Used 1 Shell",
    detail: "Used 1 Shell",
    runKey: "r1",
    childSessionID: undefined,
  });

  const repeated = turnPathRunStop(
    "reply:u1",
    run({
      key: "r2",
      label: "Read file",
      partIDs: ["p1", "p2", "p3"],
      failureReason: "ENOENT",
    }),
  );
  assertEquals(repeated.label, "Read file (3)");
  assertEquals(repeated.detail, "Read file - ENOENT");

  const delegation = turnPathRunStop(
    "reply:u1",
    run({
      key: "r3",
      lane: "delegation",
      label: "Run Real-Load Staging R15",
      agent: "general",
      child: "tstv1-ses_child",
      partIDs: ["p-task"],
    }),
  );
  assertEquals(delegation.preview, "General - Run Real-Load Staging R15");
  assertEquals(delegation.childSessionID, "tstv1-ses_child");
});

Deno.test("projectReplyTurnPath orders pre-prose and post-prose runs around reply and optional Work log end", () => {
  const textPart = (id: string): Part => ({
    kind: "text",
    id,
    synthetic: false,
    blocks: [],
  });
  const toolPart = (id: string): Part => ({ kind: "meta", id });
  const segments: TranscriptReply["segments"] = [
    {
      messageID: "a1",
      turnID: "u1",
      parts: [toolPart("t-before"), textPart("txt-1"), toolPart("t-after")],
    },
  ];
  const path = projectReplyTurnPath({
    ownerID: "reply:u1",
    segments,
    runs: [
      run({
        key: "think",
        lane: "thinking",
        label: "Thought",
        partIDs: ["th"],
      }),
      run({ key: "b", label: "Run git status", partIDs: ["t-before"] }),
      run({ key: "a", label: "Edit file", partIDs: ["t-after"] }),
    ],
    showWorkStrip: true,
    workSummary: "Work log - 2 actions",
    replyPreview: "TLDR: checks passed.\nSecond line ignored.",
  });
  assertEquals(path.before.map((s) => s.runKey), ["b"]);
  assertEquals(path.after.map((s) => s.runKey), ["a"]);
  assertEquals(path.reply.kind, "reply");
  assertEquals(path.reply.preview, "Reply - TLDR: checks passed.");
  assertEquals(path.end?.kind, "end");
  assertEquals(path.end?.preview, "Turn path - Work log - 2 actions");

  const plain = projectReplyTurnPath({
    ownerID: "reply:u2",
    segments: [{ messageID: "a2", parts: [textPart("txt-2")] }],
    showWorkStrip: false,
  });
  assertEquals(plain.before, []);
  assertEquals(plain.after, []);
  assertEquals(plain.end, undefined);
});

Deno.test("projectMilestoneStop selects pure single subagent/shell completions and leaves mixed/error groups to ActivityGroup", () => {
  const subagentMessage: Message = {
    id: "syn1",
    sessionID: "tstv1-s",
    role: "context",
    time: { created: 10 },
    parts: [{
      kind: "external",
      id: "syn1:record",
      name: "fixture/synthetic",
      activity: {
        kindLabel: "Subagent result",
        summary: {
          kind: "subagent",
          noun: "helper finished",
          plural: "helpers finished",
        },
        entity: { label: "General", sessionID: "tstv1-child" },
        child: { label: "Open helper", sessionID: "tstv1-child" },
        title: "finished",
        detail: "Execute 2.323 R14 fixes",
        layout: "row",
        category: "delegation",
        tone: "normal",
      },
    }],
  };
  const reply: TranscriptReply = {
    key: "syn1",
    firstID: "syn1",
    lastID: "syn1",
    messageIDs: ["syn1"],
    segments: [{ messageID: "syn1", parts: subagentMessage.parts }],
    message: subagentMessage,
    revision: 1,
  };
  const group: ActivityGroup = {
    key: "activity:syn1",
    members: ["syn1"],
    title: "1 helper finished",
    interval: true,
    silent: false,
    breakouts: [],
    revision: 1,
  };
  const stop = projectMilestoneStop(group, { syn1: reply });
  assertEquals(stop, {
    id: "activity:syn1",
    kind: "finish",
    label: "General finished",
    preview: "General finished - Execute 2.323 R14 fixes",
    detail: "Execute 2.323 R14 fixes",
    childSessionID: "tstv1-child",
  });

  // Mixed multi-member group stays on standard ActivityGroup.
  assertEquals(
    projectMilestoneStop(
      { ...group, members: ["syn1", "perm1"] },
      { syn1: reply },
    ),
    undefined,
  );
  // Error breakout stays on standard ActivityGroup.
  assertEquals(
    projectMilestoneStop(
      { ...group, breakouts: ["syn1"] },
      { syn1: reply },
    ),
    undefined,
  );
});
