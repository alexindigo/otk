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

/** The reply and its leading native rows share one chronological step run. */
export function preReplyTurnPathStops(
  leading: readonly TurnPathStop[] = [],
  own: readonly TurnPathStop[] = [],
): readonly TurnPathStop[] {
  return leading.length ? [...leading, ...own] : own;
}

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
