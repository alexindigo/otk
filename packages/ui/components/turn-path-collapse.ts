// SPDX-License-Identifier: LGPL-3.0-only
import {
  aggregateTurnPathBadges,
  isStopFoldBreakout,
  partitionProgressiveTurnSteps,
  shouldShowEmptyProsePlaceholder,
  shouldShowReplyRow,
  summarizeTurnStepTiming,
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
  stops: readonly (
    & Pick<
      TurnPathStop,
      | "kind"
      | "occurrenceCount"
      | "skill"
      | "skills"
      | "records"
      | "toolDetails"
      | "durationMs"
      | "startedAt"
      | "completion"
    >
    & Partial<Pick<TurnPathStop, "label" | "detail" | "preview">>
  )[],
) {
  const steps = stops.filter((stop) => !stop.completion);
  return {
    count: steps.reduce((count, stop) => count + turnPathStopCount(stop), 0),
    ...summarizeTurnStepTiming(steps),
    badges: aggregateTurnPathBadges(steps),
  };
}
