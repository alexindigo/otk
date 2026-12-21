// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { nativeDiff } from "../native-diff.ts";

const patch =
  "--- a/example.ts\n+++ b/example.ts\n@@ -1,2 +1,2 @@\n before\n-old\n+new\n";

Deno.test("native diff facts preserve hunk line numbers and add/delete/rename status", function testNativeDiff() {
  const [diff] = nativeDiff(patch);
  assertEquals(diff.additions, 1);
  assertEquals(diff.deletions, 1);
  assertEquals(
    diff.hunks[0].lines.map((line) => [line.kind, line.oldNo, line.newNo]),
    [
      ["context", 1, 1],
      ["del", 2, undefined],
      ["add", undefined, 2],
    ],
  );
  assertEquals(
    nativeDiff(patch.replace("b/example.ts", "b/moved.ts"))[0].status,
    "moved",
  );
  const [added] = nativeDiff(
    "--- /dev/null\n+++ b/added.ts\n@@ -0,0 +1,1 @@\n+new\n",
  );
  assertEquals([added.path, added.status, added.additions, added.deletions], [
    "added.ts",
    "added",
    1,
    0,
  ]);
  const [deleted] = nativeDiff(
    "--- a/deleted.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-old\n",
  );
  assertEquals([
    deleted.path,
    deleted.status,
    deleted.additions,
    deleted.deletions,
  ], ["deleted.ts", "deleted", 0, 1]);
});
