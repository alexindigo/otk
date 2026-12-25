// SPDX-License-Identifier: LGPL-3.0-only
/** A client environment that only moves when a test says so: time advances
 * through `advance(ms)`, the page lifecycle through explicit calls, and the
 * storage areas are in memory and can be handed to a recreated runtime. */
import type {
  ClientEnvironment,
  ClientLifecycle,
  PageVisibility,
  WebStorageArea,
} from "@otk/client";
import { ManualClock } from "./manual-clock.ts";

/** A Storage held in memory, with the browser's string semantics. */
export class MemoryStorage implements Storage {
  #items = new Map<string, string>();
  [name: string]: unknown;
  get length(): number {
    return this.#items.size;
  }
  clear(): void {
    this.#items.clear();
  }
  getItem(key: string): string | null {
    return this.#items.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.#items.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.#items.delete(key);
  }
  setItem(key: string, value: string): void {
    this.#items.set(key, String(value));
  }
}

export type MemoryAreas = Record<WebStorageArea, MemoryStorage>;

export interface ManualEnvironment extends ClientEnvironment {
  readonly clock: ManualClock;
  /** The storage areas; pass them to a new environment to model a reload. */
  readonly areas: MemoryAreas;
  /** Run every timer due within `ms`, in deadline order. */
  advance(ms: number): void;
  setVisibility(visibility: PageVisibility): void;
  goOnline(): void;
  exitPage(): Event;
}

/** A lifecycle whose events fire only from explicit test calls. */
function manualLifecycle(initial: PageVisibility): ClientLifecycle & {
  setVisibility(visibility: PageVisibility): void;
  goOnline(): void;
  exitPage(): Event;
} {
  let visibility = initial;
  const visible = new Set<() => void>();
  const online = new Set<() => void>();
  const exit = new Set<(event: Event) => void>();
  const hold = <T>(listeners: Set<T>, listener: T, signal?: AbortSignal) => {
    if (signal?.aborted) return () => {};
    listeners.add(listener);
    const release = () => void listeners.delete(listener);
    signal?.addEventListener("abort", release, { once: true });
    return release;
  };
  return {
    visibility: () => visibility,
    onVisibilityChange: (listener, options) =>
      hold(visible, listener, options?.signal),
    onOnline: (listener) => hold(online, listener),
    onPageExit: (listener) => hold(exit, listener),
    setVisibility(next) {
      if (next === visibility) return;
      visibility = next;
      for (const listener of [...visible]) listener();
    },
    goOnline() {
      for (const listener of [...online]) listener();
    },
    exitPage() {
      const event = new Event("beforeunload", { cancelable: true });
      for (const listener of [...exit]) listener(event);
      return event;
    },
  };
}

export function manualEnvironment(options: {
  now?: number;
  areas?: MemoryAreas;
  visibility?: PageVisibility;
} = {}): ManualEnvironment {
  const clock = new ManualClock();
  if (options.now) clock.advanceTo(options.now);
  const areas = options.areas ?? {
    localStorage: new MemoryStorage(),
    sessionStorage: new MemoryStorage(),
  };
  const lifecycle = manualLifecycle(options.visibility ?? "visible");
  const timer = (id: unknown) => id as ReturnType<typeof setTimeout>;
  return {
    clock,
    areas,
    now: clock.now,
    setTimeout: (run, ms) => timer(clock.set(run, ms)),
    clearTimeout: clock.clear,
    setInterval: (run, ms) => timer(clock.repeat(run, ms)),
    clearInterval: clock.clear,
    lifecycle,
    storage: { area: (kind) => areas[kind], inPage: () => true },
    advance: (ms) => clock.advanceTo(clock.now() + ms),
    setVisibility: lifecycle.setVisibility,
    goOnline: lifecycle.goOnline,
    exitPage: lifecycle.exitPage,
  };
}
