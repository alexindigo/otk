// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { ContainerDrainSummary } from "@otk/protocol";
import {
  effectiveExecutionStatus,
  executionStatuses,
} from "../components/execution-status.ts";

function blockedDrain(
  overrides: Partial<ContainerDrainSummary> = {},
): ContainerDrainSummary {
  return {
    id: "drain-1",
    role: "source",
    peerInstance: "p-gen2",
    state: "active",
    moved: 1,
    busy: 0,
    blocked: 1,
    remaining: 1,
    missingModels: ["openai/gpt-6.1-sol (high)"],
    ...overrides,
  };
}

Deno.test("effectiveExecutionStatus maps active drains with missing models to red drain-blocked", () => {
  assertEquals(executionStatuses["drain-blocked"], {
    word: "Blocked",
    led: "error",
  });
  assertEquals(
    effectiveExecutionStatus("running", blockedDrain()),
    "drain-blocked",
  );
  assertEquals(
    effectiveExecutionStatus("running", blockedDrain({ role: "target" })),
    "drain-blocked",
  );
  assertEquals(
    effectiveExecutionStatus("running", blockedDrain({ missingModels: [] })),
    "running",
  );
  assertEquals(
    effectiveExecutionStatus("running", blockedDrain({ blocked: 0 })),
    "running",
  );
  assertEquals(
    effectiveExecutionStatus("running", blockedDrain({ state: "cancelled" })),
    "running",
  );
  assertEquals(
    effectiveExecutionStatus("stopped", undefined),
    "stopped",
  );
  assertEquals(
    effectiveExecutionStatus(undefined, undefined),
    undefined,
  );
});
