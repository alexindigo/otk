// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  lightDescription,
  showRunningRing,
} from "../components/status-light.ts";
import {
  type CrumbItem,
  crumbPresentation,
} from "../components/crumb-presentation.ts";

Deno.test("showRunningRing renders only on non-green lamps when work runs underneath", () => {
  assertEquals(showRunningRing("working", true), false);
  assertEquals(showRunningRing("blocked", true), true);
  assertEquals(showRunningRing("finished", true), true);
  assertEquals(showRunningRing("dependencies", true), true);
  assertEquals(showRunningRing("none", true), true);

  for (
    const state of [
      "blocked",
      "working",
      "finished",
      "dependencies",
      "none",
    ] as const
  ) {
    assertEquals(showRunningRing(state, false), false, state);
    assertEquals(showRunningRing(state, undefined), false, state);
  }
});

Deno.test("lightDescription appends work running only when showRunningRing is active", () => {
  assertEquals(lightDescription("blocked", 0, true), "Needs you, work running");
  assertEquals(
    lightDescription("finished", 0, true),
    "Finished, not seen, work running",
  );
  assertEquals(
    lightDescription("dependencies", 2, true),
    "Running in terminal (2), work running",
  );
  assertEquals(
    lightDescription("none", 0, true),
    "No known activity, work running",
  );
  assertEquals(lightDescription("working", 0, true), "Working");
  assertEquals(lightDescription("blocked", 0, false), "Needs you");
  assertEquals(lightDescription("finished", 0, false), "Finished, not seen");
  assertEquals(
    lightDescription("dependencies", 2, false),
    "Running in terminal (2)",
  );
});

Deno.test("crumbPresentation forwards lamp running state only on live faces, never measurement faces", () => {
  const item: CrumbItem = {
    key: "s1",
    sessionID: "s1",
    title: "Parent session",
    lamp: { state: "blocked", working: true },
    light: "blocked",
    current: true,
    required: true,
    family: "s1",
    visibleDepth: 0,
    depth: 0,
    helper: false,
    kind: "member",
    activePath: true,
    actions: { sidecarId: "local", directory: "/project" },
  };
  assertEquals(crumbPresentation(item).running, true);
  assertEquals(crumbPresentation(item, false, true).running, false);
  assertEquals(
    crumbPresentation({ ...item, lamp: { state: "blocked" } }).running,
    false,
  );
});
