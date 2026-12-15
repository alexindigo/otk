// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { adaptersNeedRestart, noAppliedAdapters } from "../adapter-settings.ts";
import { adapterInstanceStatuses } from "../harnesses.ts";
import type { HarnessInstance } from "@otk/protocol";

Deno.test("restart depends on saved vs applied; waiting for a snapshot is not empty", function adapterRestart() {
  const savedOn = {
    kind: "first",
    label: "First",
    description: "First adapter",
    enabled: true,
    applied: false,
    locked: false,
  };
  assertEquals(noAppliedAdapters(undefined), false);
  assertEquals(noAppliedAdapters([savedOn]), true);
  assertEquals(adaptersNeedRestart([savedOn]), true);
  assertEquals(adaptersNeedRestart([{ ...savedOn, applied: true }]), false);
  assertEquals(
    adaptersNeedRestart([{ ...savedOn, enabled: false, applied: true }]),
    true,
  );
  assertEquals(noAppliedAdapters([{ ...savedOn, applied: true }]), false);
});

Deno.test("settings keep host and place availability separate from the saved setting", function adapterAvailability() {
  const host: HarnessInstance = {
    id: "host",
    kind: "native",
    adapterKind: "first",
    version: "1",
    label: "Local backend",
    status: "connected",
    capabilities: [],
  };
  const roster = {
    default: host.id,
    instances: [host, {
      ...host,
      id: "office",
      place: "office",
      label: "Office",
      status: "unavailable" as const,
      problem: { code: "dependency-missing", text: "Not installed" },
    }, { ...host, id: "other", adapterKind: "second" }],
  };
  assertEquals(adapterInstanceStatuses(roster, "first"), [
    { id: "host", text: "Host: connected", status: "running" },
    {
      id: "office",
      text: "Office: not available here (Not installed)",
      status: "unavailable",
    },
  ]);
  assertEquals(adapterInstanceStatuses(roster, "third"), []);
});
