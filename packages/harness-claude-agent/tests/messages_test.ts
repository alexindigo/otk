// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { MessageFact } from "@otk/contract";
import {
  Conversation,
  type Frame,
  storedConversation,
  tokenFact,
  userParts,
} from "../messages.ts";

const at = "2026-12-24T22:16:08.000Z";

function user(uuid: string, content: unknown, more: Partial<Frame> = {}) {
  return {
    type: "user",
    uuid,
    timestamp: at,
    message: { role: "user", content },
    ...more,
  };
}
function reply(
  uuid: string,
  id: string,
  block: unknown,
  stop: string | null = null,
) {
  return {
    type: "assistant",
    uuid,
    timestamp: at,
    message: {
      id,
      role: "assistant",
      model: "claude-x",
      content: [block],
      stop_reason: stop,
      usage: { input_tokens: 3, output_tokens: 5 },
    },
  };
}
const thinking = { type: "thinking", thinking: "Hm" };
const said = { type: "text", text: "Running." };
const call = {
  type: "tool_use",
  id: "t1",
  name: "Bash",
  input: { command: "ls" },
};
const result = { type: "tool_result", tool_use_id: "t1", content: "out" };

const stored: Frame[] = [
  user("u1", "go"),
  reply("a1", "m1", thinking, "tool_use"),
  reply("a2", "m1", said, "tool_use"),
  reply("a3", "m1", call, "tool_use"),
  user("r1", [result]),
  reply("a4", "m2", { type: "text", text: "Done." }, "end_turn"),
];

function streamed(id: string, blocks: Record<string, string>[]) {
  return [
    { type: "message_start", message: { id, model: "claude-x" } },
    ...blocks.flatMap((block, index) => [
      {
        type: "content_block_start",
        index,
        content_block: block.type === "tool_use"
          ? { ...block, input: {} }
          : { type: block.type, text: "" },
      },
      ...[...(block.text ?? block.thinking ?? "")].map((letter) => ({
        type: "content_block_delta",
        index,
        delta: block.type === "text"
          ? { type: "text_delta", text: letter }
          : { type: "thinking_delta", thinking: letter },
      })),
    ]),
  ];
}

const identity = (messages: MessageFact[]) =>
  messages.map(({ id, role, replyTo, sourceOrder, terminal, parts }) => ({
    id,
    role,
    replyTo,
    sourceOrder,
    terminal,
    parts: parts.map(({ id, kind, text, call }) => [
      id,
      kind,
      text ?? call?.output,
    ]),
  }));

Deno.test("the frames of one API message are one assistant message", () => {
  const messages = storedConversation(stored).messages;
  assertEquals(identity(messages), [
    {
      id: "u1",
      role: "user",
      replyTo: undefined,
      sourceOrder: 0,
      terminal: undefined,
      parts: [["u1:input:0", "text", "go"]],
    },
    {
      id: "m1",
      role: "assistant",
      replyTo: "u1",
      sourceOrder: 1,
      terminal: true,
      parts: [
        ["m1:reasoning:0", "reasoning", "Hm"],
        ["m1:text:0", "text", "Running."],
        ["t1", "tool", "out"],
      ],
    },
    {
      id: "m2",
      role: "assistant",
      replyTo: "u1",
      sourceOrder: 2,
      terminal: true,
      parts: [["m2:text:0", "text", "Done."]],
    },
  ]);
});

Deno.test("streamed and stored messages have the same identity and content", () => {
  const live = new Conversation();
  live.prompt("u1", "go", 1);
  const [, a1, a2, a3, r1, a4] = stored;
  const events = streamed("m1", [thinking, said, call] as never);
  const starts = events.flatMap((event, index) =>
    event.type === "content_block_start" ? [index] : []
  );
  // Claude Code sends each full block right after that block's own events.
  for (const event of events.slice(0, starts[1])) live.stream(event, 2);
  live.apply(a1, 2);
  for (const event of events.slice(starts[1], starts[2])) live.stream(event, 2);
  live.apply(a2, 2);
  for (const event of events.slice(starts[2])) live.stream(event, 2);
  live.apply(a3, 2);
  live.apply(r1, 3);
  for (const event of streamed("m2", [{ type: "text", text: "Done." }])) {
    live.stream(event, 4);
  }
  live.apply(a4, 4);
  live.finish();
  assertEquals(
    identity(live.messages),
    identity(storedConversation(stored).messages),
  );
});

Deno.test("text is reported as appended pieces, then as its final form", () => {
  const live = new Conversation();
  live.prompt("u", "go", 1);
  live.drain();
  const [start, block, ...deltas] = streamed("m", [{
    type: "text",
    text: "Hi",
  }]);
  live.stream(start, 1);
  live.stream(block, 1);
  assertEquals(
    live.drain()?.upsert?.messages?.map(({ id }) => id),
    ["m"],
  );
  assertEquals(
    deltas.map((delta) => {
      live.stream(delta, 1);
      return live.drain()?.append?.map(({ offset, text }) => [offset, text]);
    }),
    [[[0, "H"]], [[1, "i"]]],
  );
  live.apply(reply("a", "m", { type: "text", text: "Hi" }), 2);
  const done = live.drain();
  assertEquals(done?.final, [{
    key: { message: "m", part: "m:text:0" },
    text: "Hi",
    kind: "text",
  }]);
});

