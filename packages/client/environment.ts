// SPDX-License-Identifier: LGPL-3.0-only
/** The client's clock, timers, page lifecycle and storage as one input.
 * Owners take it instead of reading browser globals; production uses
 * `browserEnvironment()`, tests drive a manual one. */
import {
  type EnvironmentStorage,
  pageStorage,
  type StorageEnvironment,
} from "./browser-storage.ts";

export type EnvironmentTimer = ReturnType<typeof setTimeout>;
export type PageVisibility = "visible" | "hidden";

/** What the page tells the client about its lifetime. */
export interface ClientLifecycle {
  /** The page's visibility, or undefined when no document hosts the client. */
  visibility(): PageVisibility | undefined;
  onVisibilityChange(
    listener: () => void,
    options?: { signal?: AbortSignal },
  ): () => void;
  onOnline(listener: () => void): () => void;
  /** The page is hidden or navigated away (`pagehide`). */
  onPageHide?(listener: () => void): () => void;
  /** The page is about to unload (`beforeunload`). */
  onPageExit(listener: (event: Event) => void): () => void;
}

export interface ClientEnvironment extends StorageEnvironment {
  now(): number;
  setTimeout(run: () => void, ms: number): EnvironmentTimer;
  clearTimeout(timer: EnvironmentTimer | undefined): void;
  setInterval(run: () => void, ms: number): EnvironmentTimer;
  clearInterval(timer: EnvironmentTimer | undefined): void;
  readonly lifecycle: ClientLifecycle;
  readonly storage: EnvironmentStorage;
}

/** Subscribe to a global event for as long as the returned release is held. */
function onGlobal(
  target: EventTarget | undefined,
  type: string,
  listener: (event: Event) => void,
  signal?: AbortSignal,
): () => void {
  target?.addEventListener(type, listener, signal ? { signal } : undefined);
  return () => target?.removeEventListener(type, listener);
}

const pageLifecycle: ClientLifecycle = {
  visibility: () => globalThis.document?.visibilityState,
  onVisibilityChange: (listener, options) =>
    onGlobal(
      globalThis.document,
      "visibilitychange",
      listener,
      options?.signal,
    ),
  onOnline: (listener) => onGlobal(globalThis, "online", listener),
  onPageHide: (listener) => onGlobal(globalThis, "pagehide", listener),
  onPageExit: (listener) => onGlobal(globalThis, "beforeunload", listener),
};

/** The page itself. Globals are resolved at each use, exactly as owners did
 * before, so one instance serves the whole page. */
const page: ClientEnvironment = {
  now: () => Date.now(),
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (timer) => clearTimeout(timer),
  setInterval: (run, ms) => setInterval(run, ms),
  clearInterval: (timer) => clearInterval(timer),
  lifecycle: pageLifecycle,
  storage: pageStorage,
};

/** The production default: the browser page's globals. */
export function browserEnvironment(): ClientEnvironment {
  return page;
}
