// SPDX-License-Identifier: LGPL-3.0-only
import { preserveFailure, randomID } from "@otk/protocol";
import { actionFeedback, presentFailure } from "./failure-features.ts";
import type { Feedback } from "./failures.ts";
import { createState, type StateFactory } from "./state.ts";

export type CatalogState<T> =
  | { tag: "unsupported" | "first-loading"; value?: never }
  | { tag: "ready" | "refreshing"; value: T }
  | { tag: "failed"; cause: Feedback; value?: T };

export function catalogPending(state: CatalogState<unknown>): boolean {
  return state.tag === "first-loading" || state.tag === "refreshing";
}

export function catalogChoices<T>(state: CatalogState<T>): T | undefined {
  return state.tag === "ready" || state.tag === "refreshing"
    ? state.value
    : undefined;
}

/** Read status is independent of the rows that a consumer can already show. */
export function catalogReadFeedback(
  read: CatalogOwner<unknown> | undefined,
  label: string,
  report?: (cause: unknown) => void,
): Feedback | undefined {
  const state = read?.state;
  if (!read || !state) return;
  if (catalogPending(state)) {
    return { kind: "pending", text: `Loading ${label}...` };
  }
  if (state.tag === "failed") {
    return {
      ...state.cause,
      action: {
        label: "Retry",
        description: `Load ${label} again.`,
        run: () => {
          const active = read.state;
          if (
            active.tag !== "failed" ||
            !(active.cause === state.cause ||
              (state.cause.diagnosticID &&
                active.cause.diagnosticID === state.cause.diagnosticID))
          ) return;
          void read.refresh().catch((cause) => report?.(cause));
        },
      },
    };
  }
}
export interface CatalogConnection {
  key: unknown;
  connected: boolean;
  available: boolean;
}
/** One session/directory's resource, shared by all catalog consumers. */
export interface CatalogOwner<T> {
  readonly state: CatalogState<T>;
  subscribe(listener: (state: CatalogState<T>) => void): () => void;
  connect(connection?: CatalogConnection): void;
  /** Join acquisition; settlement is not proof of a usable value. */
  settle(): Promise<CatalogState<T>>;
  refresh(): Promise<void>;
  dispose(): void;
}

export interface CatalogBinding<T> extends CatalogOwner<T> {
  bind(owner: CatalogOwner<T>): void;
}
/** A stable borrowed view across folder resolution; values stay with their owner. */
export function createCatalogBinding<T>(
  factory: StateFactory = createState,
): CatalogBinding<T> {
  const store = factory({ revision: 0 });
  const empty: CatalogState<T> = { tag: "unsupported" };
  let current: CatalogOwner<T> | undefined, stop: (() => void) | undefined;
  let alive = true, version = 0;
  let changed = Promise.withResolvers<void>();
  const notify = () =>
    store.update((s) => {
      s.revision++;
    });
  const invalidate = () => {
    version++;
    changed.resolve();
    changed = Promise.withResolvers<void>();
  };
  const binding: CatalogBinding<T> = {
    get state() {
      void store.state.revision;
      return current?.state ?? empty;
    },
    subscribe: (listener) => store.subscribe(() => listener(binding.state)),
    connect: (connection) => current?.connect(connection),
    bind(owner) {
      if (!alive || current === owner) return;
      stop?.();
      const previous = current;
      current = owner;
      stop = owner.subscribe(notify);
      invalidate();
      previous?.dispose();
      notify();
    },
    async settle() {
      while (alive && current) {
        const at = version;
        await Promise.race([current.settle(), changed.promise]);
        if (at === version) break;
      }
      return binding.state;
    },
    async refresh() {
      if (!alive || !current) return;
      const at = version;
      await Promise.race([current.refresh(), changed.promise]);
      if (at !== version) await binding.settle();
    },
    dispose() {
      if (!alive) return;
      alive = false;
      stop?.();
      const previous = current;
      current = undefined;
      invalidate();
      previous?.dispose();
      notify();
    },
  };
  return binding;
}

export function createCatalogResource<T>(options: {
  connection(): CatalogConnection;
  load(signal: AbortSignal): Promise<T>;
  factory?: StateFactory;
}): CatalogOwner<T> {
  let current: CatalogState<T> = { tag: "unsupported" };
  // Keep reads invocation-current even with a deferred framework notification.
  const store = (options.factory ?? createState)({ revision: 0 });
  const update = (state: CatalogState<T>) => {
    current = state;
    store.update((state) => {
      state.revision++;
    });
  };
  let alive = true, generation = 0, attempted = -1;
  let connection: CatalogConnection | undefined;
  let pending: {
    generation: number;
    work: Promise<void>;
    abort: AbortController;
  } | undefined;
  let changed!: () => void;
  let invalidated = new Promise<void>((resolve) => {
    changed = resolve;
  });
  const refresh = (): Promise<void> => {
    if (!alive || !connection?.connected || !connection.available) {
      return Promise.resolve();
    }
    if (pending?.generation === generation) return pending.work;
    const at = generation, abort = new AbortController();
    attempted = at;
    const work = Promise.resolve().then(() => {
      if (abort.signal.aborted) throw new Error("Catalog request cancelled");
      return options.load(abort.signal);
    }).then((value) => {
      connect();
      if (alive && at === generation) {
        update({ tag: "ready", value });
      }
    }).catch((error: unknown) => {
      connect();
      if (alive && at === generation) {
        update({
          tag: "failed",
          cause: actionFeedback(error) ??
            presentFailure(preserveFailure(error, {
              code: "native.unavailable",
              retry: "same-intent",
              diagnosticID: randomID(),
            })),
          value: current.value,
        });
      }
    }).finally(() => {
      if (alive && at === generation) {
        pending = undefined;
      }
    });
    pending = { generation: at, work, abort };
    // Reserve the shared work before notifying synchronous consumers.
    update(
      current.value === undefined
        ? { tag: "first-loading" }
        : { tag: "refreshing", value: current.value },
    );
    return work;
  };
  const connect = (next = options.connection()) => {
    if (!alive) return;
    if (
      connection && Object.is(next.key, connection.key) &&
      next.connected === connection.connected &&
      next.available === connection.available
    ) return;
    const identityChanged = !connection || !Object.is(connection.key, next.key);
    connection = { ...next };
    generation++;
    pending?.abort.abort();
    pending = undefined;
    attempted = -1;
    changed();
    invalidated = new Promise<void>((resolve) => {
      changed = resolve;
    });
    const value = identityChanged ? undefined : current.value;
    current = !next.available
      ? { tag: "unsupported" }
      : value === undefined
      ? { tag: "first-loading" }
      : { tag: "refreshing", value };
    if (!next.connected || !next.available) update(current);
    void refresh();
  };
  return {
    get state() {
      void store.state.revision;
      return current;
    },
    subscribe: (listener) => store.subscribe(() => listener(current)),
    connect,
    async settle() {
      while (alive) {
        connect();
        if (!connection?.connected || !connection.available) break;
        const at = generation;
        await Promise.race([
          pending?.generation === at
            ? pending.work
            : attempted === at
            ? Promise.resolve()
            : refresh(),
          invalidated,
        ]);
        connect();
        if (at === generation && !catalogPending(current)) break;
      }
      return current;
    },
    refresh() {
      connect();
      return refresh();
    },
    dispose() {
      alive = false;
      generation++;
      pending?.abort.abort();
      pending = undefined;
      changed();
    },
  };
}
