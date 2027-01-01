// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { scalarMeterClass } from "../components/scalar-meter.ts";

Deno.test("scalar meter keeps existing variants and shares quota painting", () => {
  assertEquals(scalarMeterClass("context"), "otk-context-bar");
  assertEquals(scalarMeterClass("usage"), "otk-usage-context-bar");
  assertEquals(scalarMeterClass("quota"), "otk-quota-bar");
});
