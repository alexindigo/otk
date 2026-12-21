// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { productionSources, Source } from "./analysis.ts";
import { literal } from "./syntax.ts";

const harness = "packages/harness-opencode-v2-server/";
const images = harness + "task-images.ts";
const messages = harness + "messages.ts";

/** Reserve the member itself so moving the call through an alias cannot grant
 * authority. Only the direct call inside the ownership chain is permitted. */
function mediaUses(path: string, text: string) {
  const result = { calls: 0, definitions: 0, violations: [] as number[] };
  if (path.endsWith(".css")) return result;
  const source = new Source(text, path);
  const owner =
    source.tree.program.body.flatMap((node) =>
      node.type === "ExportNamedDeclaration" &&
        node.declaration?.type === "FunctionDeclaration" &&
        node.declaration.id?.name === "apiImageAttachment"
        ? [node.declaration]
        : []
    )[0];
  for (const node of source.all) {
    if (
      (node.type === "Identifier" ? node.name : literal(node)) !== "imageMedia"
    ) {
      continue;
    }
    const parent = source.parent.get(node);
    if (path === images && parent?.type === "TSLiteralType") continue;
    if (
      path === messages && parent?.type === "ClassMethod" && parent.key === node
    ) {
      const body = source.parent.get(parent);
      const cls = body && source.parent.get(body);
      if (cls?.type === "ClassDeclaration" && cls.id?.name === "Messages") {
        result.definitions++;
        continue;
      }
    }
    if (
      path === images && owner && parent?.type === "MemberExpression" &&
      parent.property === node
    ) {
      const call = source.parent.get(parent);
      if (
        call?.type === "CallExpression" && call.callee === parent &&
        source.scope(call) === owner.body
      ) {
        result.calls++;
        continue;
      }
    }
    result.violations.push(node.loc!.start.line);
  }
  return result;
}

Deno.test("V2 imageMedia is callable only by apiImageAttachment", async () => {
  let calls = 0, definitions = 0;
  for (const [path, text] of await productionSources()) {
    const uses = mediaUses(path, text);
    assertEquals(uses.violations, [], `imageMedia outside its owner: ${path}`);
    calls += uses.calls;
    definitions += uses.definitions;
  }
  assertEquals([calls, definitions], [1, 1]);

  const allowed =
    "export function apiImageAttachment() { m.imageMedia(hash); }";
  assertEquals(mediaUses(images, allowed).calls, 1);
  for (
    const [path, text] of [
      [images, "function sibling() { m.imageMedia(hash); }"],
      [
        messages,
        "export class Messages { elsewhere() { this.imageMedia(hash); } }",
      ],
      [harness + "future.ts", allowed],
      [harness + "future.ts", 'const k = "imageMedia"; m[k](hash);'],
      [harness + "future.ts", "const { imageMedia: read } = m; read(hash);"],
      [images, "export function apiImageAttachment() { return m.imageMedia; }"],
      [
        images,
        "export function apiImageAttachment() { return () => m.imageMedia(hash); }",
      ],
    ]
  ) {
    assertEquals(mediaUses(path, text).violations, [1], text);
  }
});
