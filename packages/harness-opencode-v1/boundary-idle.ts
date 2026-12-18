// SPDX-License-Identifier: LGPL-3.0-only

/** One exact session in one event generation; never a browser activity flag. */
export class BoundaryIdle {
  #edge = 0;
  #changes = new EventTarget();

  constructor(readonly signal: AbortSignal) {}
  get edge(): number {
    return this.#edge;
  }

  observe(): void {
    if (this.signal.aborted) return;
    ++this.#edge;
    this.#changes.dispatchEvent(new Event("idle"));
  }

  async wait(after: number, signal?: AbortSignal): Promise<void> {
    const current = signal
      ? AbortSignal.any([this.signal, signal])
      : this.signal;
    current.throwIfAborted();
    if (after !== this.#edge) return;
    const ready = Promise.withResolvers<void>();
    const observe = () => ready.resolve();
    const abort = () => ready.reject(current.reason);
    this.#changes.addEventListener("idle", observe, { once: true });
    current.addEventListener("abort", abort, { once: true });
    try {
      await ready.promise;
      current.throwIfAborted();
    } finally {
      this.#changes.removeEventListener("idle", observe);
      current.removeEventListener("abort", abort);
    }
  }
}
