// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { visualCompletionFiles } from "../support/visual-completion-catalog.ts";

Deno.test("visual completion files exceed the menu bound with unique adapter paths", () => {
  const files = visualCompletionFiles("/workspace/release");
  assertEquals(files.filter((file) => !file.directory).length, 321);
  assertEquals(new Set(files.map((file) => file.canonicalPath)).size, 322);
  assertEquals(files[1], {
    path: "src",
    canonicalPath: "/workspace/release/src",
    directory: true,
  });
  assertEquals(files.at(-1), {
    path: "src/check-320.ts",
    canonicalPath: "/workspace/release/src/check-320.ts",
    directory: false,
  });
});
