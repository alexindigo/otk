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
  const protectedControls = [anchor.getBoundingClientRect()];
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
  return chooseHelpSide(
    {
      left: gutter,
      top: gutter,
      right: Math.max(gutter, viewport.clientWidth - gutter),
      bottom: Math.max(gutter, viewport.clientHeight - gutter),
    },
    protectedControls,
    (side) => {
      panel.dataset.helpSide = side;
      return {
        panel: panel.getBoundingClientRect(),
        face: face.getBoundingClientRect(),
      };
    },
  ) !== undefined;
}
