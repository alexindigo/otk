// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { otkMark, otkMarkSrcset } from "../components/brand.ts";

Deno.test("OTK mark srcset preserves the supplied density variants", () => {
  const sources = {
    16: new URL("https://example.test/mark-16.png"),
    32: new URL("https://example.test/mark-32.png"),
    48: new URL("https://example.test/mark-48.png"),
    64: new URL("https://example.test/mark-64.png"),
  };
  assertEquals(
    otkMarkSrcset(sources),
    "https://example.test/mark-16.png 1x, https://example.test/mark-32.png 2x, https://example.test/mark-48.png 3x",
  );
  assertEquals(
    otkMarkSrcset(),
    `${otkMark[16].href} 1x, ${otkMark[32].href} 2x, ${otkMark[48].href} 3x`,
  );
});
