// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { isCollectionRefreshing } from "../server-session-rows.ts";

Deno.test("isCollectionRefreshing keeps covered or refreshing primary scope out of cold loading despite uncovered secondary worktree scopes", () => {
  assertEquals(
    isCollectionRefreshing(true, "/repo", [
      { input: { directory: "/repo" }, confirmed: true, refreshing: false },
      {
        input: { directory: "/repo.wt1" },
        confirmed: false,
        refreshing: false,
      },
    ]),
    true,
  );
  assertEquals(
    isCollectionRefreshing(true, "/repo", [
      { input: { directory: "/repo" }, confirmed: false, refreshing: true },
      {
        input: { directory: "/repo.wt1" },
        confirmed: false,
        refreshing: false,
      },
    ]),
    true,
  );
  assertEquals(
    isCollectionRefreshing(true, "/repo", [
      { input: { directory: "/repo" }, confirmed: false, refreshing: false },
      { input: { directory: "/repo.wt1" }, confirmed: true, refreshing: false },
    ]),
    false,
  );
  assertEquals(
    isCollectionRefreshing(false, "/repo", [
      { input: { directory: "/repo" }, confirmed: true, refreshing: false },
    ]),
    false,
  );
  assertEquals(isCollectionRefreshing(true, "/repo", []), false);
});
