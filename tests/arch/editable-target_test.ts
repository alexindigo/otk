// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";

function trueOnlyEditableSelectors(path: string, text: string): string[] {
  const trueOnly = /\[\s*contenteditable\s*=\s*(['"]?)true\1\s*(?:i\s*)?\]/i;
  return new Source(text, path).all.flatMap((node) => {
    const value = node.type === "StringLiteral"
      ? node.value
      : node.type === "TemplateElement"
      ? node.value.cooked
      : undefined;
    return value && trueOnly.test(value)
      ? [`${path}:${node.loc?.start.line}: use the native editing predicate`]
      : [];
  });
}

Deno.test("browser input ownership does not equate editing with contenteditable=true", async () => {
  const failures: string[] = [];
  for (const [path, text] of await productionSources()) {
    if (!/^(packages\/ui|web)\/.*\.[jt]sx?$/.test(path)) continue;
    failures.push(...trueOnlyEditableSelectors(path, text));
  }
  assertEquals(failures, []);
});

Deno.test("editing ownership lint rejects true-only selectors, not native state", () => {
  assertEquals(
    trueOnlyEditableSelectors(
      "fixture.tsx",
      "el.closest('textarea,[contenteditable=true]');\n" +
        'el.matches(`[ContentEditable = "true" i]`);\n' +
        'const valid = el.isContentEditable; const view = <div contenteditable="true" />;',
    ),
    [
      "fixture.tsx:1: use the native editing predicate",
      "fixture.tsx:2: use the native editing predicate",
    ],
  );
});
