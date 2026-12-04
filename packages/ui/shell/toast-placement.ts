// SPDX-License-Identifier: LGPL-3.0-only

export function toastPlacement<T>(input: {
  root?: T;
  modal?: T;
  transcript?: T;
  sheet: boolean;
}): { mount: T | undefined; placement: "frame" | "transcript" } {
  if (input.modal !== undefined) {
    return { mount: input.modal, placement: "frame" };
  }
  if (!input.sheet && input.transcript !== undefined) {
    return { mount: input.transcript, placement: "transcript" };
  }
  return { mount: input.root, placement: "frame" };
}

export function mountToastLayer<T>(
  layer: T,
  set: (update: (current: T | undefined) => T | undefined) => void,
): () => void {
  set(() => layer);
  return function release() {
    set((current) => current === layer ? undefined : current);
  };
}
