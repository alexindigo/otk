// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { Source, uiSources } from "./analysis.ts";
import { property } from "./syntax.ts";
function positionalReads(text: string): number {
  const source = new Source(text);
  // Owner methods may supply contractually parallel arrays (e.g. a fixed
  // question form's answers). Local reactive collection accessors are the
  // parent-list rereads that can outlive the keyed row's former position.
  return source.all.filter((node) =>
    (node.type === "MemberExpression" ||
      node.type === "OptionalMemberExpression") &&
    node.computed && node.object.type === "CallExpression" &&
    node.object.callee.type === "Identifier" &&
    node.property.type !== "NumericLiteral" &&
    node.property.type !== "StringLiteral"
  ).length;
}
Deno.test("reactive list rows do not re-enter a changing parent collection by position", async () => {
  const errors: string[] = [];
  for (const [path, text] of await uiSources()) {
    if (!path.endsWith(".css") && positionalReads(text)) errors.push(path);
  }
  assertEquals(errors, []);
  assertEquals(positionalReads("const visible = n => crumbs()[n].id"), 1);
  assertEquals(positionalReads("group()[at() - 1]?.destructive"), 1);
  assertEquals(
    positionalReads(
      "snapshot.map((row, index) => ({row, first: index === 0}))",
    ),
    0,
  );
});

function missingRecordKeys(text: string): string[] {
  const source = new Source(text);
  const errors: string[] = [];
  for (const node of source.all) {
    if (
      node.type === "JSXOpeningElement" &&
      node.name.type === "JSXIdentifier"
    ) {
      const name = node.name.name;
      if (name === "For" || name === "VirtualList") {
        const key = source.attr(node, name === "For" ? "keyed" : "keys");
        if (
          key?.type !== "JSXExpressionContainer" ||
          key.expression.type === "BooleanLiteral" ||
          key.expression.type === "JSXEmptyExpression"
        ) errors.push(name);
      }
    } else if (
      node.type === "CallExpression" &&
      node.callee.type === "Identifier" && node.callee.name === "mapArray"
    ) {
      const options = node.arguments[2];
      if (
        options?.type !== "ObjectExpression" ||
        !options.properties.some((entry) =>
          entry.type === "ObjectProperty" &&
          property(entry.key) === "keyed" &&
          entry.value.type !== "BooleanLiteral"
        )
      ) {
        errors.push("mapArray");
      }
    }
  }
  return errors;
}

Deno.test("transcript and sidebar record renderers declare stable keys", async () => {
  assertEquals(
    missingRecordKeys(`
    <For each={rows()} keyed={(row) => row.id}>{row}</For>;
    <VirtualList keys={ids()} render={render}/>;
    mapArray(items, render, { keyed: item => item.key });
  `),
    [],
  );
  assertEquals(
    missingRecordKeys(`
    <For each={rows()}>{row}</For>;
    <For each={rows()} keyed={false}>{row}</For>;
    <VirtualList render={render}/>;
    mapArray(items, render);
  `),
    ["For", "For", "VirtualList", "mapArray"],
  );
  for (
    const name of ["VirtualList", "ProjectSessions", "ProjectInbox", "Sidebar"]
  ) {
    const path = `../../packages/ui/components/${name}.tsx`;
    assertEquals(
      missingRecordKeys(
        await Deno.readTextFile(new URL(path, import.meta.url)),
      ),
      [],
      name,
    );
  }
});
