// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type Bounds,
  chooseHelpAlign,
  chooseHelpSide,
  HELP_SIDES,
  type HelpSide,
  placeHelp,
  placeHelpWithFallback,
  POINTER_ANCHOR_HALF_X,
  POINTER_ANCHOR_HALF_Y,
  popoverGutter,
  resolveTooltipAnchorBox,
} from "../components/surface/help-placement.ts";

const viewport: Bounds = { left: 0, right: 100, top: 0, bottom: 100 };
const anchorRect: Bounds = { left: 42, right: 58, top: 40, bottom: 60 };

function measurement(face: Bounds) {
  return { panel: face, face };
}

Deno.test("resolveTooltipAnchorBox uses origin rect for keyboard and cursor-centered box for pointer", () => {
  const wideRow: Bounds = { left: 130, right: 866, top: 30, bottom: 72 };
  // Keyboard mode (pointer omitted) preserves the full trigger rect.
  assertEquals(resolveTooltipAnchorBox(wideRow), {
    x: 130,
    y: 30,
    width: 736,
    height: 42,
  });

  // Wide compact row (height 42 <= 56) anchors X at pointer +/- 8 and keeps row Y clear.
  assertEquals(resolveTooltipAnchorBox(wideRow, { x: 365, y: 51 }), {
    x: 365 - POINTER_ANCHOR_HALF_X,
    y: 30,
    width: POINTER_ANCHOR_HALF_X * 2,
    height: 42,
  });

  // Tiny control (height 12) expands vertical span to at least 2 * POINTER_ANCHOR_HALF_Y.
  const tiny: Bounds = { left: 100, right: 124, top: 50, bottom: 62 };
  assertEquals(resolveTooltipAnchorBox(tiny, { x: 112, y: 56 }), {
    x: 112 - POINTER_ANCHOR_HALF_X,
    y: 56 - POINTER_ANCHOR_HALF_Y,
    width: POINTER_ANCHOR_HALF_X * 2,
    height: POINTER_ANCHOR_HALF_Y * 2,
  });

  // Tall control (height 300 > 56) stays local to the pointer in both X and Y.
  const tall: Bounds = { left: 100, right: 600, top: 50, bottom: 350 };
  assertEquals(resolveTooltipAnchorBox(tall, { x: 400, y: 200 }), {
    x: 400 - POINTER_ANCHOR_HALF_X,
    y: 200 - POINTER_ANCHOR_HALF_Y,
    width: POINTER_ANCHOR_HALF_X * 2,
    height: POINTER_ANCHOR_HALF_Y * 2,
  });
});

Deno.test("chooseHelpAlign centers when it fits and clamps at crossed viewport edges", () => {
  const guttered = { left: 8, right: 1272 };
  assertEquals(
    chooseHelpAlign(guttered, { left: 600, right: 616 }, 200),
    "center",
  );
  assertEquals(
    chooseHelpAlign(guttered, { left: 10, right: 26 }, 200),
    "start",
  );
  assertEquals(
    chooseHelpAlign(guttered, { left: 1240, right: 1256 }, 200),
    "end",
  );
  assertEquals(
    chooseHelpAlign({ left: 8, right: 108 }, { left: 50, right: 66 }, 140),
    "start",
  );
});

