// SPDX-License-Identifier: LGPL-3.0-only

/** Extend a ready image's native open button across the pill's non-control area. */
export function forwardPillClick(
  target: Pick<Element, "closest"> | undefined,
  open: Pick<HTMLButtonElement, "focus" | "click"> | undefined,
  imageReady: boolean,
) {
  if (!imageReady || !target || target.closest("button") || !open) return;
  open.focus({ preventScroll: true });
  open.click();
}
