// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, Storage, StorageWrite } from "@otk/contract";

const imported = "host/legacy-records-imported";
const retired = "host/legacy-records-retired";

export const DEFAULT_RETIRE_CHUNK_SIZE = 128;
export const DEFAULT_RETIRE_YIELD_MS = 15;

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    function finish() {
      signal.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(signal.reason);
    }
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** Retire only the verified imported namespace, yielding between bounded writes. */
export async function retireLegacyInstanceRecords(
  previous: Storage,
  current: Storage,
  call: Call,
  options?: { chunkSize?: number; yieldMs?: number },
): Promise<{ deleted: number; retired: boolean }> {
  call.signal.throwIfAborted();
  if ((await current.get({ key: imported }, call)).value !== true) {
    return { deleted: 0, retired: false };
  }
  if ((await current.get({ key: retired }, call)).value === true) {
    return { deleted: 0, retired: true };
  }
  const chunkSize = options?.chunkSize ?? DEFAULT_RETIRE_CHUNK_SIZE;
  const yieldMs = options?.yieldMs ?? DEFAULT_RETIRE_YIELD_MS;
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new TypeError("Expected positive legacy retirement chunkSize");
  }
  if (!Number.isSafeInteger(yieldMs) || yieldMs < 0) {
    throw new TypeError("Expected non-negative legacy retirement yieldMs");
  }
  let deleted = 0;
  for (;;) {
    call.signal.throwIfAborted();
    const page = await previous.scan({ limit: chunkSize }, call);
    if (!page.items.length) {
      await current.put({ key: retired, value: true }, call);
      return { deleted, retired: true };
    }
    await previous.batch({
      writes: page.items.map(({ key }) => ({ kind: "delete", key })),
    }, call);
    deleted += page.items.length;
    if (page.items.length === chunkSize && yieldMs > 0) {
      await waitAbortable(yieldMs, call.signal);
    }
  }
}

/** Copy retained records once before the adapter starts using the shared area. */
export async function importInstanceRecords(
  previous: Storage,
  current: Storage,
  call: Call,
): Promise<void> {
  if ((await current.get({ key: imported }, call)).value === true) return;
  let cursor: string | undefined;
  do {
    const page = await previous.scan({ cursor, limit: 64 }, call);
    const writes: StorageWrite[] = [];
    for (const { key, value } of page.items) {
      if ((await current.get({ key }, call)).value === undefined) {
        writes.push({ kind: "put", key, value });
      }
    }
    if (writes.length) await current.batch({ writes }, call);
    cursor = page.cursor;
  } while (cursor !== undefined);
  await current.put({ key: imported, value: true }, call);
}
