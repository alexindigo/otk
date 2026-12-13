// SPDX-License-Identifier: LGPL-3.0-only
import { reportDiagnostic } from "./diagnostics.ts";

type WebStorageArea = "localStorage" | "sessionStorage";
type StorageArea = WebStorageArea | "indexedDB";
let unavailable: StorageArea | undefined;
const listeners = new Set<(area: StorageArea) => void>();

function storageUnavailable(area: StorageArea) {
  if (unavailable) return;
  unavailable = area;
  for (const listener of listeners) {
    reportDiagnostic(() => listener(area), area);
  }
  listeners.clear();
}

/** Observe the first loss of browser persistence in this page, even during startup. */
export function onBrowserStorageUnavailable(
  listener: (area: StorageArea) => void,
): () => void {
  if (unavailable) {
    const area = unavailable;
    reportDiagnostic(() => listener(area), area);
  } else listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Only wrap storage I/O, never payload encoding or validation. Owners keep live state. */
export function tryStorageOperation<T>(
  run: () => T,
  area: WebStorageArea = "localStorage",
): T | undefined {
  try {
    return run();
  } catch {
    storageUnavailable(area);
  }
}

/** Resolving the property itself can throw when browser persistence is blocked. */
export function browserStorage(
  kind: WebStorageArea = "localStorage",
): Storage | null {
  const area = tryStorageOperation(() => globalThis[kind], kind);
  if (!area && typeof document !== "undefined") storageUnavailable(kind);
  return area ?? null;
}

/** A readable hint, not a guarantee of persistence or a reload receipt. */
export function browserStorageNotice(area: StorageArea): string {
  const retained = "Drafts won't survive a reload.";
  return area === "localStorage"
    ? `Browser storage is unavailable; Text size only applies to this page until reload. ${retained}`
    : `Browser storage is unavailable. ${retained}`;
}

/** Check whether IndexedDB is present without tripping unavailability notices. */
export function hasBrowserDatabase(): boolean {
  try {
    return typeof globalThis.indexedDB !== "undefined";
  } catch {
    return false;
  }
}

/** The Draft attachment adapter keeps the transaction and keyspace policy. */
export function openBrowserDatabase(
  name: string,
  version: number,
  upgrade: (db: IDBDatabase) => void,
): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = globalThis.indexedDB.open(name, version);
    request.onupgradeneeded = () => upgrade(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () =>
      reject(new Error("Draft attachment storage blocked"));
    request.onsuccess = () => resolve(request.result);
  }).catch((cause) => {
    storageUnavailable("indexedDB");
    throw cause;
  });
}
