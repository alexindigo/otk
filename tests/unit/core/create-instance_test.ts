// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { OperationFailure } from "@otk/protocol";
import { selectCreateInstance } from "../../../core/placement.ts";

Deno.test("session creation keeps the default unless an available instance was explicitly selected", function sessionCreateTarget() {
  const placed = ["default", "ready", "offline"];
  function connected(id: string) {
    return id === "ready" || id === "foreign";
  }
  assertEquals(
    selectCreateInstance(undefined, "default", placed, connected),
    "default",
  );
  assertEquals(
    selectCreateInstance("ready", "default", placed, connected),
    "ready",
  );
  for (const id of ["foreign", "offline"]) {
    const error = assertThrows(function unavailable() {
      selectCreateInstance(id, "default", placed, connected);
    }, OperationFailure);
    assertEquals(
      error.facts?.reason,
      "That adapter is not available in this container right now",
    );
  }
});
