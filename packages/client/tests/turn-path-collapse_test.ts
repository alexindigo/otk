// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type { AssistantMessage, ToolCall } from "@otk/protocol";
import {
  isCollapsibleSilentTurn,
  overlayTurnPathCollapse,
} from "../turn-path-collapse.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";

function assistant(
  id: string,
  created: number,
  status: ToolCall["status"] = "completed",
): AssistantMessage {
  return {
    id,
    role: "assistant",
    sessionID: "s",
    agent: "build",
    model: { provider: "fixture", model: "scripted" },
    tokens: { input: 1, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created, completed: created + 50 },
    cost: 0,
    interrupted: false,
    parts: [{
      id: `${id}:read`,
      kind: "tool",
      call: {
        tool: "read",
        callID: `${id}:read`,
        status,
        path: id,
        loaded: [],
        time: { start: created, end: created + 10 },
      },
    }],
  };
}

Deno.test("settled turn-path collapse is published with transcript records before any view mounts", () => {
  const projection = createTranscriptProjection();
  const first = assistant("first", 1);
  const second = assistant("second", 100);
  const projectedKeys = () => projection.state.turnPathCollapse.keys;
  projection.reset([first, second]);
  assertEquals(projectedKeys(), ["silent-turns:reply:first"]);
  assertEquals(
    projection.state.turnPathCollapse.settledReplies,
    new Set([
      "reply:first",
      "reply:second",
    ]),
  );

  projection.apply({
    op: "message.upsert",
    message: assistant("second", 100, "running"),
  });
  assertEquals(projectedKeys(), ["reply:first", "reply:second"]);

  projection.apply({ op: "message.upsert", message: second });
  assertEquals(projectedKeys(), ["silent-turns:reply:first"]);
  projection.apply({ op: "message.remove", messageID: first.id });
  assertEquals(projectedKeys(), ["reply:second"]);
});

Deno.test("settled questions stay visible after a fold of silent tool turns", () => {
  const projection = createTranscriptProjection();
  const question = assistant("question", 400);
  question.parts = [{
    id: "question:part",
    kind: "tool",
    call: {
      tool: "question",
      callID: "q1",
      status: "completed",
      time: { start: 410, end: 420 },
      questions: [{ text: "Continue?", options: [], answer: ["Yes"] }],
    },
  }];
  projection.reset([
    assistant("a", 1),
    assistant("b", 100),
    assistant("c", 200),
    question,
  ]);

  const { repliesByID, turnPathCollapse } = projection.state;
  assertEquals(isCollapsibleSilentTurn(repliesByID["reply:question"]), false);
  assertEquals(turnPathCollapse.keys, [
    "silent-turns:reply:a",
    "reply:question",
  ]);
  assertEquals(
    turnPathCollapse.folds.get("silent-turns:reply:a")?.turns.map(({ key }) =>
      key
    ),
    ["reply:a", "reply:b", "reply:c"],
  );
});

Deno.test("turn-path overlay reuses its base unless an override protects a folded row", () => {
  const projection = createTranscriptProjection();
  projection.reset([
    assistant("a", 1),
    assistant("b", 100),
    assistant("c", 200),
  ]);
  const base = projection.state.turnPathCollapse;
  assertStrictEquals(overlayTurnPathCollapse(base, {}), base);
  assertStrictEquals(
    overlayTurnPathCollapse(base, {
      progressID: "unrelated",
      recovery: () => false,
    }),
    base,
  );
  for (
    const overrides of [
      { confirmationID: "b" },
      { progressID: "b" },
      { recovery: (reply: { firstID: string }) => reply.firstID === "b" },
      { revertKey: "reply:b" },
    ]
  ) {
    const shown = overlayTurnPathCollapse(base, overrides);
    assertEquals(shown.keys, ["reply:a", "reply:b", "reply:c"]);
    assertEquals(shown.settledReplies.has("reply:b"), false);
    assertEquals(base.keys, ["silent-turns:reply:a"]);
  }
  assertEquals(
    overlayTurnPathCollapse(base, {
      revertKey: "revert:x",
      revertKeys: ["reply:a", "reply:b", "revert:x", "reply:c"],
    }).keys,
    ["silent-turns:reply:a", "revert:x", "reply:c"],
  );
});
