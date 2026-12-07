// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, uiSources } from "./analysis.ts";

function violations(path: string, text: string): string[] {
  if (
    !path.endsWith(".tsx") ||
    [
      "packages/ui/components/Link.tsx",
      // Popover owns its native trigger element, not URL recognition.
      "packages/ui/components/surface/Popover.tsx",
    ].includes(path)
  ) return [];
  const source = new Source(text, path);
  return source.all.flatMap((node) =>
    node.type === "JSXOpeningElement" && source.name(node.name) === "a"
      ? ["URL markup belongs to Link"]
      : []
  );
}

Deno.test("URL markup uses the shared link element", async () => {
  for (const [path, text] of await uiSources()) {
    assertEquals(violations(path, text), [], path);
  }
  assertEquals(
    violations("components/Consumer.tsx", "<a href={href}>Open URL</a>"),
    ["URL markup belongs to Link"],
  );
  assertEquals(
    violations("components/Consumer.tsx", "<Link href={href}>Open URL</Link>"),
    [],
  );
  assertEquals(
    violations(
      "packages/ui/components/Link.tsx",
      "<a href={href}>Open URL</a>",
    ),
    [],
  );
});
