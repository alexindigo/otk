// SPDX-License-Identifier: LGPL-3.0-only
import "./Unsettled.css" with { type: "text" };

export type UnsettledPaint = { settled: string; requested: string };
export function approvalPaint(
  settled: boolean,
  requested: boolean,
): UnsettledPaint {
  const color = (on: boolean) =>
    on ? "var(--otk-action-text)" : "var(--otk-fg-3)";
  return { settled: color(settled), requested: color(requested) };
}

/** Text and switches that borrow the standard action accent while saving. */
export function choicePaint(pending: boolean): UnsettledPaint | undefined {
  return pending
    ? { settled: "var(--fg)", requested: "var(--otk-action-text)" }
    : undefined;
}

/** The presentation has no lifetime of its own. */
export function unsettled(paint?: UnsettledPaint, base?: string) {
  return paint
    ? {
      class: base ? `${base} is-unsettled` : "is-unsettled",
      "aria-busy": "true" as const,
      style: {
        "--unsettled-from": paint.settled,
        "--unsettled-to": paint.requested,
      },
    }
    : base
    ? { class: base }
    : undefined;
}
