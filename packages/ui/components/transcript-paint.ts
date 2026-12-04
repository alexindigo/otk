// SPDX-License-Identifier: LGPL-3.0-only
import type { TranscriptPaintWitness } from "@otk/protocol";

export function transcriptPaintFailed(input: {
  messageCount: number;
  loading: boolean;
  paging: boolean;
  settled: boolean;
  intersects: boolean;
}): boolean {
  return input.messageCount > 0 && !input.loading && !input.paging &&
    input.settled && !input.intersects;
}

/** Zero-area boxes and rows touching only the edge do not paint in the pane. */
export function intersectsViewport(
  row: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
  viewport: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
): boolean {
  return Math.max(row.left, viewport.left) <
      Math.min(row.right, viewport.right) &&
    Math.max(row.top, viewport.top) < Math.min(row.bottom, viewport.bottom);
}

/** A layout with no mounted window can never emit a virtual-list settlement.
 * Confirm an unchanged blank sample across a paint instead. Invalidations in
 * the view owner cancel this probe before it can diagnose a stale revision. */
export function observeTranscriptPaint(
  sample: () => TranscriptPaintWitness | undefined,
  fail: (witness: TranscriptPaintWitness) => void,
  request = requestAnimationFrame,
  cancel = cancelAnimationFrame,
): () => void {
  let active = true;
  let previous: string | undefined;
  function inspect() {
    if (!active) return;
    const current = sample();
    if (!current) return;
    const key = JSON.stringify(current);
    if (key === previous) {
      fail(current);
      return;
    }
    previous = key;
    frame = request(inspect);
  }
  let frame = request(inspect);
  return function dispose() {
    active = false;
    cancel(frame);
  };
}
