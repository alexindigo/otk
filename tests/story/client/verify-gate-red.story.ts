// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";

Deno.test("throwaway gate check: broken story fails fast shard", () => {
  assertEquals(1, 2);
});
