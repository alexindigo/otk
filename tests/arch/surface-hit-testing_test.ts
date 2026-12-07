// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { uiSources } from "./analysis.ts";
import { surfaceHitErrors } from "./surface-hit-testing.ts";

Deno.test("interactive cards own pointer hits and passive help passes them through", async () => {
  assertEquals(surfaceHitErrors(await uiSources()), []);
});

Deno.test("passive help needs both root and subtree pointer transparency", () => {
  const file = "components/surface/Popover.css";
  const root = ".otk-popover-panel.otk-popover-tooltip";
  const subtree = `${root} *`;
  const policy = "{ pointer-events: none !important }";
  const fixture = (help: string) =>
    new Map([
      [file, help],
      [
        "components/surface/Surface.css",
        ".otk-surface { pointer-events: auto }",
      ],
    ]);
  const error = (selector: string) =>
    `${file}: ${selector} must pass pointer hits through`;
  assertEquals(surfaceHitErrors(fixture(`${root}, ${subtree} ${policy}`)), []);
  assertEquals(surfaceHitErrors(fixture("")), [error(root), error(subtree)]);
  assertEquals(surfaceHitErrors(fixture(`${root} ${policy}`)), [
    error(subtree),
  ]);
  assertEquals(surfaceHitErrors(fixture(`${subtree} ${policy}`)), [
    error(root),
  ]);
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
