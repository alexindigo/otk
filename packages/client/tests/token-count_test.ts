// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { tokenCount } from "../usage.ts";

Deno.test("tokenCount separates the displayed number from the spoken unit", () => {
  assertEquals(tokenCount(213_039), {
    display: "213,039",
    label: "213,039 tokens",
  });
  assertEquals(tokenCount(42_446, "compact"), {
    display: "42.4K",
    label: "42.4K tokens",
  });
  assertEquals(tokenCount(42_446, "compact-audited"), {
    display: "42.4K",
    label: "42,446 tokens",
  });
  assertEquals(tokenCount(48_000, "compact", 2400), {
    display: "48K to 2.4K",
    label: "48K to 2.4K tokens",
  });
  assertEquals(tokenCount(1).label, "1 token");
  assertEquals(tokenCount(0).label, "0 tokens");
});
