// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertMatch, assertNotMatch } from "@std/assert";

const read = (file: string) =>
  Deno.readTextFile(new URL(`../components/${file}`, import.meta.url));

Deno.test("W2B: Tree places explicit trigger ports, never positional Disclosure children", async () => {
  const tree = await read("Tree.css");
  assertNotMatch(tree, /:nth-child/);
  for (const slot of ["glyph", "lead", "caption"]) {
    assert(tree.includes(`.otk-tree-trigger > .otk-tree-trigger-${slot}`));
  }
  assertMatch(
    tree,
    /\.otk-tree-compact-glyph\s*\{\s*grid-column: disclosure;/,
  );
  assertMatch(
    tree,
    /\.otk-tree-compact-meta\s*\{\s*grid-column: node;/,
  );
  const disclosure = await read("Disclosure.tsx");
  assertNotMatch(disclosure, /["']otk-tree-trigger["']/);
  assert(disclosure.includes("export interface DisclosureTriggerSlots"));
  for (
    const slot of [
      "triggerClass",
      "glyphSlotClass",
      "leadSlotClass",
      "captionSlotClass",
      "compactGlyphSlotClass",
      "compactMetaSlotClass",
    ]
  ) {
    assert(disclosure.includes(`slots?.${slot}`));
  }
  assertNotMatch(
    await read("Disclosure.css"),
    /grid-column:\s*(?:disclosure|node)\s*;/,
  );
  const source = await read("Tree.tsx");
  assert(source.includes("const toggleSlots: DisclosureTriggerSlots"));
  assert(source.includes("const spanningSlots: DisclosureTriggerSlots"));
  assert(source.includes("<TreeTriggerContext value={toggleSlots}>"));
  assert(source.includes("<TreeTriggerContext value={spanningSlots}>"));
});
