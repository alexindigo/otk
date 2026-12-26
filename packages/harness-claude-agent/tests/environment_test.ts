// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { childEnvironment, parentSessionMarkers } from "../environment.ts";

Deno.test("an undefined entry is removed from the inherited environment, not set", () => {
  const { env, unset } = childEnvironment({ KEPT: "1", GONE: undefined });
  assertEquals(env, { KEPT: "1" });
  assert(unset.includes("GONE"));
  assert(!unset.includes("KEPT"));
});

Deno.test("markers of a parent Claude Code session are never inherited", () => {
  assertEquals(childEnvironment({}).unset, [...parentSessionMarkers]);
});

Deno.test("a marker the SDK sets itself is set and not also removed", () => {
  const { env, unset } = childEnvironment({ CLAUDE_EFFORT: "high" });
  assertEquals(env, { CLAUDE_EFFORT: "high" });
  assert(!unset.includes("CLAUDE_EFFORT"));
});
