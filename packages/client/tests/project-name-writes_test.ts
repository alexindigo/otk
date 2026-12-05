// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { SidecarConnection } from "../connection.ts";
import { createProjectNameWrites } from "../project-name-writes.ts";

Deno.test("project rename and reset paint before native readback, with exact refusal rollback", async () => {
  const directory = "/projects/checkout";
  const reset = Promise.withResolvers<null>();
  const rename = Promise.withResolvers<null>();
  const choices = [reset, rename];
  let calls = 0;
  const connection = {
    rpc: {
      intent: () => ({ clientID: "browser", key: String(calls) }),
      call: () => choices[calls++].promise,
    },
  } as unknown as SidecarConnection;
  const owner = createProjectNameWrites({ connection: () => connection });
  const input = { directory, projectID: "project", before: "Original" };
  const pending = owner.change({ ...input, name: "" });
  assertEquals(owner.name(directory, "Original"), "checkout");
  assertEquals(owner.unsettled(directory), true);
  assertEquals(calls, 0);
  reset.reject(new Error("Refused reset"));
  await assertRejects(() => pending, Error, "Refused reset");
  assertEquals(owner.name(directory, "Original"), undefined);
  assertEquals(owner.unsettled(directory), false);
  const confirmed = owner.change({ ...input, name: "Preferred" });
  assertEquals(owner.name(directory, "Original"), "Preferred");
  rename.resolve(null);
  await confirmed;
  assertEquals(owner.name(directory, "Original"), "Preferred");
  assertEquals(owner.unsettled(directory), false);
  assertEquals(owner.name(directory, "Newer native name"), undefined);
});
