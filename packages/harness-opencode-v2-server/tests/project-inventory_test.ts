// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  nativeProjectMetadata,
  V2ProjectInventory,
} from "../project-presentation.ts";

Deno.test("OC2I8 V2 refreshes inventory for changed or unknown project fingerprints, not presentation updates", function testProjectInventoryRefresh() {
  const inventory = new V2ProjectInventory();
  const observed = nativeProjectMetadata({
    id: "repo",
    canonical: "/repo",
    sandboxes: ["/leaf"],
    time: { updated: 10 },
  })!;
  const renamed = {
    ...observed,
    updated: 20,
    presentation: { id: "repo", name: "Renamed" },
  };
  const moved = nativeProjectMetadata({
    id: "repo",
    canonical: "/moved",
    sandboxes: ["/leaf"],
    time: { updated: 10 },
  })!;

  assertEquals(inventory.needsRefresh(observed), true);
  inventory.observe([{ id: "repo", topology: observed.topology }]);
  assertEquals(inventory.needsRefresh(renamed), false);
  assertEquals(inventory.needsRefresh(moved), true);
  assertEquals(
    inventory.needsRefresh(moved),
    true,
    "an event is not inventory",
  );
  assertEquals(inventory.needsRefresh(undefined), true);
});

Deno.test("OC2I8 V2 replaces full inventory fingerprints and retains unrelated scoped observations", function testProjectInventoryScope() {
  const inventory = new V2ProjectInventory();
  const a = { presentation: { id: "a" }, updated: 1, topology: "a" };
  const b = { presentation: { id: "b" }, updated: 1, topology: "b" };
  const moved = { ...a, topology: "moved" };
  inventory.observe([{ id: "a", topology: a.topology }, {
    id: "b",
    topology: b.topology,
  }]);
  inventory.observe([{ id: "a", topology: moved.topology }], "/moved");
  assertEquals(inventory.needsRefresh(moved), false);
  assertEquals(inventory.needsRefresh(b), false);
  inventory.observe([{ id: "a" }], "/moved");
  assertEquals(inventory.needsRefresh(moved), true);
  assertEquals(inventory.needsRefresh(b), false);
  inventory.observe([{ id: "a", topology: moved.topology }]);
  assertEquals(inventory.needsRefresh(b), true);
  inventory.clear();
  assertEquals(inventory.needsRefresh(moved), true);
});
