// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
import { location, selection } from "../components/selection.ts";

Deno.test("location marks the current place without selection classes", () => {
  assertEquals(location({ current: true, class: "crumb" }), {
    class: "crumb is-current",
    "aria-current": "page",
  });
  assertEquals(location({ current: false, class: "crumb" }), {
    class: "crumb",
    "aria-current": undefined,
  });
});

Deno.test("selection has one shared pointer/underline owner for selected, current and pressed semantics", async () => {
  const css = await Deno.readTextFile(new URL("../theme.css", import.meta.url));
  assert(
    css.includes("--item-inset: calc(12 * var(--otk-unit))") &&
      css.includes("--pill-inset: var(--item-inset)"),
    "Items and action pills share the accepted item inset token",
  );
  assert(
    css.includes("var(--selection-inset, var(--item-inset))") &&
      css.includes(
        "var(--selection-padding, var(--space-1) var(--item-inset))",
      ),
    "Both selection orientations consume the shared item inset",
  );
  for (const selected of [false, true]) {
    for (
      const kind of ["selected", "current", "pressed", "candidate"] as const
    ) {
      const bound = selection({ kind, selected, class: "row" });
      assertEquals(bound.class.split(" ").includes("is-selected"), selected);
      assert(bound.class.includes("row"));
      assertEquals(
        bound["aria-selected"],
        kind === "selected" ? String(selected) : undefined,
      );
      assertEquals(
        bound["aria-current"],
        kind === "current" && selected ? "page" : undefined,
      );
      assertEquals(
        bound["aria-pressed"],
        kind === "pressed" ? String(selected) : undefined,
      );
    }
  }
  const candidate = selection({
    kind: "pressed",
    selected: false,
    candidate: true,
  });
  assert(candidate.class.includes("is-selected"));
  assertEquals(
    candidate["aria-pressed"],
    "false",
    "Moving the candidate never commits an answer",
  );
  const highlighted = selection({
    kind: "selected",
    selected: false,
    highlighted: true,
  });
  assert(highlighted.class.includes("is-highlighted"));
  assert(!highlighted.class.includes("is-selected"));
  assertEquals(highlighted["aria-selected"], "false");
  const applied = selection({
    kind: "candidate",
    selected: false,
    applied: true,
  });
  assert(applied.class.includes("is-applied"));
  assert(!applied.class.includes("is-selected"));
  assertEquals(applied["aria-selected"], undefined);
  assertMatch(
    css,
    /\[data-otk-selection=vertical\]\.otk-selection-item::before\s*\{[^}]*content: "";[^}]*width: calc\(3 \* var\(--otk-unit\)\);[^}]*height: calc\(14 \* var\(--otk-unit\)\);[^}]*margin-inline-start: var\(--selection-pointer-inset\);/,
  );
  assertMatch(
    css,
    /\[data-otk-selection=horizontal\]\.otk-selection-item::after\s*\{[^}]*content: "";[^}]*height: 2px;[^}]*margin-inline: var\(--selection-underline-inset, var\(--space-2\)\);/,
  );
  assertMatch(
    css,
    /\[data-otk-selection\]\.is-selected\s*\{[^}]*background: var\(--otk-selected\);[^}]*box-shadow: var\(--otk-unsettled-outline, var\(--otk-selected-shadow\)\);/,
  );
  assert(
    !/\[data-otk-reduced-colors\][^{]*\[data-otk-selection/.test(css),
    "Non-colour indicators cannot disappear in reduced colours",
  );
});
