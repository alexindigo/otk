// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  customPermissionOptions,
  standardPermissionOptions,
} from "../../../tests/fixtures/permission-options.ts";
import {
  permissionActivityAction,
  permissionMode,
  permissionPrimaryLabel,
} from "../components/permission-option.ts";

Deno.test("permission review preserves both standard handoffs and adapter-authored confirmation labels", () => {
  const [once, always, reject] = standardPermissionOptions;
  assertEquals(permissionMode(once), "normal");
  assertEquals(permissionMode(always), "always");
  assertEquals(permissionMode(reject), "reject");
  assertEquals(permissionMode({ ...reject, kind: "reject_always" }), "reject");
  assertEquals(permissionPrimaryLabel(once), "Allow once");
  assertEquals(permissionPrimaryLabel(once, always), "Confirm allow always");
  assertEquals(permissionPrimaryLabel(once, reject), "Reject request");
  assertEquals(
    permissionPrimaryLabel(once, customPermissionOptions[2]),
    "Allow for this thread",
  );
  assertEquals(
    permissionPrimaryLabel(once, customPermissionOptions[3]),
    "Deny this action",
  );
});

Deno.test("activity shows an unknown manual option by its exact offered label", function testPermissionActivityAction() {
  const request = {
    options: [
      { id: "first", label: "First choice", kind: "vendor.future" },
      { id: "chosen", label: "Chosen action", kind: "vendor.future" },
    ],
  };
  assertEquals(
    permissionActivityAction({ reply: "option", optionId: "chosen", request }),
    "Chosen action",
  );
  assertEquals(
    permissionActivityAction({ reply: "option", request }),
    "Option selected",
  );
  assertEquals(
    permissionActivityAction({ reply: "once", request }),
    "Allow once",
  );
  assertEquals(
    permissionActivityAction({ reply: "always", request }),
    "Allow always",
  );
  assertEquals(
    permissionActivityAction({ reply: "reject", request }),
    "Reject",
  );
});
