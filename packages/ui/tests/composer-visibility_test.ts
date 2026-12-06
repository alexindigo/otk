// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  composerIsShown,
  composerReveal,
} from "../components/prompt/focus-visibility.ts";

Deno.test("composer visibility requires layout, page, viewport and released modal", () => {
  const shown = {
    laidOut: true,
    inViewport: true,
    pageVisible: true,
    modal: false,
  };
  assertEquals(composerIsShown(shown), true);
  for (const key of ["laidOut", "inViewport", "pageVisible"] as const) {
    assertEquals(composerIsShown({ ...shown, [key]: false }), false, key);
  }
  assertEquals(composerIsShown({ ...shown, modal: true }), false);
});

Deno.test("composerReveal focuses on reveal, not a later paint or a picker toggle", () => {
  assertEquals(composerReveal(false, true, false), {
    visible: true,
    focus: true,
  });
  assertEquals(composerReveal(true, true, false), {
    visible: true,
    focus: false,
  });
  assertEquals(composerReveal(true, false, false), {
    visible: false,
    focus: false,
  });
  assertEquals(composerReveal(true, true, true), {
    visible: true,
    focus: false,
  });
  assertEquals(composerReveal(false, true, true), {
    visible: false,
    focus: false,
  });
});
