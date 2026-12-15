// SPDX-License-Identifier: LGPL-3.0-only

/** Principal-agnostic fence holding session-scoped work while ownership moves. */
export class MigratingSessions {
  #counts = new Map<string, number>();
  #waiters = new Map<string, Set<() => void>>();
  #listeners = new Set<(ids: readonly string[]) => void>();

  begin(ids: readonly string[]): () => void {
    const unique = [...new Set(ids)].filter(Boolean);
    for (const id of unique) {
      this.#counts.set(id, (this.#counts.get(id) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.end(unique);
    };
  }

  end(ids: readonly string[]): void {
    const unique = [...new Set(ids)].filter(Boolean);
    const released: string[] = [];
    for (const id of unique) {
      const current = this.#counts.get(id);
      if (!current) continue;
      if (current <= 1) {
        this.#counts.delete(id);
        released.push(id);
      } else {
        this.#counts.set(id, current - 1);
      }
    }
    if (!released.length) return;
    for (const id of released) {
      const waiters = this.#waiters.get(id);
      if (!waiters) continue;
      this.#waiters.delete(id);
      for (const wake of waiters) wake();
    }
    for (const listener of this.#listeners) listener(released);
  }

  isMigrating(id: string): boolean {
    return (this.#counts.get(id) ?? 0) > 0;
  }

  observeRelease(listener: (ids: readonly string[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  wait(id: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (!this.isMigrating(id)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let waiters = this.#waiters.get(id);
      if (!waiters) this.#waiters.set(id, waiters = new Set());
      const finish = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        waiters?.delete(finish);
        if (waiters && !waiters.size) this.#waiters.delete(id);
        reject(signal!.reason);
      };
      waiters.add(finish);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
