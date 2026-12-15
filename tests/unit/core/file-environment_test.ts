// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { hostEnvironmentFiles } from "../../../core/files/environment.ts";
import { tempDir, test } from "../../support/resources.ts";

test("the host files facet returns Git verdicts and honors cancellation", async function testHostIgnoredFiles() {
  const root = await tempDir("host-files-ignore-");
  const init = await new Deno.Command("git", { args: ["init", "-q", root] })
    .output();
  assertEquals(init.code, 0);
  await Deno.writeTextFile(root + "/.gitignore", "pruned/\n*.log\n!keep.log\n");
  const { ignored } = hostEnvironmentFiles(), lifetime = new AbortController();
  const input = { path: root, entries: ["pruned/", "drop.log", "keep.log"] };
  const call = { signal: lifetime.signal };
  assert(ignored);
  assertEquals(await ignored(input, call), {
    ignored: ["pruned/", "drop.log"],
  });
  lifetime.abort();
  await assertRejects(() => ignored(input, call), DOMException);
});
