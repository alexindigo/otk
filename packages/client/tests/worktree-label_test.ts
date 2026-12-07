// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { worktreeLabel } from "../project-names.ts";

Deno.test("worktree labels drop the main checkout followed by any supported separator", () => {
  const main = "scripts-underground-proxmox";
  for (const separator of [".", "-", "_"]) {
    const name = `${main}${separator}addon-backup-helpers.pre-ark-20261031`;
    assertEquals(
      worktreeLabel(name, main, [name, "unrelated"]),
      "addon-backup-helpers.pre-ark-20261031",
    );
    assertEquals(
      worktreeLabel(name, main, [name]),
      "addon-backup-helpers.pre-ark-20261031",
    );
  }
  assertEquals(worktreeLabel(`${main}labs`, main, []), `${main}labs`);
});

Deno.test("worktree labels cut a common sibling prefix at the last separator", () => {
  const siblings = [
    "some.release_backup-one",
    "some.release_backup-two",
    "some.release_bundle",
  ];
  assertEquals(worktreeLabel(siblings[0], "main", siblings), "backup-one");
  assertEquals(worktreeLabel(siblings[1], "main", siblings), "backup-two");
  assertEquals(worktreeLabel(siblings[2], "main", siblings), "bundle");
  assertEquals(
    worktreeLabel("backups", "main", ["backups", "backfill"]),
    "backups",
  );
  assertEquals(worktreeLabel("one", "main", ["one", "two"]), "one");
});

Deno.test("worktree labels keep the full name if it would become empty or there are no siblings", () => {
  assertEquals(worktreeLabel("repo.", "repo", ["repo."]), "repo.");
  assertEquals(
    worktreeLabel("build.", "repo", ["build.", "build.test"]),
    "build.",
  );
  assertEquals(
    worktreeLabel("custom.branch", "repo", ["custom.branch"]),
    "custom.branch",
  );
  assertEquals(worktreeLabel("custom.branch", "repo", []), "custom.branch");
});
