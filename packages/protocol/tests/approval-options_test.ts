// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { allowOnceOption, permissionActivityReply } from "../approvals.ts";

Deno.test("automatic approval uses one-time allow kind, never a label or permanent choice", () => {
  const choices = [
    { id: "deny", label: "Allow once", kind: "reject_once" },
    { id: "save", label: "Once", kind: "allow_always" },
    { id: "grant", label: "Try it", kind: "allow_once" },
  ] as const;
  assertEquals(allowOnceOption(choices)?.id, "grant");
  assertEquals(allowOnceOption(choices.slice(0, 2)), undefined);
  assertEquals(
    allowOnceOption([...choices, { ...choices[2], id: "another" }]),
    undefined,
  );
});

Deno.test("the journal groups adapter options by semantic kind", () => {
  assertEquals(permissionActivityReply("allow_once"), "once");
  assertEquals(permissionActivityReply("allow_always"), "always");
  assertEquals(permissionActivityReply("reject_once"), "reject");
  assertEquals(permissionActivityReply("reject_always"), "reject");
});

Deno.test("an unknown approval kind can be journaled but never automatically chosen", function testUnknownApprovalKind() {
  const option = { id: "exact", label: "Allow once", kind: "vendor.future" };
  assertEquals(permissionActivityReply(option.kind), "option");
  assertEquals(allowOnceOption([option]), undefined);
});
