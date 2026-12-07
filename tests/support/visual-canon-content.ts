// SPDX-License-Identifier: LGPL-3.0-only
import type { AssistantMessage, Part, UserMessage } from "@otk/protocol";
import { VISUAL_REVIEW } from "./visual-canon-ids.ts";

export const VISUAL_TIME = 1_790_000_000_000;
export const reviewModel = { provider: "openai", model: "gpt-6.1-sol" };
export const reviewImage = new URL(
  "./visual-canon-review.png",
  import.meta.url,
);
const created = VISUAL_TIME - 121_000;
function text(id: string, value: string): Part {
  return {
    id,
    kind: "text",
    synthetic: false,
    blocks: [{ b: "paragraph", inline: [{ i: "text", text: value }] }],
  };
}

export const reviewPrompt: UserMessage = {
  id: "review-prompt",
  sessionID: VISUAL_REVIEW,
  role: "user",
  time: { created },
  agent: "build",
  model: reviewModel,
  variant: "high",
  parts: [
    text(
      "review-text",
      "Check the release checklist against the panel mockup.",
    ),
    { kind: "file", id: "file:0", name: "panel-mockup.png", mime: "image/png" },
  ],
};

export const reviewReply: AssistantMessage = {
  id: "review-reply",
  sessionID: VISUAL_REVIEW,
  role: "assistant",
  replyTo: reviewPrompt.id,
  agent: "build",
  model: reviewModel,
  time: { created: created + 250, completed: created + 8045 },
  tokens: {
    input: 23_400,
    output: 746,
    reasoning: 300,
    cache: { read: 18_000, write: 0 },
  },
  cost: 0.17,
  interrupted: false,
  parts: [
    {
      id: "review-tool",
      kind: "tool",
      call: {
        tool: "bash",
        callID: "check-release",
        title: "Check release readiness",
        status: "completed",
        time: { start: created + 300, end: created + 750 },
        command: "deno task check:release",
        output:
          "PASS  Composer controls\nPASS  Panel navigation\nPASS  Release checklist",
      },
    },
    text(
      "review-answer",
      "The panels match the mockup. The release checklist is ready for review.",
    ),
  ],
};

export const followUp = {
  ...reviewPrompt,
  id: "review-follow-up",
  time: { created: VISUAL_TIME - 10_000 },
  parts: [
    text("follow-up-text", "Check whether the reports are ready to export."),
  ],
};
export const runningReply: AssistantMessage = {
  ...reviewReply,
  id: "review-running",
  replyTo: followUp.id,
  time: { created: VISUAL_TIME - 9000, lastOutput: VISUAL_TIME - 2000 },
  tokens: {
    input: null,
    output: null,
    reasoning: null,
    cache: { read: null, write: null },
  },
  cost: null,
  parts: [text("running-text", "I am checking the latest report bundle.")],
};
