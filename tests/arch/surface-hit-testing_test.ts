// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { uiSources } from "./analysis.ts";
import { surfaceHitErrors } from "./surface-hit-testing.ts";

Deno.test("floating cards own pointer hits, including inside transparent stacks", async () => {
  assertEquals(surfaceHitErrors(await uiSources()), []);
});

Deno.test("enabling only a card's links in a transparent stack is rejected", () => {
  const fixture = (card: string, extra?: string) =>
    new Map([
      ["components/surface/Surface.css", card],
      [
        "components/Toasts.css",
        ".otk-toasts { pointer-events: none } .otk-toasts-more { pointer-events: auto }",
      ],
      ...(extra ? [["components/Custom.css", extra] as const] : []),
    ]);
  const good = ".otk-surface { pointer-events: auto }";
  assertEquals(surfaceHitErrors(fixture(good)), []);
  assertEquals(
    surfaceHitErrors(fixture(".otk-surface a { pointer-events: auto }")),
    ["components/surface/Surface.css: .otk-surface must own its whole painted box"],
  );
  assertEquals(
    surfaceHitErrors(
      fixture(
        good,
        ".custom :is(.otk-surface, .other) { pointer-events: none !important }",
      ),
    ),
    [
      "components/Custom.css: .custom .otk-surface must not bypass surface hit testing",
      "components/Custom.css: .custom .other must not bypass surface hit testing",
    ],
  );
});
