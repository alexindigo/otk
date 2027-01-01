// SPDX-License-Identifier: LGPL-3.0-only

/** What a sink says about one event it took. */
export interface PacedReceipt {
  /** Present when the sender should wait before it sends more. */
  readonly ready?: Promise<void>;
}

/** The one way out for a start's events; keeps them in order. */
export interface EventOutlet<Event> {
  /** Sends the event now, or after those already held back. Never waits. */
  emit(event: Event): void;
  /**
   * Pending while the sink asks to wait or events are held back. A reader of
   * the native stream awaits it before the next frame; calls do not.
   */
  readonly ready: Promise<void> | undefined;
}

/** Waits until `work` settles either way or the signal aborts. */
export async function settledOrAborted(
  work: Promise<unknown>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = () => resolve();
  signal.addEventListener("abort", done, { once: true });
  void work.then(done, done);
  await promise;
  signal.removeEventListener("abort", done);
}

/**
 * Holds events back while the sink asks to wait, so that what a call causes in
 * the meantime neither overtakes them nor adds to the sink's load. What is
 * still held when the signal aborts ends with that start.
 */
export function createEventOutlet<Event>(
  send: (event: Event) => PacedReceipt,
  signal: AbortSignal,
): EventOutlet<Event> {
  const held: Event[] = [];
  let ready: Promise<void> | undefined;

  async function resume(asked: Promise<void>) {
    await settledOrAborted(asked, signal);
    while (held.length && !signal.aborted) {
      const receipt = send(held.shift()!);
      if (receipt.ready) await settledOrAborted(receipt.ready, signal);
    }
    held.length = 0;
    ready = undefined;
  }

  return {
    emit(event) {
      if (signal.aborted) return;
      if (ready) {
        held.push(event);
        return;
      }
      const receipt = send(event);
      if (receipt.ready) ready = resume(receipt.ready);
    },
    get ready() {
      return ready;
    },
  };
}
