// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { inspect, verdict } from "./state-lint.ts";

Deno.test("horizontal selection paint belongs to the primitive in both modes", () => {
  const path = "packages/ui/components/Segment.css";
  for (
    const css of [
      ".segment.is-on { color: var(--otk-action-text); }",
      ".segment[data-on=true] { color: orange; }",
      ".segment[aria-pressed=true] { background: red; }",
      ".segment.selected::after { content: ''; }",
      ".segment[aria-selected=true] { border-bottom: 1px solid; }",
      ".segment:is(:hover, .is-selected) { background: red; }",
      ".segment[data-otk-selection=horizontal].is-selected { box-shadow: none; }",
      ".segment:not([data-otk-selection=vertical]).is-selected { background: red; }",
      "[data-otk-selection=vertical] .segment.is-selected { background: red; }",
      ".segment:is([data-otk-selection=vertical], .pill).is-selected { background: red; }",
      '.segment[data-otk-selection="horizontal"].is-selected { box-shadow: none; }',
      '.segment.horizontal[data-otk-selection="vertical"].is-selected { background: red; }',
      '.segment[role="tab"][data-otk-selection="vertical"].is-selected { background: red; }',
    ]
  ) {
    const diagnostics = inspect(new Map([[path, css]]));
    assertEquals(diagnostics.map(({ rule }) => rule), ["S22"], css);
    assertEquals(verdict(diagnostics, "report"), 1);
    assertEquals(verdict(diagnostics, "fail"), 1);
  }
  for (
    const [file, css] of [
      [path, ".segment:hover { background: var(--otk-hover); }"],
      [path, ".segment:not(.is-selected) .label { display: none; }"],
      [
        path,
        ".row[data-otk-selection=vertical].is-selected { background: none; }",
      ],
      [
        path,
        '.row[data-otk-selection="vertical"].is-selected { background: none; }',
      ],
      [
        "packages/ui/theme.css",
        "[data-otk-selection].is-selected { color: var(--otk-fg); }",
      ],
    ]
  ) assertEquals(inspect(new Map([[file, css]])), []);
});
