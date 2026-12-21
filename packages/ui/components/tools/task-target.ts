// SPDX-License-Identifier: LGPL-3.0-only
import type { TaskCall } from "@otk/protocol";

export function taskToolTarget(
  call: Pick<TaskCall, "agent" | "status">,
): string {
  return call.agent ||
    (call.status === "pending" ? "subagent" : "Unknown agent");
}
