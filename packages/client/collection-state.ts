// SPDX-License-Identifier: LGPL-3.0-only
import type { Feedback } from "./failures.ts";
/** Absence can only be presented once the owner has an answer for this scope. */
export type CollectionState = "loading" | "empty" | "items";

/** A read reports an outcome independently of the data it can still show. */
export type ReadState<T> =
  | { tag: "loading"; value?: T; refreshing?: boolean }
  | { tag: "ready" | "empty"; value: T }
  | { tag: "failed"; value?: T; cause: Feedback }
  | { tag: "unsupported"; value?: never };

/** Whether a read state should render a blocking loading indicator (false during
 * silent background revalidation of already-rendered cached/last-good rows). */
export function isReadStateBusy<T>(state: ReadState<T>): boolean {
  return state.tag === "loading" && state.refreshing !== true;
}

export function collectionState(
  answered: boolean,
  count: number,
): CollectionState {
  return count > 0 ? "items" : answered ? "empty" : "loading";
}

/** What a pane without items says. A failed read is never reported as empty. */
export function emptyPaneState(
  state: CollectionState,
  failed: boolean,
): "failed" | "empty" | "loading" {
  return failed ? "failed" : state === "empty" ? "empty" : "loading";
}

/** Whether an older-page control (or its progress) shows. After a failed older
 * page it stays, so that read can be retried even with no rows yet. */
export function olderPageVisible(input: {
  state?: CollectionState;
  failed: boolean;
  exhausted: boolean;
}): boolean {
  return input.state === "loading" ? !input.failed : !input.exhausted;
}
