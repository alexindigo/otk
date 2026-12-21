// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { basename, dirname } from "@std/path";
import { sidebarWorktreeSeeds } from "../support/visual-worktrees.ts";

Deno.test("sidebar scene seeds three long sibling checkouts under one project", () => {
  const main = "/workspace/projects/otk";
  const [root, ...worktrees] = sidebarWorktreeSeeds(main, "otk");
  assertEquals(root.directory, main);
  assertEquals(root.topology, {
    repoID: "otk",
    canonicalRoot: main,
    leafDirectory: main,
  });
  assertEquals(worktrees.length, 3);
  const prefix = "infrastructure-release-automation.";
  const names = worktrees.map(({ directory, topology }) => {
    assertEquals(dirname(directory), dirname(main));
    assertEquals(topology, {
      repoID: "otk",
      canonicalRoot: main,
      leafDirectory: directory,
      parentDirectory: main,
    });
    const name = basename(directory);
    assert(name.startsWith(prefix));
    return name;
  });
  assertEquals(new Set(names).size, 3);
});
