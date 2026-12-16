// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  TargetCapabilities,
  TargetExecEvent,
  TargetPullEvent,
  TargetRecord,
  TargetScope,
  TargetStatus,
} from "../mod.ts";

Deno.test("target-contract exports pure structural types for providers and broker", () => {
  const scope: TargetScope = { kind: "program", id: "prog-1" };
  const capabilities: TargetCapabilities = {
    lifecycle: { start: true, stop: false },
    snapshots: { list: true, create: true, revert: false, delete: false },
  };
  const record: TargetRecord = {
    id: "vm-1",
    label: "Build VM",
    provider: "libvirt-local",
    config: { uri: "qemu:///session", domain: "vm-1" },
    capabilities,
    revision: 1,
    createdAt: 100,
    updatedAt: 100,
  };
  const status: TargetStatus = {
    id: record.id,
    state: "running",
    workspace: "/home/tester/work",
  };
  const execEvent: TargetExecEvent = { t: "exit", code: 0 };
  const pullEvent: TargetPullEvent = {
    t: "end",
    sha256: "0".repeat(64),
    size: 0,
  };
  assertEquals(scope.kind, "program");
  assertEquals(status.state, "running");
  assertEquals(execEvent.t, "exit");
  assertEquals(pullEvent.t, "end");
});
