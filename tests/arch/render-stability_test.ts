// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { literal, nodes, parse, property, type t } from "./syntax.ts";

const witness = new URL(
  "../browser/behavior/composer/render-identity.spec.ts",
  import.meta.url,
);

/** Follow the published union rather than maintaining a second kind list. */
async function wireKinds(module: URL, name: string): Promise<string[]> {
  const seen = new Set<string>();
  const found = new Set<string>();
  const files = new Map<string, t.Node[]>();
  async function resolve(url: URL, id: string): Promise<void> {
    const key = `${url.href}#${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (!files.has(url.href)) {
      files.set(url.href, [
        ...nodes(parse(await Deno.readTextFile(url), url.pathname)),
      ]);
    }
    for (const node of files.get(url.href)!) {
      if (
        (node.type === "TSTypeAliasDeclaration" ||
          node.type === "TSInterfaceDeclaration") &&
        node.id.name === id
      ) {
        await visit(
          url,
          node.type === "TSTypeAliasDeclaration"
            ? node.typeAnnotation
            : node.body,
        );
        return;
      }
      if (
        node.type !== "ImportDeclaration" || !node.source.value.startsWith("./")
      ) continue;
      for (const item of node.specifiers) {
        if (item.type !== "ImportSpecifier" || item.local.name !== id) continue;
        await resolve(
          new URL(node.source.value, url),
          property(item.imported)!,
        );
        return;
      }
    }
    throw new Error(`Unresolved protocol type: ${key}`);
  }
  async function visit(url: URL, type: t.Node): Promise<void> {
    switch (type.type) {
      case "TSTypeReference":
        await resolve(url, property(type.typeName)!);
        break;
      case "TSImportType": {
        const path = literal(type.argument);
        if (path && type.qualifier) {
          await resolve(new URL(path, url), property(type.qualifier)!);
        }
        break;
      }
      case "TSUnionType":
      case "TSIntersectionType":
        for (const part of type.types) await visit(url, part);
        break;
      case "TSIndexedAccessType":
        await visit(url, type.objectType);
        break;
      case "TSParenthesizedType":
        await visit(url, type.typeAnnotation);
        break;
      case "TSMappedType":
        if (type.typeAnnotation) await visit(url, type.typeAnnotation);
        break;
      case "TSTypeLiteral":
      case "TSInterfaceBody": {
        for (
          const field of type.type === "TSTypeLiteral"
            ? type.members
            : type.body
        ) {
          if (
            field.type !== "TSPropertySignature" || property(field.key) !== "t"
          ) continue;
          const value = field.typeAnnotation?.typeAnnotation;
          for (
            const part of value?.type === "TSUnionType" ? value.types : [value]
          ) {
            const kind = part?.type === "TSLiteralType" &&
              literal(part.literal);
            assert(kind, `Non-literal browser discriminant in ${url.pathname}`);
            found.add(kind);
          }
        }
        break;
      }
    }
  }
  await resolve(module, name);
  return [...found].sort();
}

Deno.test("D85: the render witness must enumerate the browser frame discriminant", async () => {
  const tree = parse(await Deno.readTextFile(witness), witness.pathname);
  const exhaustive = [...nodes(tree)].find((node) => {
    if (
      node.type !== "TSSatisfiesExpression" ||
      node.expression.type !== "ObjectExpression" ||
      node.typeAnnotation.type !== "TSTypeReference" ||
      property(node.typeAnnotation.typeName) !== "Record"
    ) return false;
    const kinds = node.typeAnnotation.typeParameters?.params[0];
    return kinds?.type === "TSIndexedAccessType" &&
      kinds.objectType.type === "TSTypeReference" &&
      property(kinds.objectType.typeName) === "ServerFrame" &&
      kinds.indexType.type === "TSLiteralType" &&
      literal(kinds.indexType.literal) === "t";
  });
  assert(
    exhaustive?.type === "TSSatisfiesExpression" &&
      exhaustive.expression.type === "ObjectExpression",
    'Keep an exhaustive Record<ServerFrame["t"], ...>.',
  );
  // The browser checks these keys against the bursts actually applied.
  const kinds = exhaustive.expression.properties.map((field) =>
    field.type === "ObjectProperty" && property(field.key)
  ).sort();
  assertEquals(
    kinds,
    await wireKinds(
      new URL("../../packages/protocol/messages.ts", import.meta.url),
      "ServerFrame",
    ),
  );
});

Deno.test("D85: the render witness covers every terminal browser wire kind", async () => {
  const mux = new URL("../../core/terminals/mux.ts", import.meta.url);
  const published = new Set<string>(["binary"]);
  for (const node of nodes(parse(await Deno.readTextFile(mux), mux.pathname))) {
    if (node.type !== "CallExpression") continue;
    const callee = node.callee;
    if (callee.type !== "MemberExpression") continue;
    const key = callee.property;
    if (key.type !== "PrivateName") continue;
    const method = key.id.name;
    if (!["send", "control", "end"].includes(method)) continue;
    const frame = node.arguments[method === "send" ? 0 : 1];
    if (frame?.type !== "ObjectExpression") continue;
    for (const field of frame.properties) {
      if (field.type === "ObjectProperty" && property(field.key) === "t") {
        const kind = literal(field.value);
        assert(kind, "terminal publishers use a literal frame discriminant");
        published.add(kind);
      }
    }
  }
  const test = parse(await Deno.readTextFile(witness), witness.pathname);
  const cases = [...nodes(test)].find((node) =>
    node.type === "VariableDeclarator" && property(node.id) === "cases" &&
    node.init?.type === "ObjectExpression"
  );
  assert(
    cases?.type === "VariableDeclarator" &&
      cases.init?.type === "ObjectExpression",
  );
  assertEquals(
    cases.init.properties.map((field) =>
      field.type === "ObjectProperty" && property(field.key)
    ).sort(),
    [...published].sort(),
  );
});
