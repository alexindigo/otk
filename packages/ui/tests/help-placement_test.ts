// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  chooseHelpSide,
  placeHelp,
  placeHelpWithFallback,
  popoverGutter,
} from "../components/surface/help-placement.ts";

const viewport = { left: 0, right: 100, top: 0, bottom: 100 };
const blocked = { left: 10, right: 20, top: 30, bottom: 40 };
const clear = { left: 20, right: 40, top: 30, bottom: 40 };

function measurement(face: typeof clear) {
  return { panel: face, face };
}

Deno.test("help accepts a clear side and rejects fully blocked placements", () => {
  assertEquals(
    chooseHelpSide(viewport, [blocked], (side) => {
      if (side === "above") return measurement({ ...blocked, top: -1 });
      return measurement(side === "after" ? clear : blocked);
    }),
    "after",
  );
  assertEquals(
    chooseHelpSide(viewport, [blocked], () => measurement(blocked)),
    undefined,
  );
});

Deno.test("2.424: dense controls retain the least-overlapping safe side and bind its geometry", () => {
  const anchorRect = { left: 45, right: 55, top: 45, bottom: 55 };
  const faces = {
    after: { left: 60, right: 80, top: 40, bottom: 60 },
    before: { left: 20, right: 40, top: 40, bottom: 60 },
    above: { left: 40, right: 60, top: 20, bottom: 40 },
    below: { left: 40, right: 60, top: 60, bottom: 80 },
  };
  const controls = [
    faces.after,
    faces.before,
    { ...faces.above, right: 41 },
    faces.below,
  ].map((rect) => ({
    checkVisibility: () => true,
    contains: () => false,
    getClientRects: () => [rect],
  }));
  const anchor = {
    ownerDocument: {
      documentElement: { clientWidth: 100, clientHeight: 100 },
      querySelectorAll: () => controls,
    },
    getBoundingClientRect: () => anchorRect,
    contains: () => false,
  };
  const panel = {
    dataset: { helpSide: "" },
    contains: () => false,
    getBoundingClientRect: () =>
      faces[panel.dataset.helpSide as keyof typeof faces],
  };
  const face = { getBoundingClientRect: panel.getBoundingClientRect };
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      face as unknown as HTMLElement,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "above");
});

Deno.test("help prefers viable inline sides before trying block sides", () => {
  const faces = {
    after: { ...clear, left: 90, right: 110 },
    before: blocked,
    above: { ...clear, top: 10, bottom: 20 },
    below: { ...clear, top: 50, bottom: 60 },
  };
  const beforeFits = { ...faces, before: clear };
  const bothFit = { ...beforeFits, after: clear };
  assertEquals(
    chooseHelpSide(viewport, [blocked], (side) => measurement(bothFit[side])),
    "after",
  );
  assertEquals(
    chooseHelpSide(
      viewport,
      [blocked],
      (side) => measurement(beforeFits[side]),
    ),
    "before",
  );
  assertEquals(
    chooseHelpSide(viewport, [blocked], (side) => measurement(faces[side])),
    "above",
  );
  assertEquals(
    chooseHelpSide(
      viewport,
      [blocked, faces.above, faces.below],
      (side) => measurement(faces[side]),
    ),
    undefined,
  );
});

Deno.test("2.424: fallback preserves clear-side priority and rejects unsafe geometry", () => {
  const anchor = { left: 45, right: 55, top: 45, bottom: 55 };
  const above = { left: 30, right: 60, top: 10, bottom: 20 };
  const below = { left: 30, right: 60, top: 70, bottom: 80 };
  assertEquals(
    placeHelpWithFallback(
      viewport,
      anchor,
      [anchor, clear],
      (side) => measurement(side === "above" ? above : clear),
    ),
    "above",
  );
  assertEquals(
    placeHelpWithFallback(viewport, anchor, [anchor, above, below], (side) => {
      if (side === "after") return measurement({ ...above, right: 101 });
      if (side === "before") return measurement(anchor);
      return measurement(side === "above" ? above : below);
    }),
    "above",
  );
  assertEquals(
    placeHelpWithFallback(viewport, anchor, [anchor, above], (side) => {
      if (side === "above") {
        return { panel: { ...above, top: -1 }, face: above };
      }
      if (side === "after" || side === "before") {
        return { panel: { ...above, right: 31 }, face: above };
      }
      return measurement(anchor);
    }),
    undefined,
  );
});

