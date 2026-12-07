// SPDX-License-Identifier: LGPL-3.0-only
import type { ContentOp } from "@otk/protocol";

/** Match the whole scripted answer on the active session's content stream. */
export function isReplyBody(
  frame: { t: string; sessionID?: string; event?: unknown },
  sessionID: string,
  answer: string,
): boolean {
  if (frame.t !== "content" || frame.sessionID !== sessionID) return false;
  const event = frame.event as ContentOp | undefined;
  const body = event?.op === "part.upsert" && event.part.kind === "text" &&
      !event.part.synthetic
    ? event.part
    : event?.op === "part.blocks" && event.from === 0
    ? event
    : undefined;
  if (!body || body.pending?.text || body.blocks.length !== 1) return false;
  const [block] = body.blocks;
  if (block.b !== "paragraph") return false;
  const [inline] = block.inline;
  return block.inline.length === 1 && inline.i === "text" &&
    inline.text === answer;
}
