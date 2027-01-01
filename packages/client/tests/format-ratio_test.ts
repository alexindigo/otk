// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { formatRatio } from "../format.ts";

Deno.test("ratio formatting preserves numeric and monetary readings", () => {
  assertEquals(formatRatio("3", "10"), "3 / 10");
  assertEquals(formatRatio("$3.25", "$10.00"), "$3.25 / $10.00");
});
