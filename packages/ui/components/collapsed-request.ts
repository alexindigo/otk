// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActionControl,
  AttentionRequest,
  RequestLifetime,
} from "@otk/client";

export function requestControl(
  invoke: () => void,
  unavailable?: () => string | undefined,
): ActionControl {
  return {
    availability() {
      const reason = unavailable?.();
      return reason ? { available: false, reason } : { available: true };
    },
    subscribe: () => () => {},
    run() {
      if (!unavailable?.()) invoke();
      return Promise.resolve({ kind: "shown" });
    },
  };
}

/** A V2 compatible form and question share one request lifetime. */
export function collapsedRequest(
  row: RequestLifetime,
): AttentionRequest | undefined {
  if (row.state === "pending" && row.dismissed) {
    return row.permission ?? row.question ?? row.form;
  }
}
