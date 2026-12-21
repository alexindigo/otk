// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, sourceInventory } from "./analysis.ts";
import { property } from "./syntax.ts";

const owner = "packages/json/mod.ts";
const directories = ["core/", "packages/", "web/", "tools/"];
const roots = ["application.ts", "main.ts"];
const jsonGlobals = [
  "JSON",
  "globalThis.JSON",
  "window.JSON",
  "self.JSON",
  "global.JSON",
];
const nativeParse = new Set(jsonGlobals.map((name) => `${name}.parse`));

function productionScript(path: string): boolean {
  return /\.[cm]?[jt]sx?$/.test(path) &&
    !/(?:^|\/)tests\//.test(path) &&
    !/(?:_test|\.test|\.spec)\.[cm]?[jt]sx?$/.test(path);
}

function nativeParserLines(path: string, text: string): number[] {
  const source = new Source(text, path);
  const lines: number[] = [];
  for (const node of source.all) {
    const member = (node.type === "MemberExpression" ||
      node.type === "OptionalMemberExpression") &&
      nativeParse.has(source.name(node) ?? "");
    const destructure = node.type === "VariableDeclarator" &&
      node.id.type === "ObjectPattern" &&
      jsonGlobals.includes(source.name(node.init) ?? "") &&
      node.id.properties.some((field) =>
        field.type === "ObjectProperty" &&
        (field.computed ? source.string(field.key) : property(field.key)) ===
          "parse"
      );
    if (member || destructure) lines.push(node.loc!.start.line);
  }
  return lines;
}

function violations(path: string, text: string): string[] {
  if (path === owner || !productionScript(path)) return [];
  return nativeParserLines(path, text).map((line) =>
    `${path}:${line}: use @otk/json instead of the native JSON parser`
  );
}

Deno.test("production JSON parsing has one owner", async () => {
  const root = new URL("../../", import.meta.url);
  const files = await sourceInventory({
    root,
    directories,
    include: productionScript,
  });
  for (const path of roots) {
    files.set(path, await Deno.readTextFile(new URL(path, root)));
  }
  const rawOwner = files.get(owner) ?? "";
  assertEquals(nativeParserLines(owner, rawOwner).length, 1);
  assertEquals(
    [...files].sort(([left], [right]) => left.localeCompare(right))
      .flatMap(([path, text]) => violations(path, text)),
    [],
  );
});

Deno.test("JSON ownership guard detects direct, qualified and aliased native access", () => {
  for (
    const text of [
      "JSON.parse(input)",
      "globalThis.JSON.parse(input)",
      'self["JSON"]["parse"]?.(input)',
      "const native = globalThis.JSON; const parse = native.parse;",
      'const { ["parse"]: decode } = JSON; decode(input)',
    ]
  ) {
    assertEquals(violations("core/example.ts", text).length, 1, text);
  }
  for (
    const path of [
      "core/example.ts",
      "packages/json/incremental.ts",
      "web/vite.config.ts",
      "tools/example.mjs",
      ...roots,
    ]
  ) assertEquals(violations(path, "JSON.parse(input)").length, 1, path);
});

Deno.test("JSON ownership guard ignores its owner, tests, comments and string literals", () => {
  for (
    const path of [
      owner,
      "packages/client/tests/example.ts",
      "core/example_test.ts",
    ]
  ) {
    assertEquals(violations(path, "JSON.parse(input)"), [], path);
  }
  assertEquals(
    violations(
      "core/example.ts",
      `// JSON.parse(input)
      const example = "globalThis.JSON.parse(input)";
      import { parseJson } from "@otk/json";
      parseJson(input);`,
    ),
    [],
  );
});
