// SPDX-License-Identifier: LGPL-3.0-only
// Internal reducer helpers for request and task lifetimes; not re-exported.
import type { AdapterEvent } from "./events.ts";
import type { RequestOffer, TaskFact } from "./facts.ts";
import type { TurnID } from "./ids.ts";

type Restart = Extract<AdapterEvent, { type: "runtime.restarted" }>;
type Invalidation = Extract<AdapterEvent, { type: "transcript.invalid" }>;
type Owned = Pick<RequestOffer | TaskFact, "lifetime" | "runtimeID">;

/**
 * Whether a restart ended the incarnation `runtimeID`: exactly the previous
 * runtime when the event names it, otherwise every runtime but the new one.
 */
export function endedByRestart(
  runtimeID: string | undefined,
  event: Pick<Restart, "previousRuntimeID" | "runtimeID">,
): boolean {
  if (runtimeID === event.runtimeID) return false;
  return event.previousRuntimeID === undefined ||
    runtimeID === event.previousRuntimeID;
}

/** Only callback requests and runtime tasks live and die with their runtime. */
export function isRuntimeOwned({ lifetime }: Owned): boolean {
  return lifetime === "callback" || lifetime === "runtime";
}

export function expiresOnRestart(
  item: Owned,
  event: Pick<Restart, "previousRuntimeID" | "runtimeID">,
): boolean {
  return isRuntimeOwned(item) && endedByRestart(item.runtimeID, event);
}

/**
 * Whether an invalidation rewrote history, which ends `message` requests.
 * Losing the stream position alone ("gap") does not; for any other reason a
 * changed `historyRevision` tells.
 */
export function isHistoryRewrite(
  event: Pick<Invalidation, "reason" | "historyRevision">,
  knownRevision: string | undefined,
): boolean {
  switch (event.reason) {
    case "compaction":
    case "revert":
    case "branch":
      return true;
    default:
      return knownRevision !== undefined &&
        knownRevision !== event.historyRevision;
  }
}

/** A turn settles only the turn-lifetime tasks that name it. */
export function isOwnedByTurn(
  task: Pick<TaskFact, "lifetime" | "turnID">,
  turnID: TurnID,
): boolean {
  return task.lifetime === "turn" && task.turnID === turnID;
}
