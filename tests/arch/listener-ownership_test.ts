// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sourceInventory } from "./analysis.ts";
import { nodes, parse, property } from "./syntax.ts";

Deno.test("browser fixture port cleanup proves listener custody, not global port closure", async () => {
  const paths = await sourceInventory({
    directories: ["tests/browser/"],
    include: (path) => path.endsWith(".spec.ts"),
  });
  const errors: string[] = [];
  for (const [path, source] of paths) {
    if (!source.includes(".ports")) continue;
    for (const node of nodes(parse(source, path))) {
      if (
        node.type !== "ForOfStatement" || property(node.right) !== "ports"
      ) continue;
      const calls = [...nodes(node.body)].flatMap((child) =>
        child.type === "CallExpression" ? [property(child.callee)] : []
      );
      if (calls.includes("fetch") || !calls.includes("releasedPort")) {
        errors.push(`${path}:${node.loc?.start.line}: use releasedPort`);
      }
    }
  }
  assertEquals(errors.sort(), []);
});
