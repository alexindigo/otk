// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { compareMessages } from "../native-page-order.ts";

Deno.test("native page order uses durable position, then clock for unsequenced messages", function testNativePageOrder() {
  const older = { id: "older", sourceOrder: 1, time: { created: 12 } };
  const later = { id: "later", sourceOrder: 2, time: { created: 10 } };
  assertEquals([later, older].sort(compareMessages), [older, later]);
  const clockOnly = { id: "unsequenced", time: { created: 11 } };
  assertEquals([older, clockOnly].sort(compareMessages), [clockOnly, older]);
  assertEquals([clockOnly, later].sort(compareMessages), [later, clockOnly]);
  const tied = { id: "a", sourceOrder: 1, time: { created: 20 } };
  assertEquals([older, tied].sort(compareMessages), [tied, older]);
});
