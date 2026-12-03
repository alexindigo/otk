// SPDX-License-Identifier: LGPL-3.0-only
import "./Unsettled.css" with { type: "text" };

export type UnsettledPaint = { settled: string; requested: string };

/** The presentation has no lifetime of its own. */
export function unsettled(paint?: UnsettledPaint) {
  return paint && {
    class: "is-unsettled",
    "aria-busy": "true" as const,
    style: {
      "--unsettled-from": paint.settled,
      "--unsettled-to": paint.requested,
    },
  };
}
