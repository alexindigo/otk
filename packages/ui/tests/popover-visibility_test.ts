// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { generate, parse, walk } from "css-tree";

export function popoverVisibilityDeclarations(
  css: string,
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  const ast = parse(css);
  walk(ast, {
    visit: "Rule",
    enter(node) {
      const selector = generate(node.prelude);
      const values: string[] = [];
      walk(node.block, {
        visit: "Declaration",
        enter(decl) {
          if (decl.property === "position-visibility") {
            values.push(generate(decl.value).trim());
          }
        },
      });
      if (values.length > 0) {
        result.set(selector, [...(result.get(selector) ?? []), ...values]);
      }
    },
  });
  return result;
}

Deno.test("popoverVisibilityDeclarations extracts position-visibility per selector", () => {
  const declarations = popoverVisibilityDeclarations(`
    .panel { position-visibility: always; color: inherit; }
    .panel.passive { position-visibility: anchors-visible; }
    .other { display: block; }
  `);
  assertEquals(declarations.get(".panel"), ["always"]);
  assertEquals(declarations.get(".panel.passive"), ["anchors-visible"]);
  assertEquals(declarations.has(".other"), false);
});

Deno.test("interactive popover panels stay visible when their anchor shifts off-scrollport", async () => {
  const css = await Deno.readTextFile(
    new URL("../components/surface/Popover.css", import.meta.url),
  );
  const declarations = popoverVisibilityDeclarations(css);
  assertEquals(declarations.get(".otk-popover-panel"), ["always"]);
  assertEquals(declarations.get(".otk-popover-panel.otk-popover-tooltip"), [
    "anchors-visible",
  ]);
  assertEquals(declarations.get(".otk-popover-panel.otk-popover-row"), [
    "anchors-visible",
  ]);
});
