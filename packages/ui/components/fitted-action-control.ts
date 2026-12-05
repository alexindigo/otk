// SPDX-License-Identifier: LGPL-3.0-only
import type { ActionControl } from "@otk/client";

/** The menu and full-width row borrow the same action and availability. */
export function fittedActionControl(
  current: () => { disabled?: boolean; run(): void },
): ActionControl {
  return {
    availability: () =>
      current().disabled
        ? { available: false, reason: "This action is unavailable." }
        : { available: true },
    subscribe: () => () => {},
    run() {
      return new Promise((resolve) => {
        current().run();
        resolve({ kind: "shown" });
      });
    },
  };
}
