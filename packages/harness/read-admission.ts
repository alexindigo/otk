// SPDX-License-Identifier: LGPL-3.0-only
const lanes = [
  "interactive",
  "bulk",
  "control",
  "activity",
  "isolated",
  "catalog",
  "background",
] as const;
export type NativeReadLane = typeof lanes[number];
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
  #foreground = { active: new Set<Waiting>(), waiting: [] as Waiting[] };
  #background = { active: new Set<Waiting>(), waiting: [] as Waiting[] };
  readonly #laneLimits: Partial<Record<NativeReadLane, number>>;
  constructor(
    readonly preempt?: () => void,
    readonly maximum = 1,
    laneLimits: Partial<Record<NativeReadLane, number>> = {},
  ) {
    if (!Number.isSafeInteger(maximum) || maximum <= 0) {
      throw new TypeError("Invalid read admission limit");
    }
    for (const limit of Object.values(laneLimits)) {
      if (
        limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)
      ) {
        throw new TypeError("Invalid read admission limit");
      }
    }
    this.#laneLimits = { ...laneLimits };
  }
  get optionalActive(): number {
    return [...this.#foreground.active, ...this.#background.active]
      .filter((value) => !value.essential).length;
  }
  acquire(
    signal: AbortSignal,
    essential: boolean,
    preempt: (() => void) | undefined,
    lane: NativeReadLane,
    promotion?: AbortSignal,
    promotedLane = lane,
  ): Promise<() => void> {
    if (!lanes.includes(lane)) {
      return Promise.reject(new TypeError("Native read lane is required"));
    }
    if (signal.aborted) return Promise.reject(signal.reason);
    let pool = this.#pool(promotion?.aborted ? promotedLane : lane);
    return new Promise((resolve, reject) => {
      const request: Waiting = {
        essential: essential || promotion?.aborted === true,
        lane: promotion?.aborted ? promotedLane : lane,
        preempt,
        signal,
        resolve,
        reject,
        cancel: () => {
          const index = pool.waiting.indexOf(request);
          if (index >= 0) pool.waiting.splice(index, 1);
          request.unwatch();
          reject(signal.reason);
        },
        unwatch: () => promotion?.removeEventListener("abort", promote),
      };
      const promote = () => {
        request.essential = true;
        if (!pool.active.has(request)) {
          const index = pool.waiting.indexOf(request);
          if (index < 0) return;
          const next = this.#pool(promotedLane);
          request.lane = promotedLane;
          if (next !== pool) {
            pool.waiting.splice(index, 1);
            next.waiting.push(request);
            pool = next;
          }
          this.#preempt(request);
          this.#pump(pool);
        }
      };
      signal.addEventListener("abort", request.cancel, { once: true });
      if (!request.essential) {
        promotion?.addEventListener("abort", promote, { once: true });
      }
      pool.waiting.push(request);
      this.#preempt(request);
      this.#pump(pool);
    });
  }
  #pool(lane: NativeReadLane): { active: Set<Waiting>; waiting: Waiting[] } {
    return lane === "background" ? this.#background : this.#foreground;
  }
  #preempt(request: Waiting): void {
    if (!request.essential) return;
    const peers = [...this.#pool(request.lane).active].filter((value) =>
      value.lane === request.lane
    );
    if (peers.length >= this.#capacity(request.lane)) {
      for (const peer of peers) {
        if (!peer.essential) (peer.preempt ?? this.preempt)?.();
      }
    }
  }
  #capacity(lane: NativeReadLane): number {
    return this.#laneLimits[lane] ??
      (lane === "interactive" || lane === "catalog" ? this.maximum : 1);
  }
  #pump(pool: { active: Set<Waiting>; waiting: Waiting[] }): void {
    while (pool.waiting.length) {
      const fits = (request: Waiting) =>
        [...pool.active].filter((read) => read.lane === request.lane).length <
          this.#capacity(request.lane);
      const priority = pool.waiting.findIndex((r) => r.essential && fits(r));
      const next = priority < 0 ? pool.waiting.findIndex(fits) : priority;
      if (next < 0) break;
      const [request] = pool.waiting.splice(next, 1);
      request.signal.removeEventListener("abort", request.cancel);
      if (request.signal.aborted) {
        request.unwatch();
        request.reject(request.signal.reason);
        continue;
      }
      pool.active.add(request);
      request.resolve(() => {
        request.unwatch();
        if (pool.active.delete(request)) this.#pump(pool);
      });
    }
  }
}
