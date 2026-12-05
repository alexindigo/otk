// SPDX-License-Identifier: LGPL-3.0-only

interface BackdropGesture {
  press(id: number, occurrence: object | undefined, backdrop: boolean): void;
  release(id: number, backdrop: boolean): void;
  click(backdrop: boolean): object | undefined;
  cancel(): void;
}

/** Bind the press, release and click to one invocation and one pointer. */
export function createBackdropGesture(): BackdropGesture {
  let pressed: { id: number; occurrence: object } | undefined;
  let released: object | undefined;
  return {
    press(id, occurrence, backdrop) {
      released = undefined;
      pressed = backdrop && occurrence ? { id, occurrence } : undefined;
    },
    release(id, backdrop) {
      released = backdrop && pressed?.id === id
        ? pressed.occurrence
        : undefined;
      pressed = undefined;
    },
    click(backdrop) {
      const occurrence = released;
      released = undefined;
      return backdrop ? occurrence : undefined;
    },
    cancel() {
      pressed = undefined;
      released = undefined;
    },
  };
}
