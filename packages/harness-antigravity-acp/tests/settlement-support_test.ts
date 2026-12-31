// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { registration } from "../adapter.ts";

Deno.test("ACP registration cannot advertise settlement until it confirms completion", () => {
  assertEquals(registration.supportsSettlement, false);
});