Deno.test("text cut off by a stop is sealed as it streamed", () => {
  const live = new Conversation();
  live.prompt("u", "go", 1);
  for (const event of streamed("m", [{ type: "text", text: "Half" }])) {
    live.stream(event, 1);
  }
  live.drain();
  live.finish({ interrupted: true, at: 9 });
  assertEquals(live.drain()?.final?.[0].text, "Half");
  const last = live.messages.at(-1);
  assertEquals([last?.interrupted, last?.time.completed], [true, 9]);
});

Deno.test("only what a person wrote is a prompt", () => {
  const messages = storedConversation([
    user("u1", "go"),
    user("s1", "reminder", { isSynthetic: true }),
    user("s2", "task done", { origin: { kind: "task-notification" } }),
    user("s3", "earlier work", { isCompactSummary: true, is_meta: true }),
    user("u2", "more", { origin: { kind: "human" } }),
  ]).messages;
  assertEquals(messages.map(({ id, origin }) => [id, origin]), [
    ["u1", undefined],
    ["s1", "synthetic"],
    ["s3", "compaction"],
    ["u2", undefined],
  ]);
});

Deno.test("a stored slash command shows what was typed and what it printed", () => {
  const messages = storedConversation([
    user(
      "c",
      "<command-name>/cost</command-name>\n  <command-message>cost</command-message>\n  <command-args>all</command-args>",
    ),
    user("o", "<local-command-stdout>$1</local-command-stdout>"),
  ]).messages;
  assertEquals(
    messages.map(({ origin, parts }) => [origin, parts[0].text]),
    [[undefined, "/cost all"], ["synthetic", "$1"]],
  );
});

Deno.test("a call that was stopped while it ran is not a refused one", () => {
  const conversation = storedConversation([
    user("u", "go"),
    reply("a", "m", call),
    user("r", [{ ...result, is_error: true }], {
      tool_result_meta: [{
        id: "t1",
        non_execution_kind: "user-rejected",
        call_ended: "stopped_during_run",
      }],
    }),
  ]);
  assertEquals(conversation.tool("t1")?.status, "error");
});

Deno.test("an ask nobody could answer is not a refusal", () => {
  const conversation = storedConversation([
    user("u", "go"),
    reply("a", "m", call),
    user("r", [{ ...result, is_error: true }], {
      toolDenialUnanswered: "stream-closed",
      tool_result_meta: [{ id: "t1", non_execution_kind: "permission-rule" }],
    }),
  ]);
  assertEquals(conversation.tool("t1")?.status, "error");
});

Deno.test("a call without a result is interrupted unless its session runs", () => {
  const open = stored.slice(0, 4);
  const status = (running: boolean) =>
    storedConversation(open, {}, running).tool("t1")?.status;
  assertEquals([status(false), status(true)], ["error", "running"]);
  assert(storedConversation(open).messages.at(-1)?.interrupted);
});

Deno.test("a stop marker is no message; it marks the reply it stopped", () => {
  const messages = storedConversation([
    ...stored,
    user("i", [{ type: "text", text: "[Request interrupted by user]" }]),
  ]).messages;
  assertEquals(messages.length, 3);
  assertEquals(messages.at(-1)?.interrupted, true);
});

Deno.test("a refused call is denied and names the subagent it started", () => {
  const conversation = storedConversation([
    user("u", "go"),
    reply("a", "m", call),
    user("r", [{ ...result, is_error: true }], {
      tool_result_meta: [{ id: "t1", non_execution_kind: "user-rejected" }],
    }),
  ], { child: () => "clav1-child" as never });
  assertEquals(conversation.tool("t1")?.status, "denied");
  assertEquals(conversation.tool("t1")?.childSessionID, "clav1-child");
});

Deno.test("replaced messages are removed and a repeated frame changes nothing", () => {
  const live = new Conversation();
  for (const frame of stored) live.apply(frame, 1);
  live.drain();
  live.apply(stored[5], 1);
  assertEquals(live.drain(), undefined);
  live.apply({
    ...reply("b", "m3", said),
    supersedes: ["a4"],
  }, 1);
  assertEquals(live.drain()?.remove?.messages, ["m2"]);
  assertEquals(live.messages.map(({ id }) => id), ["u1", "m1", "m3"]);
});

Deno.test("a compaction is a boundary, not a prompt", () => {
  const messages = storedConversation([
    ...stored,
    { type: "system", subtype: "compact_boundary", uuid: "c", timestamp: at },
  ]).messages;
  assertEquals(messages.at(-1)?.role, "context");
  assertEquals(messages.at(-1)?.parts[0].kind, "compaction");
});

Deno.test("tokens keep thinking apart and unknown stays unknown", () => {
  assertEquals(
    tokenFact({
      input_tokens: 1,
      output_tokens: 10,
      output_tokens_details: { thinking_tokens: 4 },
    }),
    {
      input: 1,
      output: 6,
      reasoning: 4,
      cache: { read: null, write: null },
    },
  );
  assertEquals(tokenFact({ output_tokens: 2 })?.reasoning, 0);
  assertEquals(tokenFact({})?.reasoning, null);
  assertEquals(tokenFact(undefined), undefined);
});

Deno.test("attached images and documents are files of the prompt", () => {
  assertEquals(
    userParts("u", [
      { type: "text", text: "see" },
      { type: "image", source: { media_type: "image/png" } },
      { type: "document", title: "a.pdf" },
    ]).map(({ kind, name, mime }) => [kind, name, mime]),
    [
      ["text", undefined, undefined],
      ["file", "Image", "image/png"],
      ["file", "a.pdf", "application/pdf"],
    ],
  );
});
