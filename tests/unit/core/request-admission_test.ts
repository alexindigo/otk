// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  admitBackgroundRead,
  requestLane,
} from "../../../core/requests/admission.ts";
import { ExecutionFailure } from "../../../core/requests/failures.ts";

Deno.test("admission class comes from effect policy, not from the wire", () => {
  for (const kind of ["native", "local", "prepared-local"] as const) {
    assertEquals(requestLane({ kind }), "action");
  }
  for (const kind of ["read", "lease"] as const) {
    assertEquals(requestLane({ kind }), "background");
    assertEquals(requestLane({ kind, foreground: true }), "foreground");
  }
  admitBackgroundRead("background", false);
  assertEquals(
    assertThrows(
      () => admitBackgroundRead("background", true),
      ExecutionFailure,
    ).failure.code,
    "request.capacity",
  );
});
