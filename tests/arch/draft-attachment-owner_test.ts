// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sourceInventory } from "./analysis.ts";
import { member, modulePath, ViewSource } from "./state-lint-source.ts";

const adapter = "packages/client/draft-attachment-db.ts";
const owner = "packages/client/drafts.ts";
const storage = "packages/client/browser-storage.ts";
const check = (files: ReadonlyMap<string, string>): string[] => {
  const violations: string[] = [];
  for (const [path, text] of files) {
    if (!/openBrowserDatabase|draft-attachment-db/.test(text)) continue;
    const source = new ViewSource(path, text, new Map());
    for (const node of source.all) {
      if (
        (node.type === "ImportDeclaration" ||
          node.type === "ExportAllDeclaration" ||
          node.type === "ExportNamedDeclaration") &&
        node.source && modulePath(path, node.source.value) === adapter &&
        path !== owner
      ) violations.push(`${path}: attachment adapter belongs to Drafts`);
      if (
        path === adapter || path === storage ||
        (!member(node) && node.type !== "Identifier")
      ) {
        continue;
      }
      const ref = source.ref(node);
      if (
        ref?.node.type === "Identifier" &&
        (ref.node.name === "openBrowserDatabase" ||
          ref.keys.includes("openBrowserDatabase"))
      ) {
        violations.push(
          `${path}: only the Draft attachment adapter may use IndexedDB`,
        );
      }
    }
  }
  return [...new Set(violations)];
};

Deno.test("IndexedDB is an exclusive Draft attachment adapter, not an archive or view capability", async () => {
  const files = await sourceInventory({
    directories: ["packages/client/", "packages/ui/", "web/src/"],
    include: (path) => /\.tsx?$/.test(path) && !path.includes("/tests/"),
  });
  assertEquals(check(files), []);
  assertEquals(
    check(
      new Map([
        [adapter, `openBrowserDatabase("drafts", 1, upgrade)`],
        [
          owner,
          `import { draftAttachmentDB } from "./draft-attachment-db.ts";`,
        ],
        [
          "packages/ui/Foo.tsx",
          `import { openBrowserDatabase } from "../client/browser-storage.ts";`,
        ],
        [
          "packages/client/branch-history.ts",
          `export * from "./draft-attachment-db.ts";`,
        ],
      ]),
    ),
    [
      "packages/ui/Foo.tsx: only the Draft attachment adapter may use IndexedDB",
      "packages/client/branch-history.ts: attachment adapter belongs to Drafts",
    ],
  );
});
