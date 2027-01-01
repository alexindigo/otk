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

/** A native reply's leading work belongs only to its first question slice. */
export function questionTurnLeadingWork<Row>(
  index: number,
  input: {
    leadingOwner?: string;
    leadingStops?: readonly TurnPathStop[];
    renderLeadingRows?(): Row;
  },
  sliceOwner: string,
): {
  ownerID: string;
  leadingStops?: readonly TurnPathStop[];
  renderLeadingRows?(): Row;
} {
  return index === 0
    ? {
      ownerID: input.leadingOwner ?? sliceOwner,
      leadingStops: input.leadingStops,
      renderLeadingRows: input.renderLeadingRows,
    }
    : { ownerID: sliceOwner };
}

/** Only the final question slice of a tail reply is a tail run. */
export function questionSliceIsTailRun(
  replyIsTailRun: boolean,
  sliceIndex: number,
  sliceCount: number,
): boolean {
  return replyIsTailRun && sliceIndex === sliceCount - 1;
}

/** Gate turn-wide footer controls to the final question slice while keeping
 * tail-only metadata off non-tail split replies and preserving SolidJS getters. */
export function questionSliceFooterProps<
  Footer extends { work?: unknown; openRunWork?: unknown },
>(
  replyFooter: Footer,
  replyIsTailRun: boolean,
  sliceIndex: number,
  sliceCount: number,
): Partial<Footer> {
  if (sliceIndex !== sliceCount - 1) return {};
  if (replyIsTailRun) return replyFooter;
  return {
    get work() {
      return replyFooter.work;
    },
    get openRunWork() {
      return replyFooter.openRunWork;
    },
  } as Partial<Footer>;
}

/** Whole leading rows render once even when a breakout splits their stops. */
export function firstLeadingTurnPathSegment(
  segments: readonly { stops: readonly Pick<TurnPathStop, "id">[] }[],
  leading: readonly Pick<TurnPathStop, "id">[] = [],
): number {
  const ids = new Set(leading.map((stop) => stop.id));
  return segments.findIndex((segment) =>
    segment.stops.some((stop) => ids.has(stop.id))
  );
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
