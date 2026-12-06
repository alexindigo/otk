// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  chooseHelpSide,
  placeHelp,
} from "../components/surface/help-placement.ts";

const viewport = { left: 0, right: 100, top: 0, bottom: 100 };
const blocked = { left: 10, right: 20, top: 30, bottom: 40 };
const clear = { left: 20, right: 40, top: 30, bottom: 40 };

Deno.test("help accepts a clear side and rejects fully blocked placements", () => {
  assertEquals(
    chooseHelpSide(viewport, [blocked], (side) => {
      if (side === "above") return { ...blocked, top: -1 };
      return side === "after" ? clear : blocked;
    }),
    "after",
  );
  assertEquals(chooseHelpSide(viewport, [blocked], () => blocked), undefined);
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
    chooseHelpSide(viewport, [blocked], (side) => bothFit[side]),
    "after",
  );
  assertEquals(
    chooseHelpSide(viewport, [blocked], (side) => beforeFits[side]),
    "before",
  );
  assertEquals(
    chooseHelpSide(viewport, [blocked], (side) => faces[side]),
    "above",
  );
  assertEquals(
    chooseHelpSide(
      viewport,
      [blocked, faces.above, faces.below],
      (side) => faces[side],
    ),
    undefined,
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
  };
  const face = {
    getBoundingClientRect: () =>
      panel.dataset.helpSide === "below" ? clear : blocked,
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
