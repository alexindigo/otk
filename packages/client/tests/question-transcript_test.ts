// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  AssistantMessage,
  ContextMessage,
  Part,
  QuestionTurnBoundary,
} from "@otk/protocol";
import {
  isContextOnlySpan,
  matchBoundaryInReply,
  projectQuestionTranscript,
} from "../question-transcript.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";

const boundaries: QuestionTurnBoundary[] = [
  { turnID: "turn", firstID: "m1", lastID: "m7", calls: ["q1"] },
  { turnID: "turn", firstID: "m8", lastID: "m8", calls: [] },
];
const question: Part = {
  id: "question",
  kind: "tool",
  call: {
    tool: "question",
    callID: "q1",
    status: "completed",
    time: { start: 71, end: 72 },
    questions: [{ text: "Continue?", options: [], answer: ["Yes"] }],
  },
};
const prose: Part = {
  id: "prose",
  kind: "text",
  synthetic: false,
  blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Continuing." }] }],
};

function step(n: number, part?: Part): AssistantMessage {
  const id = `m${n}`;
  return {
    id,
    role: "assistant",
    sessionID: "s",
    replyTo: "turn",
    agent: "build",
    model: { provider: "fixture", model: "scripted" },
    tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: n * 10, completed: n * 10 + 5 },
    cost: 0,
    interrupted: false,
    parts: [
      part ?? {
        id: `${id}:read`,
        kind: "tool",
        call: {
          tool: "read",
          callID: `${id}:read`,
          status: "completed",
          time: { start: n * 10, end: n * 10 + 4 },
          path: id,
          loaded: [],
        },
      },
    ],
  };
}

function permission(after: number): ContextMessage {
  const id = `request:per_${after}`;
  return {
    id,
    role: "context",
    sessionID: "s",
    time: { created: after * 10 + 6 },
    parts: [{
      id: `${id}:part`,
      kind: "external",
      name: "fixture/permission",
      activity: {
        kindLabel: "Permission",
        summary: {
          kind: "permission",
          noun: "permission",
          plural: "permissions",
        },
        title: "Permission once",
        layout: "row",
        category: "record",
        tone: "normal",
        state: {
          key: "once",
          label: "once",
          facts: { active: false, terminal: true },
        },
      },
    }],
  };
}

Deno.test("boundary matching accepts a split tail and rejects a gap", () => {
  const [boundary] = boundaries;
  assertEquals(
    matchBoundaryInReply({ messageIDs: ["m1"] }, boundary, 0),
    undefined,
  );
  assertEquals(
    matchBoundaryInReply({ messageIDs: ["m6", "m7"] }, boundary, 0),
    { first: 0, last: 1 },
  );
  assertEquals(
    matchBoundaryInReply({ messageIDs: ["m6", "m1", "m7"] }, boundary, 1),
    { first: 1, last: 2 },
  );
  assertEquals(
    matchBoundaryInReply({ messageIDs: ["m6", "m1", "m7"] }, boundary, 0),
    null,
  );
});

function milestone(after: number): ContextMessage {
  const id = `milestone:${after}`;
  return {
    id,
    role: "context",
    sessionID: "s",
    time: { created: after * 10 + 6 },
    parts: [{
      id: `${id}:part`,
      kind: "external",
      name: "fixture/synthetic",
      activity: {
        kindLabel: "Subagent result",
        summary: {
          kind: "subagent",
          noun: "helper finished",
          plural: "helpers finished",
        },
        title: "finished",
        layout: "row",
        category: "delegation",
        tone: "normal",
        state: {
          key: "completed",
          label: "completed",
          facts: { active: false, terminal: true },
        },
      },
    }],
  };
}

Deno.test("question boundaries project only their owning milestone-split tail", () => {
  for (const keepTailStep of [false, true]) {
    const projection = createTranscriptProjection();
    projection.reset([
      step(1),
      milestone(1),
      step(2),
      step(3),
      step(4),
      step(5),
      milestone(5),
      step(6),
      ...keepTailStep ? [] : [milestone(6)],
      step(7, question),
      milestone(7),
      step(8, prose),
    ]);
    const { repliesByID, messagesByID } = projection.state;
    const runs = Object.values(repliesByID).filter((reply) =>
      reply.message.role === "assistant"
    );
    const questionRun = keepTailStep ? ["m6", "m7"] : ["m7"];
    const earlierRuns = [
      ["m1"],
      ["m2", "m3", "m4", "m5"],
      ...keepTailStep ? [] : [["m6"]],
    ];
    assertEquals(runs.map(({ messageIDs }) => messageIDs), [
      ...earlierRuns,
      questionRun,
      ["m8"],
    ]);
    const projected = runs.map((reply) =>
      projectQuestionTranscript(reply, boundaries, messagesByID)
    );
    assertEquals(projected.slice(0, -2), earlierRuns.map(() => []));
    const [turn] = projected.at(-2)!;
    assertEquals(turn?.boundary, { ...boundaries[0], firstID: questionRun[0] });
    assertEquals(turn.segments.map(({ messageID }) => messageID), questionRun);
    assertEquals(turn.questions.map(({ callID }) => callID), ["q1"]);
    assertEquals(turn.answers.map(({ id }) => id), ["m7:answer:q1"]);
    assertEquals(turn.segments.at(-1)?.parts, []);
    assertEquals(projected.at(-1)?.[0].message.parts, [prose]);
  }
});

Deno.test("2.408: absorbed mid-turn permissions keep one reply while preserving question boundary splits", () => {
  const projection = createTranscriptProjection();
  projection.reset([
    step(1),
    permission(1),
    step(2),
    step(3),
    step(4),
    step(5),
    permission(5),
    step(6),
    permission(6),
    step(7, question),
    permission(7),
    step(8, prose),
  ]);
  const { repliesByID, messagesByID } = projection.state;
  const reply = repliesByID["reply:turn"];
  assertEquals(Object.keys(repliesByID), ["reply:turn"]);
  assertEquals(
    isContextOnlySpan(reply.messageIDs, 10, 11, messagesByID),
    true,
  );
  assertEquals(
    isContextOnlySpan(reply.messageIDs, 0, 2, messagesByID),
    false,
  );
  const projected = projectQuestionTranscript(reply, boundaries, messagesByID);
  assertEquals(projected.length, 2);
  assertEquals(projected[0].questions.map(({ callID }) => callID), ["q1"]);
  assertEquals(projected[0].answers.map(({ id }) => id), ["m7:answer:q1"]);
  assertEquals(
    projected[1].segments.map(({ messageID }) => messageID),
    ["request:per_7", "m8"],
  );
  assertEquals(projected[1].message.parts.at(-1), prose);
});

Deno.test("question boundaries still partition a contiguous reply and reject incomplete calls", () => {
  const projection = createTranscriptProjection();
  projection.reset([
    ...Array.from({ length: 6 }, (_, i) => step(i + 1)),
    step(7, question),
    step(8, prose),
  ]);
  const { repliesByID, messagesByID } = projection.state;
  const reply = repliesByID["reply:turn"];
  assertEquals(
    projectQuestionTranscript(reply, boundaries, messagesByID).map(
      ({ boundary, message }) => [boundary, message.id],
    ),
    [[boundaries[0], "m1"], [boundaries[1], "m8"]],
  );
  assertEquals(
    projectQuestionTranscript(reply, [
      { ...boundaries[0], calls: ["q1", "missing"] },
      boundaries[1],
    ], messagesByID),
    [],
  );
});