Deno.test("help skips an inline strip narrower than its readable face", () => {
  assertEquals(
    chooseHelpSide(viewport, [blocked], (side) => {
      const face = { ...clear, top: 45, bottom: 55 };
      return side === "after" || side === "before"
        ? { panel: { ...face, right: 25 }, face }
        : measurement(face);
    }),
    "above",
  );
});

Deno.test("help binds the chosen side and ignores unpainted controls", () => {
  const invisible = {
    checkVisibility: () => false,
    contains: () => false,
    getClientRects: () => [clear],
  };
  const anchor = {
    ownerDocument: {
      documentElement: { clientWidth: 100, clientHeight: 100 },
      querySelectorAll: () => [invisible],
    },
    getBoundingClientRect: () => blocked,
    contains: () => false,
  };
  const panel = {
    dataset: { helpSide: "" },
    contains: () => false,
    getBoundingClientRect: () =>
      panel.dataset.helpSide === "below" ? clear : blocked,
  };
  const face = {
    getBoundingClientRect: panel.getBoundingClientRect,
  };
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      face as unknown as HTMLElement,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "below");
});

Deno.test("help rejects a clear wrapper when its painted card covers the anchor", () => {
  const above = { left: 10, right: 40, top: 29, bottom: 29 };
  const coveredAnchor = { ...above, bottom: 35 };
  const below = { ...clear, top: 50, bottom: 60 };
  const anchor = {
    ownerDocument: {
      documentElement: { clientWidth: 100, clientHeight: 100 },
      querySelectorAll: () => [],
    },
    getBoundingClientRect: () => blocked,
  };
  const panel = {
    dataset: { helpSide: "" },
    contains: () => false,
    getBoundingClientRect: () =>
      panel.dataset.helpSide === "above"
        ? above
        : panel.dataset.helpSide === "below"
        ? below
        : blocked,
  };
  const paintedCard = {
    getBoundingClientRect: () =>
      panel.dataset.helpSide === "above"
        ? coveredAnchor
        : panel.getBoundingClientRect(),
  };
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      paintedCard as unknown as HTMLElement,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "below");
});

Deno.test("help insets viewport bounds by --popover-gutter so edge-hugging inline placements fall through", () => {
  const rightAnchor = { left: 76, right: 90, top: 30, bottom: 40 };
  const anchor = {
    ownerDocument: {
      defaultView: {
        getComputedStyle: () => ({
          getPropertyValue: (name: string) =>
            name === "--popover-gutter" ? "8px" : "",
        }),
      },
      documentElement: { clientWidth: 100, clientHeight: 100 },
      querySelectorAll: () => [],
    },
    getBoundingClientRect: () => rightAnchor,
    contains: () => false,
  };
  const faces = {
    // Fits within raw [0, 100], but encroaches into the 8px right gutter (> 92).
    after: { left: 90, right: 98, top: 30, bottom: 40 },
    // Fits cleanly within inset [8, 92].
    before: { left: 20, right: 70, top: 30, bottom: 40 },
    above: { left: 20, right: 80, top: 10, bottom: 20 },
    below: { left: 20, right: 80, top: 50, bottom: 60 },
  };
  const panel = {
    dataset: { helpSide: "" },
    contains: () => false,
    getBoundingClientRect: () => {
      const side = panel.dataset.helpSide as keyof typeof faces;
      return side === "before" && clipsLeft
        ? { ...faces.before, left: -4 }
        : faces[side];
    },
  };
  let clipsLeft = false;
  const face = {
    getBoundingClientRect: () =>
      faces[panel.dataset.helpSide as keyof typeof faces],
  };
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      face as unknown as HTMLElement,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "before");

  // The card fits, but a clipped wrapper disqualifies the whole placement.
  clipsLeft = true;
  panel.dataset.helpSide = "";
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
      face as unknown as HTMLElement,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "above");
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
