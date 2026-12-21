// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { age } from "../format.ts";

Deno.test("2.273: a run clock displays just the duration", () => {
  const at = 1234;
  assertEquals(age(at, at + 59_999, "run").text, "now");
  assertEquals(age(at, at + 3_720_000, "run").text, "1h 2m");
});

Deno.test("2.273: a run clock names the run to assistive technology", () => {
  const at = 1234;
  assertEquals(age(at, at + 59_999, "run").spoken, "Running, just started");
  assertEquals(age(at, at + 60_000, "run").spoken, "Running for 1 minute");
  assertEquals(
    age(at, at + 3_720_000, "run").spoken,
    "Running for 1 hour, 2 minutes",
  );
});
