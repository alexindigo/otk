// SPDX-License-Identifier: LGPL-3.0-only
import type { ActionControl } from "@otk/client";

/** A dialog decision takes effect locally and synchronously. */
export function dialogAction(run: () => void): ActionControl {
  return {
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    run: () => {
      run();
      return Promise.resolve({ kind: "shown" });
    },
  };
}
