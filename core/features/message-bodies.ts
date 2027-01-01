// SPDX-License-Identifier: LGPL-3.0-only
import { createHash } from "node:crypto";
import {
  type ClockedContent,
  collapseMessagesTools,
  type ContentOp,
  type Message,
  type MessageBodyDigest,
  omitKnownBodies,
  type Part,
  type PromptOrigin,
} from "@otk/protocol";

const encoder = new TextEncoder();
const DEFAULT_MAX_COLLAPSED_ENTRIES = 512;
const DEFAULT_MAX_COLLAPSED_BYTES = 16 * 1024 * 1024;

/** Identify a body by exactly what the wire carries. */
export function messageBodyDigest(message: Message): string {
  return createHash("sha256").update(JSON.stringify(message))
    .digest("base64url").slice(0, 22);
}

export interface DeliverBodiesOptions {
  originsByMessageIDs?(
    ids: readonly string[],
  ): ReadonlyMap<string, PromptOrigin>;
  /** Collapse bulky completed tool calls before hashing and delivering. */
  collapseTools?: boolean;
  /** Called with each original uncollapsed part that was collapsed on delivery. */
  onCollapsed?: (messageID: string, part: Part) => void;
}

/** Attribution is optional enrichment and must never prevent prompt delivery. */
export function lookupPromptOrigins(
  ids: readonly string[],
  lookup: NonNullable<DeliverBodiesOptions["originsByMessageIDs"]>,
): ReadonlyMap<string, PromptOrigin> {
  if (!ids.length) return new Map();
  try {
    return lookup(ids);
  } catch {
    return new Map();
  }
}

/** Only the host can supply missing attribution; native context stays context. */
function withPromptOrigin(
  message: Message,
  origin: PromptOrigin | undefined,
): Message {
  return message.role === "user" && message.origin === undefined && origin
    ? { ...message, origin }
    : message;
}

/** Apply the same durable attribution to live publication as to page reads. */
export function withMessageOrigin(
  event: ContentOp,
  lookup: NonNullable<DeliverBodiesOptions["originsByMessageIDs"]>,
): ContentOp {
  if (
    event.op !== "message.upsert" || event.message.role !== "user" ||
    event.message.origin !== undefined
  ) return event;
  const message = withPromptOrigin(
    event.message,
    lookupPromptOrigins([event.message.id], lookup).get(event.message.id),
  );
  return message === event.message ? event : { ...event, message };
}

/** Replay batches carry the same durable attribution as live publication. */
export function withEventOrigins(
  events: readonly ClockedContent[],
  lookup: NonNullable<DeliverBodiesOptions["originsByMessageIDs"]>,
): readonly ClockedContent[] {
  const ids = events.flatMap(({ event }) =>
    event.op === "message.upsert" && event.message.role === "user" &&
      event.message.origin === undefined
      ? [event.message.id]
      : []
  );
  if (!ids.length) return events;
  const origins = lookupPromptOrigins([...new Set(ids)], lookup);
  let changed = false;
  const attributed = events.map((item) => {
    if (item.event.op !== "message.upsert") return item;
    const message = withPromptOrigin(
      item.event.message,
      origins.get(item.event.message.id),
    );
    if (message === item.event.message) return item;
    changed = true;
    return { ...item, event: { ...item.event, message } };
  });
  return changed ? attributed : events;
}

/** Attribute messages and catchup before hashing the exact delivered body. */
export function withPromptOrigins<
  T extends { items: Message[]; catchup?: ClockedContent[] },
>(
  value: T,
  lookup: NonNullable<DeliverBodiesOptions["originsByMessageIDs"]>,
): T {
  const messages = [
    ...value.items,
    ...value.catchup?.flatMap(({ event }) =>
      event.op === "message.upsert" ? [event.message] : []
    ) ?? [],
  ];
  const origins = lookupPromptOrigins(
    messages.filter((message) => message.role === "user").map(({ id }) => id),
    lookup,
  );
  function attribute(message: Message): Message {
    return withPromptOrigin(message, origins.get(message.id));
  }
  return {
    ...value,
    items: value.items.map(attribute),
    ...(value.catchup
      ? {
        catchup: value.catchup.map((item) =>
          item.event.op === "message.upsert"
            ? {
              ...item,
              event: { ...item.event, message: attribute(item.event.message) },
            }
            : item
        ),
      }
      : {}),
  };
}

