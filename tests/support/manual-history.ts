// SPDX-License-Identifier: LGPL-3.0-only
/** Page history and location held in memory, for runtimes built without a
 * browser page. Traversal notifies the listener as `popstate` would. */
import type { NavigationEnvironment } from "@otk/client";

export interface ManualHistory extends NavigationEnvironment {
  /** Every URL pushed, in order. */
  readonly pushes: readonly string[];
}

export function manualHistory(hash = ""): ManualHistory {
  const location = { hash, pathname: "/", search: "" };
  const stack: { state: unknown; hash: string }[] = [{ state: null, hash }];
  const pushes: string[] = [];
  let at = 0;
  let listener: (() => void) | undefined;
  const hashFrom = (url: string | URL | null | undefined) =>
    url == null ? location.hash : new URL(String(url), "http://page.test").hash;
  return {
    location,
    pushes,
    history: {
      get state() {
        return stack[at].state;
      },
      replaceState(state, _unused, url) {
        location.hash = hashFrom(url);
        stack[at] = { state, hash: location.hash };
      },
      pushState(state, _unused, url) {
        pushes.push(String(url));
        location.hash = hashFrom(url);
        stack.splice(++at, Infinity, { state, hash: location.hash });
      },
      go(delta = 0) {
        if (!stack[at + delta]) return;
        at += delta;
        location.hash = stack[at].hash;
        listener?.();
      },
    },
    listen(changed) {
      listener = changed;
      return () => {
        listener = undefined;
      };
    },
  };
}
