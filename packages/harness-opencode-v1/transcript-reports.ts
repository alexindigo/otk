// SPDX-License-Identifier: LGPL-3.0-only
import type {
  PartFact,
  TranscriptAppend,
  TranscriptReport,
  TranscriptSnapshot,
} from "@otk/contract";

type TranscriptChange = Omit<TranscriptReport, "stream" | "session">;
type SendTranscript = (session: string, facts: TranscriptChange) => void;

/** V1 sends offsets implicitly. Remember only the native append positions. */
export class NativeTextReports {
  #positions = new Map<string, Map<string, Map<string, number>>>();

  constructor(readonly send: SendTranscript) {}

  #begin(
    session: string,
    message: string,
    part: string,
    text: string,
  ): TranscriptAppend | undefined {
    let messages = this.#positions.get(session);
    if (!messages) this.#positions.set(session, messages = new Map());
    let parts = messages.get(message);
    if (!parts) messages.set(message, parts = new Map());
    if (parts.has(part)) return;
    parts.set(part, text.length);
    return { message, part, offset: 0, text };
  }

  snapshot(
    session: string,
    snapshot: TranscriptSnapshot,
    open: readonly Omit<TranscriptAppend, "offset">[],
  ): void {
    this.release(session);
    const append: TranscriptAppend[] = [];
    for (const { message, part, text } of open) {
      const seed = this.#begin(session, message, part, text);
      if (seed) append.push(seed);
    }
    this.send(session, { snapshot, append });
  }

  start(session: string, message: string, part: PartFact, text: string): void {
    const seed = this.#begin(session, message, part.id, text);
    if (!seed) return;
    this.send(session, {
      upsert: { parts: [{ message, part }] },
      append: [seed],
    });
  }

  append(
    session: string,
    message: string,
    part: string,
    text: string,
  ): boolean {
    const parts = this.#positions.get(session)?.get(message);
    const offset = parts?.get(part);
    if (parts === undefined || offset === undefined) return false;
    parts.set(part, offset + text.length);
    this.send(session, { append: [{ message, part, offset, text }] });
    return true;
  }

  end(session: string, message: string, part: PartFact, text: string): void {
    this.release(session, message, part.id);
    this.send(session, {
      upsert: { parts: [{ message, part }] },
      final: [{ key: { message, part: part.id }, text, kind: part.kind }],
    });
  }

  release(session?: string, message?: string, part?: string): void {
    if (session === undefined) this.#positions.clear();
    else if (message === undefined) this.#positions.delete(session);
    else {
      const messages = this.#positions.get(session);
      const parts = messages?.get(message);
      if (part !== undefined) parts?.delete(part);
      if (part === undefined || !parts?.size) messages?.delete(message);
      if (!messages?.size) this.#positions.delete(session);
    }
  }
}
