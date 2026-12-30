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
  /** The browser's underlying network changed, when supported. */
  onNetworkChange?(listener: () => void): () => void;
  /** The page was shown, including restoration from the back-forward cache. */
  onPageShow?(listener: (persisted: boolean) => void): () => void;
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
  onNetworkChange: (listener) =>
    onGlobal(
      (globalThis.navigator as { connection?: EventTarget } | undefined)
        ?.connection,
      "change",
      listener,
    ),
  onPageShow: (listener) =>
    onGlobal(
      globalThis,
      "pageshow",
      (event) => listener(Boolean((event as PageTransitionEvent).persisted)),
    ),
  onPageHide: (listener) => onGlobal(globalThis, "pagehide", listener),
  onPageExit: (listener) => onGlobal(globalThis, "beforeunload", listener),
};

/** Network-return hints share one owner lifetime, independent of outage phase. */
export function observeNetworkReturn(
  lifecycle: ClientLifecycle,
  onReturn: (reason: "online" | "visible" | "network" | "pageshow") => void,
): () => void {
  const releases = [
    lifecycle.onOnline(() => onReturn("online")),
    lifecycle.onVisibilityChange(() => {
      if (lifecycle.visibility() === "visible") onReturn("visible");
    }),
    lifecycle.onNetworkChange?.(() => onReturn("network")),
    lifecycle.onPageShow?.((persisted) => {
      if (persisted) onReturn("pageshow");
    }),
  ];
  return () => {
    for (const release of releases) release?.();
  };
}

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
