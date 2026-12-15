// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertMatch } from "@std/assert";
import { ascendingID } from "../native-identity.ts";

Deno.test("V2 generated message IDs preserve native format and order", function testNativeIdentity() {
  const first = ascendingID("msg");
  const next = ascendingID("msg");
  assertMatch(first, /^msg_[\da-f]{12}[\da-zA-Z]{14}$/);
  assertMatch(next, /^msg_[\da-f]{12}[\da-zA-Z]{14}$/);
  assert(first < next);
});
