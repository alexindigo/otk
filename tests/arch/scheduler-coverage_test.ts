// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 5, item 1: the scheduler's event matrix enumerates every event
// kind the protocol defines. Its tables are typed as exhaustive records, so
// a new content op or index field fails type checking until it joins; this
// check keeps those exhaustive types from being loosened.
import { assertEquals } from "@std/assert";
import { nodes, parse, property, type t } from "./syntax.ts";

const matrix = new URL(
  "../unit/core/prompt-ledger-matrix_test.ts",
  import.meta.url,
);

/** The key type of each `satisfies Record<K, ...>` table, as written. */
export function exhaustiveTables(source: string, path: string): string[] {
  const keys: string[] = [];
  for (const node of nodes(parse(source, path))) {
    if (
      node.type !== "TSSatisfiesExpression" ||
      node.expression.type !== "ObjectExpression" ||
      node.typeAnnotation.type !== "TSTypeReference" ||
      property(node.typeAnnotation.typeName) !== "Record"
    ) continue;
    const key = node.typeAnnotation.typeParameters?.params[0];
    if (key) keys.push(keyText(key));
  }
  return keys.sort();
}

function keyText(node: t.Node): string {
  switch (node.type) {
    case "TSIndexedAccessType":
      return `${keyText(node.objectType)}[${keyText(node.indexType)}]`;
    case "TSTypeOperator":
      return `${node.operator} ${keyText(node.typeAnnotation!)}`;
    case "TSTypeReference":
      return property(node.typeName) ?? "?";
    case "TSLiteralType":
      return JSON.stringify(
        "value" in node.literal ? node.literal.value : "?",
      );
    case "TSStringKeyword":
      return "string";
    default:
      return node.type;
  }
}

Deno.test("D85: the scheduler matrix enumerates every content op and index field", async () => {
  const keys = exhaustiveTables(
    await Deno.readTextFile(matrix),
    matrix.pathname,
  );
  assertEquals(keys, [
    'ContentOp["op"]',
    "keyof SessionMetadata",
    "string",
  ]);
});

Deno.test("the coverage check sees a loosened table", () => {
  const loosened = `
    const events = { a: () => {} } satisfies Record<string, Event>;
  `;
  assertEquals(exhaustiveTables(loosened, "fixture.ts"), ["string"]);
});