/** Collapse eligible tool calls (when enabled) and leave out bodies the reader
 * already holds. Digests cover the exact wire body delivered. Each delivery
 * stands on its own: an earlier chunk of the same read may never have reached
 * the reader. */
export function deliverBodies<T extends { items: Message[] }>(
  value: T,
  known: readonly MessageBodyDigest[] | undefined,
  options?: DeliverBodiesOptions,
): T {
  if (options?.originsByMessageIDs) {
    value = withPromptOrigins(value, options.originsByMessageIDs);
  }
  const items = options?.collapseTools
    ? collapseMessagesTools(value.items, { onCollapsed: options.onCollapsed })
    : value.items;
  const prepared = items === value.items ? value : { ...value, items };
  return known
    ? {
      ...prepared,
      ...omitKnownBodies(prepared.items, new Map(known), messageBodyDigest),
    }
    : prepared;
}

/** Bounded LRU cache of recently collapsed full parts so `session.part` serves
 * immediate expand clicks (including older pages) without native I/O. */
export class CollapsedPartCache {
  readonly #entries = new Map<string, { part: Part; bytes: number }>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  #bytes = 0;

  constructor(
    maxEntries = DEFAULT_MAX_COLLAPSED_ENTRIES,
    maxBytes = DEFAULT_MAX_COLLAPSED_BYTES,
  ) {
    this.#maxEntries = maxEntries;
    this.#maxBytes = maxBytes;
  }

  get size(): number {
    return this.#entries.size;
  }

  get bytes(): number {
    return this.#bytes;
  }

  #key(sessionID: string, messageID: string, partID: string): string {
    return `${sessionID}\0${messageID}\0${partID}`;
  }

  set(sessionID: string, messageID: string, part: Part): void {
    const bytes = encoder.encode(JSON.stringify(part)).byteLength;
    if (bytes > this.#maxBytes) return;
    const key = this.#key(sessionID, messageID, part.id);
    const existing = this.#entries.get(key);
    if (existing) {
      this.#bytes -= existing.bytes;
      this.#entries.delete(key);
    }
    this.#entries.set(key, { part, bytes });
    this.#bytes += bytes;
    for (const [oldestKey, oldest] of this.#entries) {
      if (
        this.#entries.size <= this.#maxEntries &&
        this.#bytes <= this.#maxBytes
      ) break;
      this.#entries.delete(oldestKey);
      this.#bytes -= oldest.bytes;
    }
  }

  get(sessionID: string, messageID: string, partID: string): Part | undefined {
    const key = this.#key(sessionID, messageID, partID);
    const entry = this.#entries.get(key);
    if (!entry) return undefined;
    // Refresh LRU recency.
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.part;
  }

  deletePart(sessionID: string, messageID: string, partID: string): void {
    const key = this.#key(sessionID, messageID, partID);
    const existing = this.#entries.get(key);
    if (!existing) return;
    this.#entries.delete(key);
    this.#bytes -= existing.bytes;
  }

  deleteMessage(sessionID: string, messageID: string): void {
    const prefix = `${sessionID}\0${messageID}\0`;
    for (const [key, entry] of this.#entries) {
      if (!key.startsWith(prefix)) continue;
      this.#entries.delete(key);
      this.#bytes -= entry.bytes;
    }
  }

  deleteSession(sessionID: string): void {
    const prefix = `${sessionID}\0`;
    for (const [key, entry] of this.#entries) {
      if (!key.startsWith(prefix)) continue;
      this.#entries.delete(key);
      this.#bytes -= entry.bytes;
    }
  }

  clear(): void {
    this.#entries.clear();
    this.#bytes = 0;
  }
}
