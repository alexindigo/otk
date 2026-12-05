// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  chooseHelpSide,
  placeHelp,
} from "../components/surface/help-placement.ts";

const viewport = { left: 0, right: 100, top: 0, bottom: 100 };
const blocked = { left: 10, right: 20, top: 30, bottom: 40 };
const clear = { left: 20, right: 40, top: 30, bottom: 40 };

Deno.test("help flips past an obscured control and unavailable viewport side", () => {
  assertEquals(
    chooseHelpSide(viewport, [blocked], (side) => {
      if (side === "above") return { ...blocked, top: -1 };
      return side === "after" ? clear : blocked;
    }),
    "after",
  );
  assertEquals(chooseHelpSide(viewport, [blocked], () => blocked), undefined);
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
  assertEquals(
    placeHelp(
      panel as unknown as HTMLElement,
      anchor as unknown as HTMLElement,
    ),
    true,
  );
  assertEquals(panel.dataset.helpSide, "below");
});
