// SPDX-License-Identifier: LGPL-3.0-only
import type { Block, ContentOp, PendingMarkdown } from "@otk/protocol";

function isCompleteAnswer(
  body: { blocks: Block[]; pending?: PendingMarkdown },
  answer: string,
): boolean {
  if (body.pending?.text || body.blocks.length !== 1) return false;
  const [block] = body.blocks;
  if (block.b !== "paragraph") return false;
  const [inline] = block.inline;
  return block.inline.length === 1 && inline.i === "text" &&
    inline.text === answer;
}

/** Match the whole scripted answer on the active session's content stream. */
export function isReplyBody(
  frame: { t: string; sessionID?: string; event?: unknown },
  sessionID: string,
  answer: string,
): boolean {
  if (frame.t !== "content" || frame.sessionID !== sessionID) return false;
  const event = frame.event as ContentOp | undefined;
  if (event?.op === "message.upsert") {
    const { message } = event;
    // A live preview carried by a message is not a complete body witness.
    return message.role === "assistant" && message.sessionID === sessionID &&
      Array.isArray(message.parts) && message.parts.some((part) =>
        part.kind === "text" && part.synthetic === false && !part.stream &&
        isCompleteAnswer(part, answer)
      );
  }
  const body = event?.op === "part.upsert" && event.part.kind === "text" &&
      !event.part.synthetic
    ? event.part
    : event?.op === "part.blocks" && event.from === 0
    ? event
    : undefined;
  return body !== undefined && isCompleteAnswer(body, answer);
}