Deno.test("chooseHelpSide prefers above, flips below, falls back to after/before, and respects anchor/viewport", () => {
  assertEquals(HELP_SIDES, ["above", "below", "after", "before"]);
  const sides: Record<HelpSide, Bounds> = {
    above: { left: 30, right: 70, top: 10, bottom: 30 },
    below: { left: 30, right: 70, top: 70, bottom: 90 },
    after: { left: 65, right: 95, top: 40, bottom: 60 },
    before: { left: 5, right: 35, top: 40, bottom: 60 },
  };
  assertEquals(
    chooseHelpSide(viewport, anchorRect, (side) => measurement(sides[side])),
    "above",
  );

  // Near top edge -> flips cleanly to below.
  assertEquals(
    chooseHelpSide(viewport, anchorRect, (side) =>
      measurement(
        side === "above" ? { ...sides.above, top: -5 } : sides[side],
      )),
    "below",
  );

  // Neither vertical side fits -> falls back to after, then before.
  assertEquals(
    chooseHelpSide(viewport, anchorRect, (side) => {
      if (side === "above") return measurement({ ...sides.above, top: -5 });
      if (side === "below") return measurement({ ...sides.below, bottom: 105 });
      return measurement(sides[side]);
    }),
    "after",
  );
  assertEquals(
    chooseHelpSide(viewport, anchorRect, (side) => {
      if (side === "above") return measurement({ ...sides.above, top: -5 });
      if (side === "below") return measurement({ ...sides.below, bottom: 105 });
      if (side === "after") return measurement({ ...sides.after, right: 105 });
      return measurement(sides[side]);
    }),
    "before",
  );

  // Skips inline strip narrower than its readable face (> 0.5px squeeze).
  assertEquals(
    chooseHelpSide(viewport, anchorRect, (side) => {
      if (side === "above") return measurement({ ...sides.above, top: -5 });
      if (side === "below") return measurement({ ...sides.below, bottom: 105 });
      if (side === "after") {
        return { panel: { ...sides.after, right: 80 }, face: sides.after };
      }
      return measurement(sides[side]);
    }),
    "before",
  );

  // Rejects any side overlapping anchorRect.
  assertEquals(
    chooseHelpSide(viewport, anchorRect, (side) =>
      measurement(
        side === "above" ? { ...sides.above, bottom: 45 } : sides[side],
      )),
    "below",
  );

  // Accepts 0.5px subpixel tolerance at viewport edges.
  assertEquals(
    chooseHelpSide(viewport, anchorRect, (side) =>
      measurement(
        side === "above"
          ? { left: -0.4, right: 100.4, top: -0.4, bottom: 30 }
          : sides[side],
      )),
    "above",
  );
});

Deno.test("placeHelpWithFallback chooses least-clipped non-overlapping side on tiny viewports and rejects anchor overlap", () => {
  const tinyViewport: Bounds = { left: 0, right: 80, top: 0, bottom: 80 };
  const centerAnchor: Bounds = { left: 32, right: 48, top: 32, bottom: 48 };
  const calls: HelpSide[] = [];

  // Every non-overlapping side overflows slightly; below overflows less than above.
  const chosen = placeHelpWithFallback(tinyViewport, centerAnchor, (side) => {
    calls.push(side);
    if (side === "above") {
      return measurement({ left: 10, right: 70, top: -15, bottom: 25 });
    }
    if (side === "below") {
      return measurement({ left: 10, right: 70, top: 55, bottom: 85 });
    }
    if (side === "after") {
      return measurement({ left: 55, right: 105, top: 30, bottom: 50 });
    }
    return measurement({ left: -25, right: 25, top: 30, bottom: 50 });
  });
  assertEquals(chosen, "below");
  // Caching ensures each side is measured only once across primary + fallback passes.
  assertEquals(calls, ["above", "below", "after", "before"]);

  // Every side overlaps the anchor -> undefined.
  assertEquals(
    placeHelpWithFallback(
      tinyViewport,
      centerAnchor,
      () => measurement({ left: 30, right: 50, top: 30, bottom: 50 }),
    ),
    undefined,
  );
});

