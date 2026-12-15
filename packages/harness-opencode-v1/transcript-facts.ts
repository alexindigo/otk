// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact, PartFact, TranscriptReport } from "@otk/contract";
import type { RawPart } from "./types.ts";

export function messageChange(
  message: MessageFact & { sessionID?: string },
  native?: readonly RawPart[],
): Omit<TranscriptReport, "stream" | "session"> {
  return { upsert: { messages: [transcriptMessageFact(message, native)] } };
}

export function partChange(
  message: string,
  mapped: PartFact,
  raw?: RawPart,
  lastOutput?: number,
): Omit<TranscriptReport, "stream" | "session"> {
  const part = transcriptPartFact(mapped, raw);
  return {
    upsert: { parts: [{ message, part }] },
    ...(lastOutput !== undefined && { clocks: [{ message, lastOutput }] }),
    ...((part.kind === "text" || part.kind === "reasoning") && raw &&
        raw.time?.start === undefined && raw.text !== undefined
      ? {
        final: [{
          key: { message, part: part.id },
          text: raw.text,
          kind: part.kind,
        }],
      }
      : {}),
  };
}

/** Full native text may be supplied by the open stream's checkpoint. */
export function transcriptPartFact(part: PartFact, raw?: RawPart): PartFact {
  if (part.kind !== "text" && part.kind !== "reasoning") return part;
  return { ...part, text: raw?.text ?? part.text ?? part.source?.payload };
}

export function transcriptMessageFact(
  { sessionID: _sessionID, ...message }: MessageFact & { sessionID?: string },
  native: readonly RawPart[] = [],
  questions?: MessageFact["questions"],
  liveText?: ReadonlyMap<RawPart, string>,
): MessageFact {
  const rawParts = new Map(native.map(function rawPart(raw) {
    return [raw.id, raw] as const;
  }));
  const parts = message.parts.map(function partFact(part) {
    const raw = rawParts.get(part.id);
    const checkpoint = raw && liveText?.get(raw);
    return checkpoint === undefined
      ? transcriptPartFact(part, raw)
      : { ...transcriptPartFact(part), text: checkpoint };
  });
  return { ...message, parts, questions };
}
