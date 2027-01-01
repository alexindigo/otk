// SPDX-License-Identifier: LGPL-3.0-only

export interface BulkDelivery {
  readonly packet: string;
  /** Another already-credited packet can be pulled after this one. */
  readonly more: boolean;
  readonly sent?: () => void;
}

interface OutboxPorts {
  open(): boolean;
  bufferedAmount(): number;
  send(payload: string): void;
  nextBulk(): BulkDelivery | undefined;
  /** Yield a macrotask before pulling the next bounded packet. */
  defer(run: () => void, waitingForDrain: boolean): () => void;
  bufferedBulkLimit: number;
  /** Maximum queued ordered background packets before overflowing to head. */
  maxOrderedOps?: number;
  /** Maximum queued ordered background UTF-8 bytes before overflowing to head. */
  maxOrderedBytes?: number;
}

const DEFAULT_MAX_ORDERED_OPS = 512;
const DEFAULT_MAX_ORDERED_BYTES = 2 * 1024 * 1024;
const outboxEncoder = new TextEncoder();

interface OrderedPacket {
  readonly key: string;
  readonly payload: string;
  readonly bytes: number;
  readonly compactKey?: string;
}

/** Find an existing queued unclocked packet eligible for in-place latest-wins
 * compaction under the same `(key, compactKey)`. */
export function findCompactOrderedIndex(
  queue: readonly Pick<OrderedPacket, "key" | "compactKey">[],
  key: string,
  compactKey: string,
): number {
  for (let i = queue.length - 1; i >= 0; i--) {
    if (queue[i].key === key && queue[i].compactKey === compactKey) return i;
  }
  return -1;
}

/** One physical send owner. Inbox publication retains its immutable source and
 * supplies one credited packet on demand, rather than enqueueing its replay. */
export class ConnectionOutbox {
  #ready = true;
  #urgent: string[] = [];
  #ordered: OrderedPacket[] = [];
  #orderedBytes = 0;
  readonly #maxOrderedOps: number;
  readonly #maxOrderedBytes: number;
  #coalesced = new Map<string, string>();
  #coalescedScheduled = false;
  #coalescedCancel?: () => void;
  #pumping = false;
  #cancel?: () => void;
  constructor(readonly ports: OutboxPorts) {
    this.#maxOrderedOps = ports.maxOrderedOps ?? DEFAULT_MAX_ORDERED_OPS;
    this.#maxOrderedBytes = ports.maxOrderedBytes ?? DEFAULT_MAX_ORDERED_BYTES;
  }

  get orderedCount(): number {
    return this.#ordered.length;
  }

  get orderedBytes(): number {
    return this.#orderedBytes;
  }

