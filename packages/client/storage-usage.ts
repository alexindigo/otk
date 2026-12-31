// SPDX-License-Identifier: LGPL-3.0-only
import type { StorageUsage } from "@otk/protocol";
import { formatBytes, metaList } from "./format.ts";
import { createState, type StateFactory } from "./state.ts";
import { RequestFailure } from "./failures.ts";

export interface StorageUsageView {
  tag: "idle" | "loading" | "ready" | "unsupported" | "failed";
  usage?: StorageUsage;
  error?: string;
}
export interface StorageUsageOwner {
  readonly state: StorageUsageView;
  readonly checkedAt: number | undefined;
  load(): Promise<void>;
  refresh(): Promise<void>;
  stop(): void;
}
export interface StorageUsageConnection {
  readonly generation: unknown;
  readonly connected: boolean;
  read(signal: AbortSignal): Promise<StorageUsage>;
  subscribe(listener: () => void): () => void;
}

/** Older servers reject before admission, without a feature capability flag. */
export function isStorageUsageUnsupported(cause: unknown): boolean {
  const code = cause instanceof RequestFailure ? cause.failure.code : undefined;
  const message = cause instanceof Error ? cause.message : "";
  return code === "method" || code === "method-not-found" ||
    code === "method_not_found" ||
    /^(?:Unknown method|Method not found)(?::|\b)/i.test(message);
}

/** One server's on-demand read, with no background polling or global feedback. */
export function createStorageUsage(
  connection: StorageUsageConnection,
  now: () => number = Date.now,
  factory: StateFactory = createState,
): StorageUsageOwner {
  let value: StorageUsageView = { tag: "idle" };
  const store = factory({ revision: 0 });
  let generation = connection.generation, revision = 0, stopped = false;
  let connected = connection.connected;
  let checkedAt: number | undefined;
  let pending: { work: Promise<void>; abort: AbortController } | undefined;
  function update(next: StorageUsageView): void {
    value = next;
    store.update((draft) => {
      draft.revision++;
    });
  }
  function synchronize(): void {
    if (stopped) return;
    if (
      Object.is(generation, connection.generation) &&
      connected === connection.connected
    ) return;
    generation = connection.generation;
    connected = connection.connected;
    revision++;
    pending?.abort.abort();
    pending = undefined;
    checkedAt = undefined;
    update({ tag: "idle" });
  }
  const release = connection.subscribe(synchronize);
  function read(): Promise<void> {
    synchronize();
    if (stopped) return Promise.resolve();
    if (pending) return pending.work;
    if (!connection.connected) {
      update({ tag: "failed", error: "Storage usage unavailable" });
      return Promise.resolve();
    }
    const at = ++revision, key = generation, abort = new AbortController();
    const usage = value.usage;
    function current(): boolean {
      synchronize();
      return !stopped && at === revision &&
        Object.is(key, connection.generation);
    }
    const work = Promise.resolve().then(() => {
      if (abort.signal.aborted) return;
      return connection.read(abort.signal);
    }).then((result) => {
      if (!current() || !result) return;
      checkedAt = now();
      update({ tag: "ready", usage: result });
    }).catch((cause: unknown) => {
      if (!current()) return;
      checkedAt = now();
      update(
        isStorageUsageUnsupported(cause)
          ? { tag: "unsupported" }
          : { tag: "failed", usage, error: "Storage usage unavailable" },
      );
    }).finally(() => {
      if (current()) pending = undefined;
    });
    pending = { work, abort };
    update({ tag: "loading", usage });
    return work;
  }
  return {
    get state() {
      void store.state.revision;
      return value;
    },
    get checkedAt() {
      return checkedAt;
    },
    load() {
      synchronize();
      return value.tag === "idle" ? read() : pending?.work ?? Promise.resolve();
    },
    refresh: read,
    stop() {
      if (stopped) return;
      stopped = true;
      revision++;
      pending?.abort.abort();
      pending = undefined;
      release();
    },
  };
}

/** Omit unknown contributors, never substitute zero for an unavailable file. */
export function formatStorageUsageSummary(usage: StorageUsage): string {
  const data = usage.userData;
  const indexes = usage.instances.flatMap((instance) =>
    [instance.digest, instance.reader].filter((value) =>
      value?.state === "available"
    )
  );
  const indexBytes = indexes.reduce(
    (total, value) =>
      value?.state === "available"
        ? total + value.databaseBytes + value.walBytes
        : total,
    0,
  );
  return metaList([
    data.state === "available"
      ? `${formatBytes(data.databaseBytes + data.walBytes)} OTK`
      : "OTK unavailable",
    indexes.length ? `${formatBytes(indexBytes)} index` : undefined,
  ]);
}

/** Settings borrows a presentation; it never owns acquisition or read state. */
export function storageUsagePresentation(
  state: StorageUsageView | undefined,
): { text: string; action?: "Refresh" | "Retry"; busy: boolean } | undefined {
  if (!state || state.tag === "idle" || state.tag === "unsupported") return;
  if (state.tag === "failed") {
    return { text: "Unavailable", action: "Retry", busy: false };
  }
  return state.usage
    ? {
      text: formatStorageUsageSummary(state.usage),
      action: "Refresh",
      busy: state.tag === "loading",
    }
    : { text: "Checking...", busy: true };
}
