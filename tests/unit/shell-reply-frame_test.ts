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
