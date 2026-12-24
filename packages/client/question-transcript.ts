// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Message,
  QuestionCall,
  QuestionTurnBoundary,
  UserMessage,
} from "@otk/protocol";
import type { TranscriptReply } from "./transcript-projection.ts";

export interface QuestionTranscriptTurn {
  boundary: QuestionTurnBoundary;
  message: Extract<Message, { role: "assistant" }>;
  segments: TranscriptReply["segments"];
  questions: readonly QuestionCall[];
  answers: readonly UserMessage[];
}

function questionAnswer(
  call: QuestionCall,
  sessionID: string,
  ownerID: string,
): UserMessage[] {
  const id = `${ownerID}:answer:${call.callID}`;
  if (call.time?.end == null) return [];
  const values = call.questions.flatMap(({ answer }) => answer ?? []);
  if (!values.length) return [];
  return [{
    id,
    sessionID,
    role: "user",
    time: { created: call.time.end },
    parts: [{
      id: `${id}:text`,
      kind: "text",
      synthetic: false,
      blocks: values.map((text) => ({
        b: "paragraph",
        inline: [{ i: "text", text }],
      })),
    }],
  }];
}

/** A boundary belongs to the run containing its closing native step.
 * Undefined means disjoint; null means the local slice would leave a gap. */
export function matchBoundaryInReply(
  reply: Pick<TranscriptReply, "messageIDs">,
  boundary: QuestionTurnBoundary,
  next: number,
): { first: number; last: number } | undefined | null {
  const last = reply.messageIDs.indexOf(boundary.lastID);
  if (last < 0) return undefined;
  const start = reply.messageIDs.indexOf(boundary.firstID);
  // A permission row or page edge can remove the start of the first slice.
  const first = start < 0 ? 0 : start;
  if (first !== next || last < first) return null;
  return { first, last };
}

/** Presentation only: native IDs, prompt membership and clocks remain unchanged. */
export function projectQuestionTranscript(
  reply: TranscriptReply,
  boundaries: readonly QuestionTurnBoundary[] | undefined,
  messages: Readonly<Record<string, Message>>,
): QuestionTranscriptTurn[] {
  if (reply.message.role !== "assistant" || !boundaries?.length) return [];
  const turnID = reply.message.replyTo ?? reply.message.id;
  const result: QuestionTranscriptTurn[] = [];
  let next = 0;
  for (const boundary of boundaries) {
    if (boundary.turnID !== turnID) continue;
    const slice = matchBoundaryInReply(reply, boundary, next);
    if (slice === undefined) continue;
    if (slice === null) return [];
    const { first, last } = slice;
    next = last + 1;
    const header = messages[boundary.lastID];
    if (header?.role !== "assistant") return [];
    const parts = reply.segments.slice(first, last + 1);
    const calls = new Map<string, QuestionCall>();
    for (const segment of parts) {
      for (const part of segment.parts) {
        if (part.kind === "tool" && part.call.tool === "question") {
          calls.set(part.call.callID, part.call);
        }
      }
    }
    const questions = boundary.calls.flatMap((id) => calls.get(id) ?? []);
    if (questions.length !== boundary.calls.length) return [];
    const segments = parts.map((segment) => ({
      ...segment,
      parts: segment.parts.filter((part) =>
        part.kind !== "tool" ||
        part.call.tool !== "question" ||
        !boundary.calls.includes(part.call.callID)
      ),
    }));
    const firstID = reply.messageIDs[first];
    result.push({
      boundary: firstID === boundary.firstID
        ? boundary
        : { ...boundary, firstID },
      message: {
        ...header,
        id: firstID,
        parts: segments.flatMap((s) => s.parts),
      },
      segments,
      questions,
      answers: questions.flatMap((call) =>
        questionAnswer(call, header.sessionID, boundary.lastID)
      ),
    });
  }
  return next === reply.segments.length ? result : [];
}
