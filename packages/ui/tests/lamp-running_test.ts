// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { type CrumbRowItem, effectiveLampState } from "@otk/client";
import {
  lightDescription,
  showRunningRing,
} from "../components/status-light.ts";
import { bindCrumbItem } from "../components/crumb-coordinator.ts";
import {
  type CrumbItem,
  crumbPresentation,
} from "../components/crumb-presentation.ts";

Deno.test("showRunningRing renders only on blocked, finished, and dependencies lamps when work runs underneath (never working or none)", () => {
  assertEquals(showRunningRing("working", true), false);
  assertEquals(showRunningRing("blocked", true), true);
  assertEquals(showRunningRing("finished", true), true);
  assertEquals(showRunningRing("dependencies", true), true);
  assertEquals(showRunningRing("none", true), false);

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
  assertEquals(lightDescription("none", 0, true), "Working");
  assertEquals(lightDescription("none", 0, false), "No known activity");
  assertEquals(lightDescription("working", 0, true), "Working");
  assertEquals(lightDescription("blocked", 0, false), "Needs you");
  assertEquals(lightDescription("finished", 0, false), "Finished, not seen");
  assertEquals(
    lightDescription("dependencies", 2, false),
    "Running in terminal (2)",
  );
});

Deno.test("grey lamp with spinning ring is impossible across all light states and running flags", () => {
  for (
    const state of [
      "blocked",
      "working",
      "finished",
      "dependencies",
      "none",
    ] as const
  ) {
    for (const running of [false, true] as const) {
      assertEquals(
        effectiveLampState(state, running) === "none" &&
          showRunningRing(state, running),
        false,
        `${state} running=${running}`,
      );
    }
  }
});

Deno.test("bindCrumbItem and crumbPresentation project neutral running lamp to working without spinning ring", () => {
  const row: CrumbRowItem = {
    key: "s1",
    sessionID: "s1",
    title: "Parent session",
    lamp: { state: "none", working: true },
    current: true,
    required: true,
    childOfPrevious: false,
    depth: 0,
    helper: false,
    kind: "member",
    activePath: true,
    actions: { sidecarId: "local", directory: "/project" },
  };
  const bound = bindCrumbItem(
    row,
    { sidecarId: "local", directory: "/project" },
    undefined,
    () => 0,
  );
  assertEquals(bound.light, "working");

  const face = crumbPresentation(bound);
  assertEquals(face.light, "working");
  assertEquals(showRunningRing(face.light, face.running), false);
  assertEquals(lightDescription(face.light, 0, face.running), "Working");

  const measure = crumbPresentation(bound, false, true);
  assertEquals(measure.light, "none");
  assertEquals(measure.running, false);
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
    childOfPrevious: false,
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
