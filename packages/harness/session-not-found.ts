// SPDX-License-Identifier: LGPL-3.0-only
/** Adapters mark native's own verdict that a session does not exist. Core
 * reads the mark without knowing adapter failure classes. A missing message,
 * an unavailable owner or a transport error is never marked. */
const marker = Symbol.for("otk.session-not-found");

export function markSessionNotFound<T extends object>(cause: T): T {
  Object.defineProperty(cause, marker, { value: true });
  return cause;
}

export function isSessionNotFound(cause: unknown): boolean {
  for (let current = cause, depth = 0; depth < 8; depth++) {
    if (!current || typeof current !== "object") return false;
    if ((current as Record<symbol, unknown>)[marker] === true) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
