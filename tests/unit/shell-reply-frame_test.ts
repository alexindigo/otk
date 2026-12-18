// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertFalse } from "@std/assert";
import { isReplyBody } from "../browser/behavior/composer/shell-reply-frame.ts";

Deno.test("shell reply readiness requires the full text on the selected session", () => {
  const answer = "The prompt ran after the shell.";
  const blocks = [{ b: "paragraph", inline: [{ i: "text", text: answer }] }];
  const part = { kind: "text", blocks, synthetic: false };
  const frame = {
    t: "content",
    sessionID: "selected",
    event: { op: "part.upsert", part },
  };
  assert(isReplyBody(frame, "selected", answer));
  assertFalse(isReplyBody(frame, "other", answer));
  assertFalse(isReplyBody(frame, "selected", "after the shell."));
  assertFalse(
    isReplyBody({ ...frame, t: "request.result" }, "selected", answer),
  );
  assertFalse(isReplyBody(
    {
      ...frame,
      event: { op: "part.upsert", part: { ...part, synthetic: true } },
    },
    "selected",
    answer,
  ));
  assertFalse(isReplyBody(
    {
      ...frame,
      event: {
        op: "part.upsert",
        part: { ...part, pending: { text: "more" } },
      },
    },
    "selected",
    answer,
  ));
  assert(isReplyBody(
    {
      ...frame,
      event: { op: "part.blocks", from: 0, blocks },
    },
    "selected",
    answer,
  ));
  assertFalse(isReplyBody(
    {
      ...frame,
      event: { op: "part.blocks", from: 1, blocks },
    },
    "selected",
    answer,
  ));
});

Deno.test("shell reply readiness accepts a full assistant publication", () => {
  const answer = "The prompt ran after the shell.";
  const paragraph = { b: "paragraph", inline: [{ i: "text", text: answer }] };
  const part = { kind: "text", blocks: [paragraph], synthetic: false };
  const message = {
    role: "assistant",
    sessionID: "selected",
    time: { created: 1, completed: 2 },
    parts: [
      { kind: "step", phase: "start" },
      part,
      { kind: "step", phase: "finish" },
    ],
  };
  const frame = {
    t: "content",
    sessionID: "selected",
    event: { op: "message.upsert", message },
  };

  assert(isReplyBody(frame, "selected", answer));
  assertFalse(
    isReplyBody({ ...frame, sessionID: "other" }, "selected", answer),
  );

  for (
    const [label, change] of Object.entries({
      "wrong message session": { sessionID: "other" },
      "user copy": { role: "user" },
      "context copy": { role: "context" },
      "system copy": { role: "system" },
      "header only": { parts: [] },
      "empty stub": { parts: [{ ...part, blocks: [] }] },
      "synthetic text": { parts: [{ ...part, synthetic: true }] },
      "reasoning copy": { parts: [{ ...part, kind: "reasoning" }] },
      "pending text": { parts: [{ ...part, pending: { text: "more" } }] },
      "live stream preview": {
        parts: [{ ...part, stream: { mode: "appendable" } }],
      },
      "extra paragraph": {
        parts: [{ ...part, blocks: [paragraph, paragraph] }],
      },
      "extra inline text": {
        parts: [{
          ...part,
          blocks: [{
            ...paragraph,
            inline: [...paragraph.inline, { i: "text", text: "more" }],
          }],
        }],
      },
    })
  ) {
    assertFalse(
      isReplyBody(
        {
          ...frame,
          event: { ...frame.event, message: { ...message, ...change } },
        },
        "selected",
        answer,
      ),
      label,
    );
  }
  assertFalse(isReplyBody(frame, "selected", "after the shell."));
});
