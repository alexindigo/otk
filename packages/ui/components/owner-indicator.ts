// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ActionControl,
  ExecutionIndicator,
  OwnerDetails,
} from "@otk/client";
import { countLabel } from "@otk/client";
import {
  effectiveExecutionStatus,
  executionStatuses,
} from "./execution-status.ts";

/** Shared fact-help and card header presentation; no view-owned formatting. */
export function ownerIndicatorView(owner: ExecutionIndicator, details = false) {
  const effective = effectiveExecutionStatus(owner.status, owner.drain);
  const status = effective ? executionStatuses[effective] : undefined;
  const blocked = effective === "drain-blocked";
  const sessions = owner.count === undefined
    ? undefined
    : countLabel(owner.count, "session");
  const missing = blocked && owner.drain?.missingModels?.length
    ? `Missing: ${owner.drain.missingModels.join(", ")}`
    : undefined;
  return {
    effective,
    led: status?.led,
    blocked,
    help: {
      name: owner.name,
      details: [
        status?.word,
        missing,
        sessions,
        blocked
          ? "Click for details"
          : details
          ? "Click for providers & usage"
          : "Click for details",
      ]
        .filter(Boolean).join(", "),
      source: owner.source,
    },
    host: owner.kind === "host-custom",
  };
}

export function ownerDetailsRefreshAction(
  details: OwnerDetails,
): ActionControl {
  return {
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    async run() {
      await details.refresh();
      return { kind: "shown" };
    },
  };
}
