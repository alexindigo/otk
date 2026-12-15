// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal, onSettled } from "solid-js";

export function bindRequestResponse<T>(
  read: () => T,
  subscribe?: (listener: () => void) => () => void,
): () => T {
  const [revision, update] = createSignal(0);
  function invalidate() {
    update((value) => value + 1);
  }
  onSettled(() => {
    const release = subscribe?.(invalidate);
    invalidate();
    return release;
  });
  return function response() {
    revision();
    return read();
  };
}
