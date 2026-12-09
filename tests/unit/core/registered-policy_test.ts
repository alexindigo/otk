// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import type { Harness } from "@otk/harness";
import { resolveExecutionPolicy } from "../../../core/requests/registered-policy.ts";
import type { RpcExecutionPolicy } from "../../../core/requests/types.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";

const native: RpcExecutionPolicy<unknown, null> = {
  kind: "native",
  scope: () => ({}),
  receipt: () => undefined,
  recover: () => Promise.resolve({ state: "complete", result: null }),
};

Deno.test("resolveExecutionPolicy validates named completion kind and method", () => {
  assertThrows(
    () =>
      resolveExecutionPolicy("session.create", {
        ...native,
        durable: "session.fork",
      }),
    TypeError,
    "session.fork is not a native completion for session.create",
  );
  assertThrows(
    () =>
      resolveExecutionPolicy("prefs.set", {
        ...native,
        durable: "prefs.completeSet",
      }),
    TypeError,
    "prefs.completeSet is not a native completion for prefs.set",
  );
  assertEquals(
    resolveExecutionPolicy("session.fork", {
      ...native,
      kind: "local",
      durable: "session.fork",
    }).durability,
    { kind: "unsupported" },
  );
  assertEquals(
    resolveExecutionPolicy("prefs.set", {
      ...native,
      kind: "prepared-local",
      durable: "frecency.completeBump",
    }).durability,
    { kind: "unsupported" },
  );
  assertEquals(
    resolveExecutionPolicy("frecency.bump", {
      ...native,
      kind: "prepared-local",
      durable: "frecency.completeBump",
    }).durability,
    { kind: "named-completion", command: "frecency.completeBump" },
  );
});

Deno.test("RpcRegistry shares its resolved policy across prepare, admission and recovery", () => {
  const registry = new RpcRegistry({} as Harness, undefined);
  const execution = { ...native };
  registry.register("question.reject", {
    execution,
    params: () => ({}),
    handler: () => null,
  });
  execution.kind = "local";
  const policy = registry.policy("question.reject");
  assertEquals(policy?.kind, "native");
  assertEquals(policy?.durability, { kind: "receipt-fenced" });
  assertStrictEquals(registry.admissionPolicy("question.reject"), policy);
  assertStrictEquals(registry.prepare("question.reject", {}).execution, policy);
});
