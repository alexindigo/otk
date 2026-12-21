// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source } from "./analysis.ts";
import { property, type t } from "./syntax.ts";

function declaresTransientHelp(text: string): boolean {
  const source = new Source(text, "TooltipHost.tsx");
  function declares(part: t.Node | undefined, key: string): boolean {
    const expr = part?.type === "JSXExpressionContainer"
      ? part.expression
      : part;
    return expr?.type === "MemberExpression" && !expr.computed &&
      property(expr.object) === "TRANSIENT_HELP" &&
      property(expr.property) === key;
  }
  return source.all.some((node) =>
    node.type === "JSXOpeningElement" &&
    property(node.name) === "Popover" && node.attributes.some((attr) =>
      attr.type === "JSXAttribute" && property(attr.name) === "tooltipOnly"
    ) &&
    declares(source.attr(node, "helpPlacement"), "place")
  ) && source.all.some((node) =>
    node.type === "CallExpression" && node.callee.type === "Identifier" &&
    node.callee.name === "hoverIntent" &&
    node.arguments[1]?.type === "ObjectExpression" &&
    node.arguments[1].properties.some((prop) =>
      prop.type === "ObjectProperty" && prop.key.type === "Identifier" &&
      prop.key.name === "closeOn" && declares(prop.value, "closeOn")
    )
  );
}

Deno.test("D85: passive help declares its anchor lifetime and clear placement", async () => {
  const text = await Deno.readTextFile(
    new URL(
      "../../packages/ui/components/surface/TooltipHost.tsx",
      import.meta.url,
    ),
  );
  assertEquals(declaresTransientHelp(text), true);
  for (
    const declaration of [
      "closeOn: TRANSIENT_HELP.closeOn,",
      "helpPlacement={TRANSIENT_HELP.place}",
    ]
  ) {
    assertEquals(declaresTransientHelp(text.replace(declaration, "")), false);
  }
});
