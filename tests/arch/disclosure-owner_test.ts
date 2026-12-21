// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { Source, uiSources } from "./analysis.ts";
import { property } from "./syntax.ts";

export function disclosureErrors(path: string, text: string): string[] {
  const source = new Source(text, path);
  const errors: string[] = [];
  // S9's production-source contract runs in state-lint_test.ts. This check
  // protects the older registration defaults and visible metadata contract.
  for (const node of source.all) {
    if (
      node.type === "TSInterfaceDeclaration" &&
      node.id.name === "ToolPresentation" &&
      node.body.body.some((field) =>
        "key" in field && property(field.key) === "expanded"
      )
    ) {
      errors.push(
        "tool registrations declare categories, not expansion overrides",
      );
    }
    if (
      /\/components\/tools\//.test(path) && !path.endsWith("/ToolFrame.tsx") &&
      node.type === "ObjectProperty" && property(node.key) === "expanded"
    ) {
      errors.push("tool registrations cannot bypass category defaults");
    }
    if (
      path.endsWith("/MetadataPart.ts") && node.type === "ObjectProperty" &&
      property(node.key) === "hidden"
    ) {
      errors.push("bookkeeping must remain a visible record");
    }
  }
  return errors;
}

Deno.test("inline disclosures use one retained category/default owner", async () => {
  for (const [path, source] of await uiSources()) {
    if (!path.endsWith(".css")) {
      assertEquals(disclosureErrors(path, source), [], path);
    }
  }
});
Deno.test("disclosure defaults reject forced registration choices and hidden metadata", () => {
  for (
    const [path, source] of [
      [
        "/registries/renderers.ts",
        "interface ToolPresentation { expanded?: boolean }",
      ],
      [
        "/components/tools/TaskTool.tsx",
        "const present = () => ({ expanded: true });",
      ],
      [
        "/components/parts/MetadataPart.ts",
        "const present = () => ({ hidden: true });",
      ],
    ]
  ) assert(disclosureErrors(path, source).length > 0, path);
  assertEquals(
    disclosureErrors(
      "/components/tools/TaskTool.tsx",
      'const present = () => ({ category: "delegation" });',
    ),
    [],
  );
});
