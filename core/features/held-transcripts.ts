// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  compareMessages,
  isAssistantTerminal,
  type Message,
  MESSAGE_WINDOW_SIZE,
  reduceMessage,
} from "@otk/protocol";
import type {
  HeldTranscriptBody,
  HeldTranscriptKey,
  HeldTranscripts,
} from "@otk/store";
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

/** Collect the user-prompt anchor IDs of all non-terminal assistant turns. */
export function activeHeldTurnAnchors(
  messages: readonly Message[],
): Set<string> {
  const pending = new Set<string>();
  for (const record of messages) {
    if (
      record.role === "assistant" && !isAssistantTerminal(record) &&
      record.replyTo
    ) {
      pending.add(record.replyTo);
    }
  }
  return pending;
}

/** Whether a held row belongs to an in-progress turn family (the non-terminal
 * assistant row, its user prompt anchor, or any non-user row replying to that
 * same anchor). Shared between full saves and incremental window trims. */
export function isHeldRowInActiveTurn(
  record: Message,
  pendingAnchors: ReadonlySet<string>,
): boolean {
  return (record.role === "assistant" && !isAssistantTerminal(record)) ||
    pendingAnchors.has(record.id) ||
    (record.role !== "user" && !!record.replyTo &&
      pendingAnchors.has(record.replyTo));
}

/** Select IDs to evict on trim: always evict any legacy transient inbox rows
 * first, then evict durable rows outside the newest `limit` durable window
 * that do not belong to an in-progress turn family. */
export function selectEvictableHeldIds(
  rows: readonly HeldTranscriptBody[],
  limit: number,
): string[] {
  if (rows.length <= limit) return [];
  const evicted: string[] = [];
  const durable: { id: string; message: Message }[] = [];
  for (const row of rows) {
    const message = decodeHeld(row.body);
    if (isTransientInboxMessage(message)) {
      evicted.push(row.id);
    } else {
      durable.push({ id: row.id, message });
    }
  }
  const first = Math.max(0, durable.length - limit);
  if (first === 0) return evicted;
  const pending = activeHeldTurnAnchors(durable.map(({ message }) => message));
  for (let index = 0; index < first; index++) {
    if (!isHeldRowInActiveTurn(durable[index].message, pending)) {
      evicted.push(durable[index].id);
    }
  }
  return evicted;
}

/** Whether a message update preserves its sort key in the held window. */
export function sameMessageOrderKey(previous: Message, next: Message): boolean {
  return previous.sourceOrder === next.sourceOrder &&
    previous.time.created === next.time.created;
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
    const pending = activeHeldTurnAnchors(durable);
    this.store.replace(
      key,
      durable.sort(compareMessages).map((record) => ({
        id: record.id,
        body: JSON.stringify(record),
        inProgress: isHeldRowInActiveTurn(record, pending),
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
        return !next || next === previous ? body : JSON.stringify(next);
      });
      if (stale) this.#save(key, this.#read(key).kept);
      return;
    }
    if (op.op === "message.remove") {
      const generation = this.directory.generation(key);
      if (generation === undefined) return;
      const current = this.store.readOne(key, op.messageID);
      if (!current) return;
      this.store.removeMessage(key, op.messageID, generation);
      return;
    }
    if (isTransientInboxMessage(op.message)) return;
    const generation = this.directory.generation(key);
    if (generation === undefined) return;
    const id = op.message.id;
    let current = this.store.readOne(key, id);
    if (current) {
      const previous = decodeHeld(current.body);
      if (isTransientInboxMessage(previous)) {
        this.#save(key, this.#read(key).kept, generation);
        current = undefined;
      } else {
        const next = reduceMessage(previous, op);
        if (!next || next === previous) return;
        const encoded = JSON.stringify(next);
        if (sameMessageOrderKey(previous, next)) {
          if (encoded === current.body && current.generation === generation) {
            return;
          }
          this.store.upsertMessage(
            key,
            { id, body: encoded, ordinal: current.ordinal },
            MESSAGE_WINDOW_SIZE,
            generation,
            selectEvictableHeldIds,
          );
          return;
        }
        const { kept } = this.#read(key);
        const at = kept.findIndex((row) => row.id === id);
        if (at >= 0) kept[at] = next;
        else kept.push(next);
        this.#save(key, kept, generation);
        return;
      }
    }
    if (!current && existing) return;
    const next = reduceMessage(undefined, op);
    if (!next) return;
    const tail = this.store.tail(key);
    if (!tail) {
      this.store.upsertMessage(
        key,
        { id, body: JSON.stringify(next), ordinal: 0 },
        MESSAGE_WINDOW_SIZE,
        generation,
        selectEvictableHeldIds,
      );
      return;
    }
    const tailMessage = decodeHeld(tail.body);
    if (
      !isTransientInboxMessage(tailMessage) &&
      compareMessages(tailMessage, next) <= 0
    ) {
      this.store.upsertMessage(
        key,
        { id, body: JSON.stringify(next), ordinal: tail.ordinal + 1 },
        MESSAGE_WINDOW_SIZE,
        generation,
        selectEvictableHeldIds,
      );
      return;
    }
    const { kept } = this.#read(key);
    kept.push(next);
    this.#save(key, kept, generation);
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
