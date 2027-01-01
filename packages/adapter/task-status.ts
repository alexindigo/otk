// SPDX-License-Identifier: LGPL-3.0-only
// Internal reducer helpers for open task and turn taxonomies; not re-exported.
import type { AdapterEvent } from "./events.ts";
import type { TaskFact } from "./facts.ts";

type TurnOutcome = Extract<AdapterEvent, { type: "turn.ended" }>["outcome"];

const settledTaskStatuses: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/**
 * A task is open unless its status is a known settled one. Unknown statuses
 * from future harnesses stay open, so turn settlement and runtime restarts
 * still close them instead of leaving them running forever.
 */
export function isOpenTaskStatus(status: TaskFact["status"]): boolean {
  return !settledTaskStatuses.has(status);
}

/**
 * Status given to an open turn-owned task when its turn ends. Known outcomes
 * keep their meaning (`refused` fails the task); an unknown outcome ends the
 * task as `interrupted`, the settled status that claims neither success nor
 * failure.
 */
export function turnTaskStatus(outcome: TurnOutcome): TaskFact["status"] {
  switch (outcome) {
    case "completed":
    case "interrupted":
    case "failed":
      return outcome;
    case "refused":
      return "failed";
    default:
      return "interrupted";
  }
}
