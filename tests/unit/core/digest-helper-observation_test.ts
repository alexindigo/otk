// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { helperObservation } from "../../../core/digest/helper-observation.ts";

Deno.test("worker inventory routes opted-in transcript changes for non-deleted helpers", function testHelperObservation() {
  const child = { parent_id: "parent", deleted_at: null };
  assertEquals(helperObservation(true, "messages", child), "changed");
  assertEquals(helperObservation(true, "messages"), undefined);
  assertEquals(
    helperObservation(true, "messages", { ...child, parent_id: null }),
    undefined,
  );
  assertEquals(
    helperObservation(true, "messages", { ...child, deleted_at: 1 }),
    undefined,
  );
  assertEquals(helperObservation(true, "attention", child), undefined);
  assertEquals(helperObservation(false, "messages", child), undefined);
  assertEquals(helperObservation(false, "helper"), "changed");
  assertEquals(helperObservation(false, "helper-hint"), "hint");
});
