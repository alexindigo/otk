// SPDX-License-Identifier: LGPL-3.0-only
import {
  aggregateTurnPathBadges,
  isStopFoldBreakout,
  partitionProgressiveTurnSteps,
  shouldShowEmptyProsePlaceholder,
  shouldShowReplyRow,
  sumKnown,
  type TurnPathStop,
  turnPathStopCount,
} from "@otk/client";

export {
  isStopFoldBreakout,
  partitionProgressiveTurnSteps,
  shouldShowEmptyProsePlaceholder,
  shouldShowReplyRow,
  turnPathStopCount,
};

export function summarizeTurnStepStops(
  stops: readonly Pick<
    TurnPathStop,
    | "kind"
    | "occurrenceCount"
    | "skills"
    | "records"
    | "toolDetails"
    | "durationMs"
    | "completion"
  >[],
) {
  const steps = stops.filter((stop) => !stop.completion);
  return {
    count: steps.reduce((count, stop) => count + turnPathStopCount(stop), 0),
    durationMs: sumKnown(steps.map((stop) => stop.durationMs)),
    badges: aggregateTurnPathBadges(steps),
  };
}
