// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { digestRowFloor } from "../native-policies.ts";

Deno.test("V1 scan turns retain a row floor within the configured batch", function testDigestRowFloor() {
  assertEquals(digestRowFloor({ batch: 1 }), 1);
  assertEquals(digestRowFloor({ batch: 100 }), 13);
});
