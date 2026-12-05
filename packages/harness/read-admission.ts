// SPDX-License-Identifier: LGPL-3.0-only
export type NativeReadLane = "interactive" | "bulk" | "control" | "isolated";
interface Waiting {
  essential: boolean;
  lane: NativeReadLane;
  preempt?: () => void;
  signal: AbortSignal;
  resolve(release: () => void): void;
  reject(error: unknown): void;
  cancel(): void;
  unwatch(): void;
}
/** I/O permission is distinct from executing work in the shared scheduler. */
export class ReadAdmission {
  #active = new Set<Waiting>();
  #waiting: Waiting[] = [];
  constructor(readonly preempt?: () => void, readonly maximum = 1) {
    if (!Number.isSafeInteger(maximum) || maximum <= 0) {
      throw new TypeError("Invalid read admission limit");
    }
  }
  get optionalActive(): number {
    return [...this.#active].filter((value) => !value.essential).length;
  }
  acquire(
    signal: AbortSignal,
    essential: boolean,
    preempt?: () => void,
    lane: NativeReadLane = "interactive",
    promotion?: AbortSignal,
  ): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const request: Waiting = {
        essential: essential || promotion?.aborted === true,
        lane,
        preempt,
        signal,
        resolve,
        reject,
        cancel: () => {
          const index = this.#waiting.indexOf(request);
          if (index >= 0) this.#waiting.splice(index, 1);
          request.unwatch();
          reject(signal.reason);
        },
        unwatch: () => promotion?.removeEventListener("abort", promote),
      };
      const promote = () => {
        request.essential = true;
        if (!this.#active.has(request)) {
          this.#preempt(request);
          this.#pump();
        }
      };
      signal.addEventListener("abort", request.cancel, { once: true });
      if (!request.essential) {
        promotion?.addEventListener("abort", promote, { once: true });
      }
      this.#waiting.push(request);
      this.#preempt(request);
      this.#pump();
    });
  }
  #preempt(request: Waiting): void {
    if (!request.essential) return;
    const peers = [...this.#active].filter((value) =>
      value.lane === request.lane
    );
    if (peers.length >= this.#capacity(request.lane)) {
      for (const peer of peers) {
        if (!peer.essential) (peer.preempt ?? this.preempt)?.();
      }
    }
  }
  #capacity(lane: NativeReadLane): number {
    return lane === "interactive" ? this.maximum : 1;
  }
  #pump(): void {
    while (this.#waiting.length) {
      const fits = (request: Waiting) =>
        [...this.#active].filter((read) => read.lane === request.lane).length <
          this.#capacity(request.lane);
      const priority = this.#waiting.findIndex((r) => r.essential && fits(r));
      const next = priority < 0 ? this.#waiting.findIndex(fits) : priority;
      if (next < 0) break;
      const [request] = this.#waiting.splice(next, 1);
      request.signal.removeEventListener("abort", request.cancel);
      if (request.signal.aborted) {
        request.unwatch();
        request.reject(request.signal.reason);
        continue;
      }
      this.#active.add(request);
      request.resolve(() => {
        request.unwatch();
        if (this.#active.delete(request)) this.#pump();
      });
    }
  }
}
