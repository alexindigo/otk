// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  adapterSettingsSnapshot,
  parseAdapterSet,
} from "../../../core/features/adapters.ts";

Deno.test("adapter settings projects saved, applied and locked independently", function projection() {
  const definition = {
    kind: "fixture",
    label: "Agent",
    description: "Starts an agent",
  };
  const saved = new Map([[definition.kind, true]]);
  assertEquals(
    adapterSettingsSnapshot(
      [definition],
      { override: false, enabled: [] },
      saved,
      new Set(),
    ),
    {
      items: [{ ...definition, enabled: true, applied: false, locked: false }],
    },
  );
  assertEquals(
    adapterSettingsSnapshot(
      [definition],
      { override: true, enabled: [] },
      saved,
      new Set(),
    ),
    {
      items: [{ ...definition, enabled: false, applied: false, locked: true }],
    },
  );
});

Deno.test("adapter writes accept only a registered kind and an explicit boolean", function validation() {
  const known = new Set(["fixture"]);
  assertEquals(parseAdapterSet({ kind: "fixture", enabled: false }, known), {
    kind: "fixture",
    enabled: false,
  });
  assertThrows(() =>
    parseAdapterSet({ kind: "fixture", enabled: true, mode: "now" }, known)
  );
  assertThrows(() =>
    parseAdapterSet({ kind: "fixture", enabled: "true" }, known)
  );
  assertThrows(() =>
    parseAdapterSet({ kind: "unknown", enabled: true }, known)
  );
});
