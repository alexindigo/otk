// SPDX-License-Identifier: LGPL-3.0-only
import type { Feedback } from "./failures.ts";
/** Absence can only be presented once the owner has an answer for this scope. */
export type CollectionState = "loading" | "empty" | "items";

/** A read reports an outcome independently of the data it can still show. */
export type ReadState<T> =
  | { tag: "loading"; value?: T }
  | { tag: "ready" | "empty"; value: T }
  | { tag: "failed"; value?: T; cause: Feedback }
  | { tag: "unsupported"; value?: never };

export function collectionState(
  answered: boolean,
  count: number,
): CollectionState {
  return count > 0 ? "items" : answered ? "empty" : "loading";
}
