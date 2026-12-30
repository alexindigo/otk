// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertExists, assertStrictEquals } from "@std/assert";
import ts from "typescript";
import type {
  PopoverAnchor,
  PopoverControl,
} from "../components/surface/Popover.tsx";

/** Exercise the real control binding without rendering JSX or a native popover. */
async function commandMenuControlBinding(
  receive: (control: PopoverControl) => void,
): Promise<(control: PopoverControl) => void> {
  const source = await Deno.readTextFile(
    new URL("../components/CommandMenu.tsx", import.meta.url),
  );
  const file = ts.createSourceFile(
    "CommandMenu.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let binding: ts.Expression | undefined;
  function visit(node: ts.Node): void {
    if (
      ts.isJsxAttribute(node) && node.name.getText(file) === "control" &&
      node.initializer && ts.isJsxExpression(node.initializer)
    ) binding = node.initializer.expression;
    ts.forEachChild(node, visit);
  }
  visit(file);
  assertExists(binding);
  const { outputText } = ts.transpileModule(
    `const bind = ${binding.getText(file)};`,
    { compilerOptions: { target: ts.ScriptTarget.ESNext } },
  );
  const unexpected = () => {
    throw new Error(
      "Updating a control must not capture or clear menu actions",
    );
  };
  return new Function(
    "props",
    "capture",
    "clear",
    `let menu;\n${outputText}\nreturn bind;`,
  )({ control: receive }, unexpected, unexpected);
}

Deno.test("CommandMenu forwards update anchors and results without changing menu actions", async () => {
  let forwarded: PopoverControl | undefined;
  const bind = await commandMenuControlBinding((control) =>
    forwarded = control
  );
  const anchors: (PopoverAnchor | undefined)[] = [];
  let result = false;
  const unexpected = () => {
    throw new Error("Updating a control must not open or close the menu");
  };
  const control: PopoverControl = {
    expanded: () => false,
    open: unexpected,
    update: (anchor) => {
      anchors.push(anchor);
      return result;
    },
    close: unexpected,
    contains: () => false,
  };
  bind(control);
  assertExists(forwarded);
  assertStrictEquals(forwarded.update, control.update);
  assertEquals(forwarded.update(), false);
  const anchor: PopoverAnchor = {
    x: 12,
    y: 34,
    origin: {} as HTMLElement,
  };
  result = true;
  assertEquals(forwarded.update(anchor), true);
  assertEquals(anchors.length, 2);
  assertStrictEquals(anchors[0], undefined);
  assertStrictEquals(anchors[1], anchor);
});
