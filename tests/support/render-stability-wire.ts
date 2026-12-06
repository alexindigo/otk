// SPDX-License-Identifier: LGPL-3.0-only
import type { ContentClock, ContentOp } from "@otk/protocol";

/** Only a numbered publication of the existing part can prove live release. */
export function publishesExactTail(
  frame: { t: string; sessionID?: string; clock?: unknown; event?: unknown },
  expected: {
    sessionID: string;
    messageID: string;
    partID: string;
    text: string;
  },
): boolean {
  if (frame.t !== "content" || frame.sessionID !== expected.sessionID) {
    return false;
  }
  const clock = frame.clock as ContentClock | undefined;
  if (
    typeof clock?.epoch !== "string" || !clock.epoch ||
    !Number.isSafeInteger(clock.seq) || clock.seq <= 0
  ) {
    return false;
  }
  const event = frame.event as ContentOp | undefined;
  if (
    (event?.op !== "part.blocks" && event?.op !== "part.upsert") ||
    event.messageID !== expected.messageID
  ) return false;
  const part = event.op === "part.blocks" && event.partID === expected.partID
    ? event
    : event.op === "part.upsert" && event.part.kind === "text" &&
        event.part.id === expected.partID
    ? event.part
    : undefined;
  return !!part &&
    (part.pending?.text === expected.text ||
      part.blocks.some((block) =>
        block.b === "paragraph" &&
        block.inline.every((span) => span.i === "text") &&
        block.inline.map((span) => span.text).join("") === expected.text
      ));
}
