// SPDX-License-Identifier: LGPL-3.0-only
import { assertArrayIncludes, assertEquals } from "@std/assert";
import { select } from "../../scripts/tests/selection.ts";

const composerSpecs = [
  "tests/browser/behavior/composer/model-picker.spec.ts",
  "tests/browser/behavior/composer/prompt-toolbar.spec.ts",
  "tests/browser/behavior/composer/send-queue.spec.ts",
];

// Complete `paths` arrays from the four merge dry-run selection.json receipts,
// rather than Git refs (the dry-run candidates need not survive Git GC).
const receipts = await Deno.readTextFile(
  new URL("./fixtures/multi-harness-gate-paths.txt", import.meta.url),
);
for (const receipt of receipts.trim().split("\n\n")) {
  const [label, ...paths] = receipt.split("\n");
  Deno.test(`${label}: the historical diff selects the picker and toolbar`, () => {
    const { browserSpecs, areas } = select(paths, [], label);
    assertArrayIncludes(browserSpecs, composerSpecs);
    assertArrayIncludes(areas, ["composer"]);
  });
}

Deno.test("UI-only changes keep their ordinary area without adding owner specs", () => {
  const selection = select(["packages/ui/components/Prompt.tsx"], [], "base");
  assertArrayIncludes(selection.areas, ["composer"]);
  assertEquals(selection.browserSpecs, []);
});

Deno.test("inline path layout owners select the exact visual witness", () => {
  const spec = "tests/browser/contracts/visual/file-paths.spec.ts";
  const owners = [
    "packages/ui/components/ActionButton.tsx",
    "packages/ui/components/Blocks.css",
    "packages/ui/components/Blocks.tsx",
    "packages/ui/components/Message.css",
    "packages/ui/components/PathLink.css",
    "packages/ui/components/PathLink.tsx",
    "packages/ui/shell/Shell.css",
    "packages/ui/theme.css",
  ];
  assertEquals(
    owners.filter((owner) =>
      !select([owner], [], "base").browserSpecs.includes(spec)
    ),
    [],
  );
});
