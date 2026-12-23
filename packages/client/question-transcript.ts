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
    const first = reply.messageIDs.indexOf(boundary.firstID);
    const last = reply.messageIDs.indexOf(boundary.lastID);
    // Chronological context can split one native turn into several reply runs.
    // Ignore disjoint boundaries, but require complete coverage of this run.
    if (first < 0 && last < 0) continue;
    if (first !== next || last < first) return [];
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
    result.push({
      boundary,
      message: {
        ...header,
        id: boundary.firstID,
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
