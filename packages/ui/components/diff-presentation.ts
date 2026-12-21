// SPDX-License-Identifier: LGPL-3.0-only

/** Only the Diff container and its CSS sizing token decide automatic mode. */
export function observeDiffFit(
  root: HTMLElement,
  publish: (split: boolean) => void,
): () => void {
  const measure = () =>
    publish(
      root.getBoundingClientRect().width >=
        parseFloat(getComputedStyle(root).getPropertyValue("--diff-split-min")),
    );
  const observer = new ResizeObserver(measure);
  observer.observe(root);
  measure();
  return () => observer.disconnect();
}
