// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  compareMessages,
  isAssistantTerminal,
  type Message,
  MESSAGE_WINDOW_SIZE,
  reduceMessage,
} from "@otk/protocol";
import type { HeldTranscriptKey, HeldTranscripts } from "@otk/store";
import type { HeldRepair } from "@otk/harness";
import {
  heldOperation,
  heldPageItems,
  isTransientInboxMessage,
  type RawHeldContent,
  type RawHeldPage,
} from "../held-transcript-input.ts";

export { isTransientInboxMessage } from "../held-transcript-input.ts";

function decodeHeld(body: string): Message {
  const message = parseJson(body) as Message;
  // A legacy row may contain an old published prefix. It has no append
  // authority on this (or any future) connection.
  return {
    ...message,
    parts: message.parts.map((part) => {
      if (part.kind !== "text" && part.kind !== "reasoning") return part;
      const { stream: _stream, pending: _pending, ...settled } = part;
      return settled;
    }),
  };
}

export function retainsHeldOlderRow(
  row: Message,
  first: Message | undefined,
  pageIds: ReadonlySet<string>,
): boolean {
  if (pageIds.has(row.id)) return false;
  if (!first) return true;
  if (first.sourceOrder !== undefined && row.sourceOrder === undefined) {
    return false;
  }
  return compareMessages(row, first) < 0;
}

/** Compose the protocol codec with the sidecar's one durable window owner. */
export class HeldTranscriptWindow {
  constructor(readonly store: HeldTranscripts) {}

  get directory() {
    return this.store.directory;
  }

  #read(key: HeldTranscriptKey): { kept: Message[]; hadTransient: boolean } {
    const rows = this.store.read(key).map(({ body }) => decodeHeld(body));
    const kept = rows.filter((row) => !isTransientInboxMessage(row));
    return { kept, hadTransient: kept.length !== rows.length };
  }

  messages(key: HeldTranscriptKey): Message[] {
    const { kept, hadTransient } = this.#read(key);
    if (hadTransient) {
      try {
        this.#save(key, kept);
      } catch {
        // Read filtering still holds even if cleanup write cannot run.
      }
    }
    return kept;
  }

  #save(
    key: HeldTranscriptKey,
    messages: Message[],
    generation = this.directory.generation(key),
  ): void {
    if (generation === undefined) return;
    const durable = messages.filter((record) =>
      !isTransientInboxMessage(record)
    );
    const pending = new Set(
      durable.flatMap((record) =>
        record.role === "assistant" && !isAssistantTerminal(record) &&
          record.replyTo
          ? [record.replyTo]
          : []
      ),
    );
    this.store.replace(
      key,
      durable.sort(compareMessages).map((record) => ({
        id: record.id,
        body: JSON.stringify(record),
        inProgress:
          (record.role === "assistant" && !isAssistantTerminal(record)) ||
          pending.has(record.id) || (record.role !== "user" &&
            !!record.replyTo && pending.has(record.replyTo)),
      })),
      MESSAGE_WINDOW_SIZE,
      generation,
    );
  }

  newest(key: HeldTranscriptKey, page: RawHeldPage, generation: number): void {
    if (!this.directory.current(key, generation)) return;
    const { kept: previous } = this.#read(key);
    const items = heldPageItems(page, previous).filter((row) =>
      !isTransientInboxMessage(row)
    );
    const first = items[0];
    const ids = new Set(items.map(({ id }) => id));
    const older = page.older === null
      ? []
      : previous.filter((row) => retainsHeldOlderRow(row, first, ids));
    this.#save(key, [...older, ...items], generation);
  }

  content(
    key: HeldTranscriptKey,
    input: RawHeldContent,
    existing = false,
  ): void {
    const op = heldOperation(input);
    if (op.op !== "message.upsert" && op.op !== "message.remove") {
      let stale = false;
      this.store.update(key, op.messageID, (body) => {
        const previous = decodeHeld(body);
        if (isTransientInboxMessage(previous)) {
          stale = true;
          return body;
        }
        const next = reduceMessage(previous, op);
        return next === previous ? body : JSON.stringify(next);
      });
      if (stale) this.#save(key, this.#read(key).kept);
      return;
    }
    if (op.op === "message.upsert" && isTransientInboxMessage(op.message)) {
      return;
    }
    const id = op.op === "message.upsert" ? op.message.id : op.messageID;
    const { kept: messages, hadTransient } = this.#read(key);
    const at = messages.findIndex((row) => row.id === id);
    if (at < 0 && existing) {
      if (hadTransient) this.#save(key, messages);
      return;
    }
    const previous = messages[at];
    const next = reduceMessage(previous, op);
    if (next === previous) {
      if (hadTransient) this.#save(key, messages);
      return;
    }
    if (at < 0 && next) messages.push(next);
    else if (at >= 0 && next) messages[at] = next;
    else if (at >= 0) messages.splice(at, 1);
    this.#save(key, messages);
  }

  invalidate(key: HeldTranscriptKey, target: HeldRepair): void {
    const { kept: messages, hadTransient } = this.#read(key);
    if (!messages.length) {
      if (hadTransient) this.#save(key, messages);
      return;
    }
    let remaining: Message[];
    if (target.kind === "message") {
      remaining = messages.filter(({ id }) => id !== target.messageID);
    } else if (target.kind === "compaction") {
      remaining = messages.filter(({ parts }) =>
        !parts.some((part) =>
          part.kind === "external" &&
          part.activity?.category === "compaction" &&
          part.activity.state?.facts?.active
        )
      );
    } else {
      const at = messages.findIndex(({ id }) => id === target.boundaryID);
      remaining = at < 0 ? [] : messages.slice(0, at);
    }
    if (remaining.length !== messages.length || hadTransient) {
      this.#save(key, remaining);
    }
  }
}
