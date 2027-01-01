// SPDX-License-Identifier: LGPL-3.0-only

export const HELP_SIDES = ["above", "below", "after", "before"] as const;
export type HelpSide = typeof HELP_SIDES[number];
export type HelpAlign = "center" | "start" | "end";
export type Bounds = Pick<DOMRectReadOnly, "left" | "top" | "right" | "bottom">;

export interface TooltipPoint {
  x: number;
  y: number;
}

export interface TooltipAnchorBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Small cursor-centered virtual box dimensions for pointer-triggered help. */
export const POINTER_ANCHOR_HALF_X = 8;
export const POINTER_ANCHOR_HALF_Y = 12;
/** Controls up to this height keep their full vertical band clear under pointer hover. */
export const COMPACT_ANCHOR_MAX_HEIGHT = 56;
const VIEWPORT_EPSILON_PX = 0.5;

function unionBounds(a: Bounds, b: Bounds): Bounds {
  return {
    left: Math.min(a.left, b.left),
    top: Math.min(a.top, b.top),
    right: Math.max(a.right, b.right),
    bottom: Math.max(a.bottom, b.bottom),
  };
}

function overlapArea(a: Bounds, b: Bounds): number {
  return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) *
    Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
}

function overflowArea(rect: Bounds, viewport: Bounds): number {
  const width = Math.max(0, rect.right - rect.left);
  const height = Math.max(0, rect.bottom - rect.top);
  return Math.max(0, width * height - overlapArea(rect, viewport));
}

/** Resolve one anchor box for both pointer-hover and keyboard-focus tooltips. */
export function resolveTooltipAnchorBox(
  originRect: Bounds,
  pointer?: TooltipPoint,
): TooltipAnchorBox {
  const originWidth = Math.max(0, originRect.right - originRect.left);
  const originHeight = Math.max(0, originRect.bottom - originRect.top);
  if (!pointer) {
    return {
      x: originRect.left,
      y: originRect.top,
      width: originWidth,
      height: originHeight,
    };
  }
  const pointerTop = pointer.y - POINTER_ANCHOR_HALF_Y;
  const pointerBottom = pointer.y + POINTER_ANCHOR_HALF_Y;
  const compact = originHeight <= COMPACT_ANCHOR_MAX_HEIGHT;
  const top = compact ? Math.min(originRect.top, pointerTop) : pointerTop;
  const bottom = compact
    ? Math.max(originRect.bottom, pointerBottom)
    : pointerBottom;
  return {
    x: pointer.x - POINTER_ANCHOR_HALF_X,
    y: top,
    width: POINTER_ANCHOR_HALF_X * 2,
    height: Math.max(POINTER_ANCHOR_HALF_Y * 2, bottom - top),
  };
}

/** Pick centered alignment when it fits horizontally, or clamp to the crossed screen edge. */
export function chooseHelpAlign(
  viewport: Pick<Bounds, "left" | "right">,
  anchorRect: Pick<Bounds, "left" | "right">,
  tooltipWidth: number,
): HelpAlign {
  const center = (anchorRect.left + anchorRect.right) / 2;
  const half = Math.max(0, tooltipWidth) / 2;
  if (center - half < viewport.left) return "start";
  if (center + half > viewport.right) return "end";
  return "center";
}

function fitsInlineStrip(
  side: HelpSide,
  panel: Bounds,
  face: Bounds,
): boolean {
  return (side !== "after" && side !== "before") ||
    face.right - face.left <= panel.right - panel.left + VIEWPORT_EPSILON_PX;
}

function fitsViewport(
  outer: Bounds,
  viewport: Bounds,
): boolean {
  return outer.left >= viewport.left - VIEWPORT_EPSILON_PX &&
    outer.right <= viewport.right + VIEWPORT_EPSILON_PX &&
    outer.top >= viewport.top - VIEWPORT_EPSILON_PX &&
    outer.bottom <= viewport.bottom + VIEWPORT_EPSILON_PX;
}

