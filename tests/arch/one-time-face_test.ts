// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, uiSources } from "./analysis.ts";

function timeFaces(path: string, text: string): number[] {
  const source = new Source(text, path);
  return source.all.flatMap((node) => {
    if (
      node.type !== "JSXOpeningElement" || source.name(node.name) !== "time"
    ) {
      return [];
    }
    return [node.loc!.start.line];
  });
}

Deno.test("D85: only TimeText emits the semantic time element", async () => {
  const owners: string[] = [];
  for (const [path, text] of await uiSources()) {
    if (path.endsWith(".tsx")) {
      owners.push(...timeFaces(path, text).map(() => path));
    }
  }
  assertEquals(owners, ["packages/ui/components/TimeText.tsx"]);
});

Deno.test("D85: reject a second native time element; retain scoped time adapters", () => {
  assertEquals(
    timeFaces("Other.tsx", "<time datetime={instant}>{text}</time>"),
    [1],
  );
  assertEquals(
    timeFaces(
      "Other.tsx",
      "<><Clock at={instant} /><TimeValue value={workingTime} /><TimeText time={remaining} /></>",
    ),
    [],
  );
});
