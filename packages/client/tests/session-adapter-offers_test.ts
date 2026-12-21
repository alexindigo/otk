// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { HarnessInstance } from "@otk/protocol";
import { placeDraftInstances } from "../task-navigation.ts";

Deno.test("placeDraftInstances offers only the connected adapters in the placed profile", function offersForPlace() {
  const base: HarnessInstance = {
    id: "profile",
    label: "Project",
    displayName: "First",
    kind: "first",
    version: "1",
    status: "connected",
    capabilities: [],
  };
  const extra: HarnessInstance = {
    ...base,
    id: "extra",
    profileID: base.id,
    displayName: "Second",
  };
  const offline: HarnessInstance = {
    ...extra,
    id: "offline",
    status: "reconnecting",
  };
  const foreign: HarnessInstance = {
    ...extra,
    id: "foreign",
    profileID: "elsewhere",
  };
  assertEquals(
    placeDraftInstances(base.id, [base, offline, foreign]).map((t) => t.id),
    ["profile"],
  );
  assertEquals(
    placeDraftInstances(base.id, [base, offline, extra, foreign]).map((t) => ({
      id: t.id,
      displayName: t.displayName,
    })),
    [
      { id: "profile", displayName: "First" },
      { id: "extra", displayName: "Second" },
    ],
  );
  assertEquals(placeDraftInstances(undefined, [base, extra]), []);
});
