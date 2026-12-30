// SPDX-License-Identifier: LGPL-3.0-only

export const HELP_SIDES = ["after", "before", "above", "below"] as const;
type Side = typeof HELP_SIDES[number];
type Bounds = Pick<DOMRectReadOnly, "left" | "top" | "right" | "bottom">;

function unionBounds(a: Bounds, b: Bounds): Bounds {
  return {
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  };
}

export function chooseHelpSide(
  viewport: Bounds,
  protectedControls: readonly Bounds[],
  measure: (side: Side) => { panel: Bounds; face: Bounds },
): Side | undefined {
  return HELP_SIDES.find((side) => {
    const { panel, face } = measure(side);
    const outer = unionBounds(panel, face);
    const fitsInline = (side !== "after" && side !== "before") ||
      face.right - face.left <= panel.right - panel.left;
    return fitsInline &&
      outer.left >= viewport.left && outer.right <= viewport.right &&
      outer.top >= viewport.top && outer.bottom <= viewport.bottom &&
      !protectedControls.some((control) =>
        face.left < control.right && face.right > control.left &&
        face.top < control.bottom && face.bottom > control.top
      );
  });
}

const interactive =
  "button, a[href], input, textarea, select, summary, [role='button'], [role='menuitem'], [role='tab'], [role='checkbox'], [role='slider'], [role='switch'], [role='scrollbar'], [role='textbox']";

function overlapArea(a: Bounds, b: Bounds): number {
  return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
    Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
}

/** Passive help can cover unrelated controls, but never its anchor or viewport. */
export function placeHelpWithFallback(
  viewport: Bounds,
  anchorRect: Bounds,
  protectedControls: readonly Bounds[],
  measure: (side: Side) => { panel: Bounds; face: Bounds },
): Side | undefined {
  const clear = chooseHelpSide(viewport, protectedControls, measure);
  if (clear) return clear;
  let best: Side | undefined;
  let leastOverlap = Infinity;
  for (const side of HELP_SIDES) {
    const { panel, face } = measure(side);
    const outer = unionBounds(panel, face);
    const fitsInline = (side !== "after" && side !== "before") ||
      face.right - face.left <= panel.right - panel.left;
    if (
      !fitsInline ||
      outer.left < viewport.left || outer.right > viewport.right ||
      outer.top < viewport.top || outer.bottom > viewport.bottom ||
      overlapArea(face, anchorRect) > 0
    ) continue;
    const overlap = protectedControls.reduce(
      (total, control) => total + overlapArea(face, control),
      0,
    );
    if (overlap < leastOverlap) {
      best = side;
      leastOverlap = overlap;
    }
  }
  return best;
}

/** Resolve the tooltip panel's computed --popover-gutter in CSS pixels. */
export function popoverGutter(
  panel: HTMLElement,
  view: Pick<Window, "getComputedStyle"> | null | undefined,
): number {
  if (!view?.getComputedStyle) return 0;
  const style = view.getComputedStyle(panel);
  const raw = style.getPropertyValue?.("--popover-gutter")?.trim() ?? "";
  const fromToken = Number.parseFloat(raw);
  if (Number.isFinite(fromToken) && fromToken > 0) return fromToken;
  const fromMargin = Number.parseFloat(style.marginTop ?? "");
  return Number.isFinite(fromMargin) && fromMargin > 0 ? fromMargin : 0;
}

/** The anchor area can squeeze the wrapper below the painted card's size. */
export function placeHelp(
  panel: HTMLElement,
  anchor: HTMLElement,
  face: HTMLElement,
): boolean {
  const { ownerDocument } = anchor;
  const viewport = ownerDocument.documentElement;
  const gutter = popoverGutter(panel, ownerDocument.defaultView);
  const anchorRect = anchor.getBoundingClientRect();
  const protectedControls = [anchorRect];
  for (const element of ownerDocument.querySelectorAll(interactive)) {
    if (
      element === anchor || element.contains(anchor) ||
      anchor.contains(element) ||
      panel.contains(element) ||
      !element.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
      })
    ) continue;
    protectedControls.push(...element.getClientRects());
  }
  const side = placeHelpWithFallback(
    {
      left: gutter,
      top: gutter,
      right: Math.max(gutter, viewport.clientWidth - gutter),
      bottom: Math.max(gutter, viewport.clientHeight - gutter),
    },
    anchorRect,
    protectedControls,
    (side) => {
      panel.dataset.helpSide = side;
      return {
        panel: panel.getBoundingClientRect(),
        face: face.getBoundingClientRect(),
      };
    },
  );
  if (!side) return false;
  panel.dataset.helpSide = side;
  return true;
}