/** Pick the first side (above -> below -> after -> before) that fits inside viewport and clears the anchor. */
export function chooseHelpSide(
  viewport: Bounds,
  anchorRect: Bounds,
  measure: (side: HelpSide) => { panel: Bounds; face: Bounds },
): HelpSide | undefined {
  return HELP_SIDES.find((side) => {
    const { panel, face } = measure(side);
    const outer = unionBounds(panel, face);
    return fitsInlineStrip(side, panel, face) &&
      fitsViewport(outer, viewport) &&
      overlapArea(face, anchorRect) === 0;
  });
}

/** Prefer a fully in-viewport clear side; on tiny viewports pick the least-clipped non-overlapping side. */
export function placeHelpWithFallback(
  viewport: Bounds,
  anchorRect: Bounds,
  measure: (side: HelpSide) => { panel: Bounds; face: Bounds },
): HelpSide | undefined {
  const measurements = new Map<HelpSide, { panel: Bounds; face: Bounds }>();
  const read = (side: HelpSide) => {
    let measured = measurements.get(side);
    if (!measured) {
      measured = measure(side);
      measurements.set(side, measured);
    }
    return measured;
  };
  const clear = chooseHelpSide(viewport, anchorRect, read);
  if (clear) return clear;
  let best: HelpSide | undefined;
  let leastOverflow = Infinity;
  for (const side of HELP_SIDES) {
    const { panel, face } = read(side);
    if (
      !fitsInlineStrip(side, panel, face) ||
      overlapArea(face, anchorRect) > 0
    ) continue;
    const overflow = overflowArea(unionBounds(panel, face), viewport);
    if (overflow < leastOverflow) {
      best = side;
      leastOverflow = overflow;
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

/** Position the shared tooltip panel around its pointer or focused-element anchor box. */
export function placeHelp(
  panel: HTMLElement,
  anchor: HTMLElement,
  face: HTMLElement,
  pointAnchor?: TooltipAnchorBox,
): boolean {
  const { ownerDocument } = anchor;
  const viewportEl = ownerDocument.documentElement;
  const gutter = popoverGutter(panel, ownerDocument.defaultView);
  const anchorRect: Bounds = pointAnchor
    ? {
      left: pointAnchor.x,
      top: pointAnchor.y,
      right: pointAnchor.x + pointAnchor.width,
      bottom: pointAnchor.y + pointAnchor.height,
    }
    : anchor.getBoundingClientRect();
  const viewport: Bounds = {
    left: gutter,
    top: gutter,
    right: Math.max(gutter, viewportEl.clientWidth - gutter),
    bottom: Math.max(gutter, viewportEl.clientHeight - gutter),
  };
  const alignments = new Map<HelpSide, HelpAlign>();
  const side = placeHelpWithFallback(viewport, anchorRect, (candidate) => {
    panel.dataset.helpSide = candidate;
    if (candidate === "above" || candidate === "below") {
      // Measure natural width at start alignment first so anchor-center cannot
      // squeeze near a screen edge before choosing the clamped alignment.
      panel.dataset.helpAlign = "start";
      const natural = unionBounds(
        panel.getBoundingClientRect(),
        face.getBoundingClientRect(),
      );
      const align = chooseHelpAlign(
        viewport,
        anchorRect,
        natural.right - natural.left,
      );
      alignments.set(candidate, align);
      if (align === "center") delete panel.dataset.helpAlign;
      else panel.dataset.helpAlign = align;
    } else {
      delete panel.dataset.helpAlign;
    }
    return {
      panel: panel.getBoundingClientRect(),
      face: face.getBoundingClientRect(),
    };
  });
  if (!side) {
    delete panel.dataset.helpSide;
    delete panel.dataset.helpAlign;
    return false;
  }
  panel.dataset.helpSide = side;
  const align = alignments.get(side);
  if (align && align !== "center") panel.dataset.helpAlign = align;
  else delete panel.dataset.helpAlign;
  return true;
}
