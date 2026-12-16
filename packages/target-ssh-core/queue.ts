// SPDX-License-Identifier: LGPL-3.0-only

export interface BoundedQueueOptions {
  readonly maxItems?: number;
  readonly maxBytes?: number;
}

/** Bounded async queue enforcing backpressure on stdout/stderr stream readers so
 *  noisy target commands (e.g. `yes`) cannot grow host memory unboundedly. */
export class BoundedAsyncQueue<T> {
  readonly #maxItems: number;
  readonly #maxBytes: number;
  readonly #items: Array<{ readonly item: T; readonly bytes: number }> = [];
  #bytes = 0;
  #closed = false;
  #consumerWait?: () => void;
  readonly #producerWaits: Array<() => void> = [];

  constructor(options: BoundedQueueOptions = {}) {
    this.#maxItems = Math.max(1, options.maxItems ?? 16);
    this.#maxBytes = Math.max(1, options.maxBytes ?? 512 * 1024);
  }

  get size(): number {
    return this.#items.length;
  }

  get bytes(): number {
    return this.#bytes;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #hasSpace(incomingBytes: number): boolean {
    if (this.#items.length === 0) return true;
    return this.#items.length < this.#maxItems &&
      this.#bytes + incomingBytes <= this.#maxBytes;
  }

  #wakeConsumer(): void {
    const wake = this.#consumerWait;
    this.#consumerWait = undefined;
    wake?.();
  }

  #wakeProducers(): void {
    while (this.#producerWaits.length > 0) {
      this.#producerWaits.shift()?.();
    }
  }

  /** Push an item, awaiting backpressure space if the queue is at capacity.
   *  Returns `false` if the queue was closed before the item could be queued. */
  async push(item: T, bytes: number): Promise<boolean> {
    const cost = Math.max(0, bytes);
    while (!this.#closed && !this.#hasSpace(cost)) {
      await new Promise<void>((resolve) => {
        this.#producerWaits.push(resolve);
      });
    }
    if (this.#closed) return false;
    this.#items.push({ item, bytes: cost });
    this.#bytes += cost;
    this.#wakeConsumer();
    return true;
  }

  /** Shift the next queued item, awaiting data until an item arrives or the queue closes. */
  async shift(): Promise<IteratorResult<T, void>> {
    while (this.#items.length === 0 && !this.#closed) {
      await new Promise<void>((resolve) => {
        this.#consumerWait = resolve;
      });
    }
    if (this.#items.length > 0) {
      const entry = this.#items.shift()!;
      this.#bytes -= entry.bytes;
      this.#wakeProducers();
      return { value: entry.item, done: false };
    }
    return { value: undefined, done: true };
  }

  /** Close the queue, unblocking both consumer and any paused producers. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#wakeConsumer();
    this.#wakeProducers();
  }
}
