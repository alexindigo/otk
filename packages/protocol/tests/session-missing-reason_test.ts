// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sessionMissingReason } from "../requests.ts";

Deno.test("the missing-session reason agrees with its count", () => {
  assertEquals(sessionMissingReason(1), "That session is no longer available.");
  assertEquals(
    sessionMissingReason(3),
    "Those sessions are no longer available.",
  );
});
