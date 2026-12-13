// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { validateSmoke } from "../../scripts/tests/selection.ts";
import { nativeLane, nativeLanes } from "../../scripts/tests/lanes.ts";

Deno.test("collection keeps every required smoke contract with extra journeys", () => {
  const required = ["native-prompt", "attention", "navigation", "preferences"]
    .map((id) => ["@smoke", `@smoke.${id}`]);
  for (const version of [nativeLanes.A, "2.2.6", nativeLanes.C]) {
    const project = `oc-${version}`;
    validateSmoke([...required, ["@smoke", "@composer"]], project);
    assertThrows(() => validateSmoke(required.slice(1), project));
    assertThrows(() => validateSmoke([...required, required[0]], project));
    assertThrows(() => validateSmoke([], project));
  }
});

Deno.test("V2 lane defaults to 2.5.1 and can still run the 2.2.6 comparison", () => {
  assertEquals(nativeLanes.A, "2.5.1");
  assertEquals(nativeLane("2.5.1", "B"), "B");
  assertEquals(nativeLane("2.2.6", "A"), "A");
  assertEquals(nativeLane("2.2.6", "B"), "B");
  assertThrows(() => nativeLane("2.5.1", "C"));
});
