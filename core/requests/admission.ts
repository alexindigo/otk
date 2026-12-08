// SPDX-License-Identifier: LGPL-3.0-only
import type { RpcExecutionPolicy } from "./types.ts";
import { ExecutionFailure } from "./failures.ts";

export type RequestLane = "action" | "foreground" | "background";

/** Reloadable work may opt into foreground service; effects cannot opt out. */
export function requestLane(
  policy: Pick<RpcExecutionPolicy<never, unknown>, "kind" | "foreground">,
): RequestLane {
  switch (policy.kind) {
    case "local":
    case "prepared-local":
    case "native":
      return "action";
    case "read":
    case "lease":
      return policy.foreground ? "foreground" : "background";
  }
}

/** Only reloadable background work can be refused for contention. */
export function admitBackgroundRead(
  lane: "background",
  overBudget: boolean,
): void {
  if (lane !== "background") throw new TypeError("Not background work");
  if (overBudget) {
    throw new ExecutionFailure({
      code: "request.capacity",
      retry: "same-intent",
    });
  }
}
