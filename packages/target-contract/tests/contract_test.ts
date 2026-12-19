// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type TargetCapabilities,
  TargetError,
  type TargetExecEvent,
  type TargetMode,
  type TargetProviderDescriptor,
  type TargetPullEvent,
  type TargetRecord,
  type TargetScope,
  type TargetStatus,
  toSafeTargetError,
} from "../mod.ts";

Deno.test("target-contract exports pure structural types for providers and broker", () => {
  const scope: TargetScope = { kind: "program", id: "prog-1" };
  const mode: TargetMode = "static";
  const capabilities: TargetCapabilities = {
    lifecycle: { start: true, stop: false },
    snapshots: { list: true, create: true, revert: false, delete: false },
  };
  const descriptor: TargetProviderDescriptor = {
    kind: "libvirt-local",
    label: "Local libvirt VM",
    description: "Test descriptor",
    modes: ["static"],
    fields: [{
      key: "workspace",
      title: "Workspace",
      type: "string",
      required: true,
    }],
    supportedCapabilities: capabilities,
  };
  const record: TargetRecord = {
    id: "vm-1",
    label: "Build VM",
    provider: "libvirt-local",
    mode,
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
  assertEquals(descriptor.modes, ["static"]);
  assertEquals(record.mode, "static");
  assertEquals(status.state, "running");
  assertEquals(execEvent.t, "exit");
  assertEquals(pullEvent.t, "end");
});

Deno.test("TargetError and toSafeTargetError preserve typed safe messages and redact raw host errors", () => {
  const cause = new Error("virsh -c qemu+ssh://root@192.168.122.1/system fail");
  const typed = new TargetError(
    "guest_stopped",
    "Target is stopped",
    { status: 409, cause },
  );
  assert(typed instanceof Error);
  assertEquals(typed.name, "TargetError");
  assertEquals(typed.code, "guest_stopped");
  assertEquals(typed.safeMessage, "Target is stopped");
  assertEquals(typed.status, 409);
  assertEquals(typed.cause, cause);
  assertEquals(toSafeTargetError(typed), {
    code: "guest_stopped",
    safeMessage: "Target is stopped",
    status: 409,
  });

  // Invalid status on TargetError falls back to 500.
  assertEquals(
    toSafeTargetError(
      new TargetError("bad_status", "Safe msg", { status: 200 }),
    ),
    { code: "bad_status", safeMessage: "Safe msg", status: 500 },
  );

  // AbortError maps cleanly to 499 cancelled.
  assertEquals(
    toSafeTargetError(new DOMException("aborted", "AbortError")),
    {
      code: "cancelled",
      safeMessage: "Target operation cancelled",
      status: 499,
    },
  );
  const abortErr = new Error("cancelled by signal");
  abortErr.name = "AbortError";
  assertEquals(toSafeTargetError(abortErr), {
    code: "cancelled",
    safeMessage: "Target operation cancelled",
    status: 499,
  });

  // Raw host errors (URIs, IPs, host paths, ssh/virsh stderr) are fully redacted.
  const raw = toSafeTargetError(
    new Error(
      "ssh -i /home/user/.ssh/id_ed25519 root@192.168.122.99: Permission denied",
    ),
  );
  assertEquals(raw, {
    code: "internal",
    safeMessage: "Target operation failed",
    status: 500,
  });
  assert(!raw.safeMessage.includes("192.168.122.99"));
  assert(!raw.safeMessage.includes("/home/user"));

  // Non-Error throws are redacted safely as well.
  assertEquals(toSafeTargetError("raw string with 10.0.0.1"), {
    code: "internal",
    safeMessage: "Target operation failed",
    status: 500,
  });
});
