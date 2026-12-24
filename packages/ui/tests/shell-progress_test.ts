// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { shellProgressText } from "../shell/progress-text.ts";

Deno.test("shell progress belongs to the selected session or the project", () => {
  const indexing = "Indexing sessions: 1 of 3";
  const loading = "Loading earlier messages...";
  const digest = () => indexing;
  assertEquals(shellProgressText(true, "", digest), "");
  assertEquals(shellProgressText(true, loading, digest), loading);
  assertEquals(shellProgressText(false, "", digest), indexing);
});
