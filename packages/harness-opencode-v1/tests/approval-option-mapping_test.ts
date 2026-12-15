// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { permissionDecision, permissionOptions } from "../permissions.ts";

Deno.test("V1 approval options retain the stock menu and native decisions", () => {
  assertEquals(permissionOptions, standardPermissionOptions);
  for (const option of standardPermissionOptions) {
    assertEquals(permissionDecision(option.id), option.id);
  }
  assertThrows(
    () => permissionDecision("Allow once"),
    Error,
    "Invalid permission option",
  );
});
