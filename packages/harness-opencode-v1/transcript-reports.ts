// SPDX-License-Identifier: LGPL-3.0-only
import type {
  PartFact,
  TranscriptAppend,
  TranscriptReport,
  TranscriptSnapshot,
} from "@otk/contract";

type TranscriptChange = Omit<TranscriptReport, "stream" | "session">;
type SendTranscript = (session: string, facts: TranscriptChange) => void;
type NativeText = { text: string; ended: boolean };

/** Native text used by both the report offset and exact source reads. */
export class NativeTextReports {
  #sessions = new Map<string, Map<string, Map<string, NativeText>>>();

  constructor(readonly send: SendTranscript) {}

  #parts(session: string, message: string): Map<string, NativeText> {
    let messages = this.#sessions.get(session);
    if (!messages) this.#sessions.set(session, messages = new Map());
    let parts = messages.get(message);
    if (!parts) messages.set(message, parts = new Map());
    return parts;
  }

  source(session: string, message: string, part: string): string | undefined {
    return this.#sessions.get(session)?.get(message)?.get(part)?.text;
  }

  snapshot(
    session: string,
    snapshot: TranscriptSnapshot,
    open: readonly Omit<TranscriptAppend, "offset">[],
  ): void {
    this.release(session);
    for (const message of snapshot.messages ?? []) {
      for (const part of message.parts) {
        if (
          (part.kind === "text" || part.kind === "reasoning") &&
          part.text !== undefined
        ) {
          this.#parts(session, message.id).set(part.id, {
            text: part.text,
            ended: true,
          });
        }
      }
    }
    const append: TranscriptAppend[] = [];
    for (const { message, part, text } of open) {
      const parts = this.#parts(session, message);
      if (parts.get(part)?.ended === false) continue;
      parts.set(part, { text, ended: false });
      append.push({ message, part, offset: 0, text });
    }
    this.send(session, { snapshot, append });
  }

  start(session: string, message: string, part: PartFact, text: string): void {
    const parts = this.#parts(session, message);
    if (parts.get(part.id)?.ended === false) return;
    parts.set(part.id, { text, ended: false });
    this.send(session, {
      upsert: { parts: [{ message, part }] },
      append: [{ message, part: part.id, offset: 0, text }],
    });
  }

  append(
    session: string,
    message: string,
    part: string,
    text: string,
  ): boolean {
    const value = this.#sessions.get(session)?.get(message)?.get(part);
    if (value === undefined || value.ended) return false;
    const offset = value.text.length;
    value.text += text;
    this.send(session, { append: [{ message, part, offset, text }] });
    return true;
  }

  end(session: string, message: string, part: PartFact, text: string): void {
    this.#parts(session, message).set(part.id, { text, ended: true });
    this.send(session, {
      upsert: { parts: [{ message, part }] },
      final: [{ key: { message, part: part.id }, text, kind: part.kind }],
    });
  }

  release(session?: string, message?: string, part?: string): void {
    if (session === undefined) this.#sessions.clear();
    else if (message === undefined) this.#sessions.delete(session);
    else {
      const messages = this.#sessions.get(session);
      const parts = messages?.get(message);
      if (part !== undefined) parts?.delete(part);
      if (part === undefined || !parts?.size) messages?.delete(message);
      if (!messages?.size) this.#sessions.delete(session);
    }
  }
}