  immediate(payload: string): void {
    if (!this.#ready || !this.ports.open()) return;
    this.#urgent.push(payload);
    this.#flushUrgent();
  }

  /** Whether `extraOps` / `extraBytes` fit within the bounded background lane. */
  canQueueOrdered(extraOps: number, extraBytes: number): boolean {
    if (!this.#ready || !this.ports.open()) return false;
    return this.#ordered.length + extraOps <= this.#maxOrderedOps &&
      this.#orderedBytes + extraBytes <= this.#maxOrderedBytes;
  }

  /** Queue an ordered background packet (e.g. armed response frames) preserving
   * exact FIFO clock order behind urgent frames. When `compactKey` is supplied
   * (unclocked frames only), replaces an existing queued packet with the same
   * `(key, compactKey)` in place. Returns `false` on bounded queue overflow so
   * the caller can downgrade to head. */
  ordered(key: string, payload: string, compactKey?: string): boolean {
    if (!this.#ready || !this.ports.open()) return false;
    const bytes = outboxEncoder.encode(payload).byteLength;
    if (compactKey !== undefined) {
      const existing = findCompactOrderedIndex(this.#ordered, key, compactKey);
      if (existing !== -1) {
        const deltaBytes = bytes - this.#ordered[existing].bytes;
        if (this.#orderedBytes + deltaBytes > this.#maxOrderedBytes) {
          return false;
        }
        this.#ordered[existing] = { key, payload, bytes, compactKey };
        this.#orderedBytes += deltaBytes;
        this.#scheduleCoalesced();
        return true;
      }
    }
    if (!this.canQueueOrdered(1, bytes)) return false;
    this.#ordered.push({ key, payload, bytes, compactKey });
    this.#orderedBytes += bytes;
    this.#scheduleCoalesced();
    return true;
  }

  /** Atomically queue a contiguous ordered batch (e.g. gap bridge + live frame)
   * or reject the entire batch without partial writes on bounded overflow. */
  orderedBatch(key: string, payloads: readonly string[]): boolean {
    if (!this.#ready || !this.ports.open()) return false;
    if (!payloads.length) return true;
    const items: OrderedPacket[] = [];
    let totalBytes = 0;
    for (const payload of payloads) {
      const bytes = outboxEncoder.encode(payload).byteLength;
      totalBytes += bytes;
      items.push({ key, payload, bytes });
    }
    if (!this.canQueueOrdered(items.length, totalBytes)) return false;
    for (const item of items) this.#ordered.push(item);
    this.#orderedBytes += totalBytes;
    this.#scheduleCoalesced();
    return true;
  }

  cancelOrdered(key: string): void {
    if (!this.#ordered.length) return;
    const remaining: OrderedPacket[] = [];
    let bytes = 0;
    for (const item of this.#ordered) {
      if (item.key !== key) {
        remaining.push(item);
        bytes += item.bytes;
      }
    }
    this.#ordered = remaining;
    this.#orderedBytes = bytes;
  }

  /** Promote all queued ordered packets for `key` to the urgent lane in exact
   * FIFO order (e.g. when the user selects that session). */
  promoteOrdered(key: string): number {
    if (!this.#ready || !this.ports.open() || !this.#ordered.length) return 0;
    const promoted: string[] = [];
    const remaining: OrderedPacket[] = [];
    let remainingBytes = 0;
    for (const item of this.#ordered) {
      if (item.key === key) promoted.push(item.payload);
      else {
        remaining.push(item);
        remainingBytes += item.bytes;
      }
    }
    if (!promoted.length) return 0;
    this.#ordered = remaining;
    this.#orderedBytes = remainingBytes;
    for (const payload of promoted) this.immediate(payload);
    return promoted.length;
  }

  /** Coalesce latest-wins frames (e.g. `content.head:<sessionID>`) per flush. */
  coalesced(key: string, payload: string): void {
    if (!this.#ready || !this.ports.open()) return;
    this.#coalesced.set(key, payload);
    this.#scheduleCoalesced();
  }

  cancelCoalesced(key: string): void {
    this.#coalesced.delete(key);
  }

  /** Deliver a pending coalesced frame immediately via the urgent lane. */
  promoteCoalesced(key: string): boolean {
    if (!this.#ready || !this.ports.open()) return false;
    const payload = this.#coalesced.get(key);
    if (payload === undefined) return false;
    this.#coalesced.delete(key);
    this.immediate(payload);
    return true;
  }

  #scheduleCoalesced(): void {
    if (
      this.#coalescedScheduled || this.#coalescedCancel || !this.#ready ||
      !this.ports.open()
    ) return;
    this.#coalescedScheduled = true;
    queueMicrotask(() => {
      this.#coalescedScheduled = false;
      this.#flushCoalesced();
    });
  }

  #flushCoalesced(): void {
    if (
      !this.#ready || !this.ports.open() ||
      (!this.#ordered.length && !this.#coalesced.size)
    ) return;
    this.#flushUrgent();
    if (this.ports.bufferedAmount() >= this.ports.bufferedBulkLimit) {
      if (!this.#coalescedCancel) {
        this.#coalescedCancel = this.ports.defer(() => {
          this.#coalescedCancel = undefined;
          this.#flushCoalesced();
        }, true);
      }
      return;
    }
    while (this.#ordered.length) {
      this.#flushUrgent();
      if (!this.#ready || !this.ports.open()) return;
      if (this.ports.bufferedAmount() >= this.ports.bufferedBulkLimit) {
        if (!this.#coalescedCancel) {
          this.#coalescedCancel = this.ports.defer(() => {
            this.#coalescedCancel = undefined;
            this.#flushCoalesced();
          }, true);
        }
        return;
      }
      const next = this.#ordered.shift()!;
      this.#orderedBytes -= next.bytes;
      this.ports.send(next.payload);
    }
    if (!this.#coalesced.size) return;
    const packets = [...this.#coalesced.values()];
    this.#coalesced.clear();
    for (const packet of packets) {
      this.#flushUrgent();
      if (!this.#ready || !this.ports.open()) return;
      this.ports.send(packet);
    }
  }

  #flushUrgent(): void {
    if (this.#pumping) return;
    this.#pumping = true;
    try {
      while (this.#ready && this.ports.open() && this.#urgent.length) {
        for (const packet of this.#urgent.splice(0)) {
          if (!this.#ready || !this.ports.open()) return;
          this.ports.send(packet);
        }
      }
    } finally {
      this.#pumping = false;
    }
  }

  bulkAvailable(): void {
    this.#scheduleBulk(false);
  }

  #scheduleBulk(waitingForDrain: boolean): void {
    if (this.#cancel || !this.#ready || !this.ports.open()) return;
    this.#cancel = this.ports.defer(() => {
      this.#cancel = undefined;
      this.#pullBulk();
    }, waitingForDrain);
  }

  #pullBulk(): void {
    if (!this.#ready || !this.ports.open()) return;
    this.#flushUrgent();
    // Deno 2.9.6 retains a nonzero bufferedAmount on a backed-up TCP peer.
    // Give control a bounded WebSocket queue in front of it, even on legacy.
    if (this.ports.bufferedAmount() >= this.ports.bufferedBulkLimit) {
      this.#scheduleBulk(true);
      return;
    }
    const next = this.ports.nextBulk();
    if (!next || !this.#ready || !this.ports.open()) return;
    this.ports.send(next.packet);
    next.sent?.();
    if (next.more) this.#scheduleBulk(false);
  }

  close(): void {
    this.#ready = false;
    this.#cancel?.();
    this.#cancel = undefined;
    this.#coalescedCancel?.();
    this.#coalescedCancel = undefined;
    this.#coalescedScheduled = false;
    this.#ordered = [];
    this.#orderedBytes = 0;
    this.#coalesced.clear();
    this.#urgent = [];
  }
}
