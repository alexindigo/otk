// SPDX-License-Identifier: LGPL-3.0-only
/** Interrupting a reply from the keyboard takes two presses in one window. */
import {
  browserEnvironment,
  type ClientEnvironment,
  type EnvironmentTimer,
} from "./environment.ts";

const INTERRUPT_WINDOW_MS = 5000;

export interface InterruptConfirmation {
  /** Arms the window, or interrupts when the window is already open. */
  press(): Promise<void>;
  /** Close the window without interrupting. */
  reset(): void;
  /** Final: clears the timer; a later press does nothing. */
  dispose(): void;
}

export function createInterruptConfirmation(options: {
  interrupt(): Promise<void>;
  /** The window opened or closed. */
  armed(value: boolean): void;
  environment?: Pick<ClientEnvironment, "now" | "setTimeout" | "clearTimeout">;
}): InterruptConfirmation {
  const environment = options.environment ?? browserEnvironment();
  let deadline = 0, disposed = false;
  let timer: EnvironmentTimer | undefined;
  const close = () => {
    deadline = 0;
    environment.clearTimeout(timer);
    timer = undefined;
  };
  const reset = () => {
    close();
    options.armed(false);
  };
  return {
    async press() {
      if (disposed) return;
      // Timers can run late, so the clock decides whether the window is open.
      if (environment.now() < deadline) {
        reset();
        return await options.interrupt();
      }
      close();
      deadline = environment.now() + INTERRUPT_WINDOW_MS;
      options.armed(true);
      timer = environment.setTimeout(reset, INTERRUPT_WINDOW_MS);
    },
    reset,
    dispose() {
      disposed = true;
      close();
    },
  };
}
