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
}

/** One physical send owner. Inbox publication retains its immutable source and
 * supplies one credited packet on demand, rather than enqueueing its replay. */
export class ConnectionOutbox {
  #ready = true;
  #urgent: string[] = [];
  #coalesced = new Map<string, string>();
  #coalescedScheduled = false;
  #coalescedCancel?: () => void;
  #pumping = false;
  #cancel?: () => void;
  constructor(readonly ports: OutboxPorts) {}

  immediate(payload: string): void {
    if (!this.#ready || !this.ports.open()) return;
    this.#urgent.push(payload);
    this.#flushUrgent();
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
    if (!this.#ready || !this.ports.open() || !this.#coalesced.size) return;
    if (this.ports.bufferedAmount() >= this.ports.bufferedBulkLimit) {
      if (!this.#coalescedCancel) {
        this.#coalescedCancel = this.ports.defer(() => {
          this.#coalescedCancel = undefined;
          this.#flushCoalesced();
        }, true);
      }
      return;
    }
    const packets = [...this.#coalesced.values()];
    this.#coalesced.clear();
    for (const packet of packets) {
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
    this.#coalesced.clear();
    this.#urgent = [];
  }
}
