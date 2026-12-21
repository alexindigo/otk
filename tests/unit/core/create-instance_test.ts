// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { OperationFailure } from "@otk/protocol";
import {
  selectCreateInstance,
  selectCreateSlot,
} from "../../../core/placement.ts";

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

Deno.test("slot selection resolves matching adapter in place and never falls back to host", function sessionCreateSlot() {
  const placed = [
    { id: "c-primary", kind: "primary-kind", adapterKind: "primary-slot" },
    {
      id: "c-secondary",
      kind: "secondary-kind",
      adapterKind: "secondary-slot",
    },
    { id: "c-offline", kind: "offline-kind", adapterKind: "offline-slot" },
  ];
  function available(id: string) {
    return id !== "c-offline";
  }
  assertEquals(
    selectCreateSlot(undefined, "c-primary", placed, available),
    "c-primary",
  );
  assertEquals(
    selectCreateSlot("secondary-slot", "c-primary", placed, available),
    "c-secondary",
  );
  for (const slot of ["missing-slot", "offline-slot"]) {
    const error = assertThrows(function unavailableSlot() {
      selectCreateSlot(slot, "c-primary", placed, available);
    }, OperationFailure);
    assertEquals(
      error.facts?.reason,
      "That adapter is not available right now",
    );
  }
});