Deno.test("placeHelp uses pointAnchor when given, measures natural width at start, clamps align, and applies gutter", () => {
  const wideOrigin: Bounds = { left: 100, right: 900, top: 100, bottom: 140 };
  const alignSequence: (string | undefined)[] = [];
  let viewportWidth = 1000;
  let viewportHeight = 600;
  let tooltipWidth = 180;
  let gutterValue = "8px";
  let anchorBox = { x: 200, y: 100, width: 16, height: 40 };

  const anchor = {
    ownerDocument: {
      defaultView: {
        getComputedStyle: () => ({
          getPropertyValue: (name: string) =>
            name === "--popover-gutter" ? gutterValue : "",
        }),
      },
      documentElement: {
        get clientWidth() {
          return viewportWidth;
        },
        get clientHeight() {
          return viewportHeight;
        },
      },
    },
    getBoundingClientRect: () => wideOrigin,
  };

  const panel: {
    dataset: { helpSide?: string; helpAlign?: string };
    getBoundingClientRect(): Bounds;
  } = {
    dataset: {},
    getBoundingClientRect() {
      const side = panel.dataset.helpSide as HelpSide;
      const align = panel.dataset.helpAlign;
      alignSequence.push(align);
      const ref = usePointAnchor
        ? {
          left: anchorBox.x,
          right: anchorBox.x + anchorBox.width,
          top: anchorBox.y,
          bottom: anchorBox.y + anchorBox.height,
        }
        : wideOrigin;
      const centerX = (ref.left + ref.right) / 2;
      let left = centerX - tooltipWidth / 2;
      if (align === "start") left = 8;
      if (align === "end") left = viewportWidth - 8 - tooltipWidth;
      if (side === "above") {
        return {
          left,
          right: left + tooltipWidth,
          top: ref.top - 36,
          bottom: ref.top - 8,
        };
      }
      if (side === "below") {
        return {
          left,
          right: left + tooltipWidth,
          top: ref.bottom + 8,
          bottom: ref.bottom + 36,
        };
      }
      if (side === "after") {
        return {
          left: ref.right + 8,
          right: ref.right + 8 + tooltipWidth,
          top: ref.top,
          bottom: ref.top + 28,
        };
      }
      return {
        left: ref.left - 8 - tooltipWidth,
        right: ref.left - 8,
        top: ref.top,
        bottom: ref.top + 28,
      };
    },
  };
  const face = { getBoundingClientRect: () => panel.getBoundingClientRect() };

  // 1. Centered pointer anchor clears above and removes data-help-align.
  let usePointAnchor = true;
  alignSequence.length = 0;
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      face as unknown as HTMLElement,
      anchorBox,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "above");
  assertEquals(panel.dataset.helpAlign, undefined);
  assertEquals(alignSequence[0], "start");

  // 2. Near left edge + top edge -> flips below and sets data-help-align="start".
  anchorBox = { x: 10, y: 12, width: 16, height: 24 };
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      face as unknown as HTMLElement,
      anchorBox,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "below");
  assertEquals(panel.dataset.helpAlign, "start");

  // 3. Near right edge -> stays above and sets data-help-align="end".
  anchorBox = { x: 960, y: 200, width: 16, height: 24 };
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      face as unknown as HTMLElement,
      anchorBox,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "above");
  assertEquals(panel.dataset.helpAlign, "end");

  // 4. Omitting pointAnchor falls back to anchor.getBoundingClientRect() (centerX = 500 -> center).
  usePointAnchor = false;
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      face as unknown as HTMLElement,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "above");
  assertEquals(panel.dataset.helpAlign, undefined);

  // 5. Gutter inset rejects an above placement encroaching on top gutter, flipping to below.
  usePointAnchor = true;
  gutterValue = "20px";
  anchorBox = { x: 500, y: 48, width: 16, height: 24 };
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      face as unknown as HTMLElement,
      anchorBox,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "below");
  assertEquals(panel.dataset.helpAlign, undefined);

  // 6. When no safe side exists, clears both dataset attributes and returns false.
  const blockedPanel = {
    dataset: { helpSide: "above", helpAlign: "start" } as {
      helpSide?: string;
      helpAlign?: string;
    },
    getBoundingClientRect: () => ({
      left: anchorBox.x,
      right: anchorBox.x + anchorBox.width,
      top: anchorBox.y,
      bottom: anchorBox.y + anchorBox.height,
    }),
  };
  const blockedFace = {
    getBoundingClientRect: () => blockedPanel.getBoundingClientRect(),
  };
  assertEquals(
    placeHelp(
      blockedPanel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      blockedFace as unknown as HTMLElement,
      anchorBox,
    ),
    false,
  );
  assertEquals(blockedPanel.dataset.helpSide, undefined);
  assertEquals(blockedPanel.dataset.helpAlign, undefined);

  // 7. popoverGutter token, marginTop fallback, and missing view.
  viewportWidth = 1000;
  viewportHeight = 600;
  tooltipWidth = 180;
  assertEquals(
    popoverGutter(
      panel as unknown as HTMLElement,
      {
        getComputedStyle: () =>
          ({
            getPropertyValue: () => "calc(8 * var(--otk-unit))",
            marginTop: "10px",
          }) as unknown as CSSStyleDeclaration,
      },
    ),
    10,
  );
  assertEquals(popoverGutter(panel as unknown as HTMLElement, undefined), 0);
});
