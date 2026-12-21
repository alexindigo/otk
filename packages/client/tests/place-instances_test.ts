// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { HarnessInstance, HarnessRoster } from "@otk/protocol";
import { connectionState, unavailableHarnesses } from "../connection.ts";
import { placeInstanceStatuses, updateHarnesses } from "../harnesses.ts";
import { placeDraftInstances } from "../task-navigation.ts";

const primary: HarnessInstance = {
  id: "primary",
  place: "work",
  label: "Workbench: First",
  displayName: "First",
  version: "1",
  kind: "test.first",
  status: "connected",
  capabilities: [],
};
const secondary: HarnessInstance = {
  ...primary,
  id: "secondary",
  label: "Workbench: Second",
  displayName: "Second",
  status: "unavailable",
  problem: { code: "dependency-missing", text: "The agent is not installed" },
};

Deno.test("a settled unavailable instance remains in its place, but cannot offer a session or signal an outage", function quietUnavailableInstance() {
  const roster: HarnessRoster = {
    default: primary.id,
    instances: [primary, secondary],
  };
  assertEquals(placeInstanceStatuses(roster, "another"), []);
  assertEquals(placeInstanceStatuses(roster, "work"), [
    { id: primary.id, text: "First: connected", status: "running" },
    {
      id: secondary.id,
      text: "Second: not available here (The agent is not installed)",
      status: "unavailable",
    },
  ]);
  assertEquals(
    placeDraftInstances("work", roster.instances).map((item) => item.id),
    [primary.id],
  );
  const connection = {
    label: "Server",
    status: "connected",
    harness: "connected",
    roster,
  } as const;
  assertEquals(unavailableHarnesses(connection), "");
  assertEquals(connectionState(connection), "connected");
});

Deno.test("future instance statuses read as unavailable with their reason", function unknownWireStatus() {
  const roster: HarnessRoster = { default: primary.id, instances: [primary] };
  const target = {
    ...secondary,
    status: "test.future",
  } as unknown as HarnessInstance;
  const each = updateHarnesses(roster, {
    t: "harness",
    state: "connected",
    target,
  });
  assertEquals(each.instances.at(-1), secondary);
});

Deno.test("a full harness update retires missing places and adds new ones atomically", function liveRoster() {
  const roster = { default: primary.id, instances: [primary, secondary] };
  const fresh = { ...primary, id: "fresh" };
  const next = updateHarnesses(roster, {
    t: "harness",
    state: "connected",
    target: primary,
    roster: { default: primary.id, instances: [primary, fresh] },
  });
  assertEquals(next.instances.map((item) => item.id), [primary.id, fresh.id]);
  assertEquals(
    placeDraftInstances("work", next.instances).map((item) => item.id),
    [primary.id, fresh.id],
  );
  assertEquals(roster.instances.map((item) => item.id), [
    primary.id,
    secondary.id,
  ]);
});
