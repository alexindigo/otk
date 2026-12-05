// SPDX-License-Identifier: LGPL-3.0-only
import type { ViewportPosition } from "./viewport.ts";
/** Publish one discrete layout fact. The cap is CSS-owned; the viewport and
 * the disclosure choice are not changed by this observer. */
export function observePreviewFit(
  owner: ViewportPosition,
  preview: HTMLElement,
  content: HTMLElement,
  publish: (overflows: boolean) => void,
): () => void {
  let limit = 0, natural = 0;
  const offPreview = owner.observeBox(preview, (height) => {
    limit = height;
    publish(natural > limit + 0.5);
  });
  const offContent = owner.observeBox(content, (height) => {
    natural = height;
    // The borrowed virtual list's invisible estimator is not content.
    publish(natural > limit + 0.5);
  });
  return () => {
    offContent();
    offPreview();
  };
}
