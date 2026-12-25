// SPDX-License-Identifier: LGPL-3.0-only
import { reportDiagnostic } from "./diagnostics.ts";

export type WebStorageArea = "localStorage" | "sessionStorage";
type StorageArea = WebStorageArea | "indexedDB";

/** Where one client environment's web storage areas come from. */
export interface EnvironmentStorage {
  /** Resolve an area; resolving can throw when persistence is blocked. */
  area(kind: WebStorageArea): Storage | undefined;
  /** A browser page hosts this client (the runtime's own storage does not count). */
  inPage(): boolean;
}
/** The storage part of a client environment. */
export interface StorageEnvironment {
  readonly storage: EnvironmentStorage;
}

/** The page's own storage: globals, resolved at each use as before. */
export const pageStorage: EnvironmentStorage = {
  area: (kind) => globalThis[kind],
  inPage: () => typeof document !== "undefined",
};
const pageStorageEnvironment: StorageEnvironment = { storage: pageStorage };

type Availability = {
  unavailable?: StorageArea;
  listeners: Set<(area: StorageArea) => void>;
};
/** The first loss of persistence is per environment (one page = one state). */
const availability = new WeakMap<EnvironmentStorage, Availability>();
function availabilityOf(storage: EnvironmentStorage): Availability {
  let state = availability.get(storage);
  if (!state) availability.set(storage, state = { listeners: new Set() });
  return state;
}

function storageUnavailable(
  area: StorageArea,
  environment: StorageEnvironment = pageStorageEnvironment,
) {
  const state = availabilityOf(environment.storage);
  if (state.unavailable) return;
  state.unavailable = area;
  for (const listener of state.listeners) {
    reportDiagnostic(() => listener(area), area);
  }
  state.listeners.clear();
}

/** Observe the first loss of browser persistence in this page, even during startup. */
export function onBrowserStorageUnavailable(
  listener: (area: StorageArea) => void,
  environment: StorageEnvironment = pageStorageEnvironment,
): () => void {
  const state = availabilityOf(environment.storage);
  if (state.unavailable) {
    const area = state.unavailable;
    reportDiagnostic(() => listener(area), area);
  } else state.listeners.add(listener);
  return () => state.listeners.delete(listener);
}

/** Only wrap storage I/O, never payload encoding or validation. Owners keep live state. */
export function tryStorageOperation<T>(
  run: () => T,
  area: WebStorageArea = "localStorage",
  environment: StorageEnvironment = pageStorageEnvironment,
): T | undefined {
  try {
    return run();
  } catch {
    storageUnavailable(area, environment);
  }
}

/** Resolving the property itself can throw when browser persistence is blocked. */
export function browserStorage(
  kind: WebStorageArea = "localStorage",
  environment: StorageEnvironment = pageStorageEnvironment,
): Storage | null {
  const { storage } = environment;
  const area = tryStorageOperation(() => storage.area(kind), kind, environment);
  if (!area && storage.inPage()) storageUnavailable(kind, environment);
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
