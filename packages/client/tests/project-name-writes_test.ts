// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { SidecarConnection } from "../connection.ts";
import { createProjectNameWrites } from "../project-name-writes.ts";
import { projectHierarchy } from "../inbox.ts";
import { createProjectProjection } from "../project-projection.ts";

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

Deno.test("the sidebar hierarchy displays the owner's rename through acknowledgement and summary", async () => {
  const directory = "/projects/checkout";
  const receipt = Promise.withResolvers<null>();
  const connection = {
    rpc: { intent: () => ({ key: "rename" }), call: () => receipt.promise },
  } as unknown as SidecarConnection;
  const writes = createProjectNameWrites({ connection: () => connection });
  const project = createProjectProjection({
    entry: () => undefined,
    requestedName: (directory, published) => writes.name(directory, published),
  });
  const publish = (name?: string) =>
    project.inbox({
      projects: [],
      tasks: [],
      seen: {},
      finishes: {},
      pathTemplates: [],
      summaries: {
        [directory]: {
          directory,
          presentation: { id: "repo", name },
          status: "none",
          sessionCount: 1,
          unseenCount: 0,
          lastActivity: 0,
          authority: "current",
        },
      },
    });
  const shown = () =>
    projectHierarchy([project.row(directory, 0)!])[0]
      .displayName;
  publish();
  assertEquals(shown(), "checkout");
  const rename = writes.change({ directory, projectID: "repo", name: "New" });
  assertEquals(shown(), "New");
  receipt.resolve(null);
  await rename;
  assertEquals(writes.unsettled(directory), false);
  assertEquals(shown(), "New");
  publish("New");
  assertEquals(shown(), "New");
  publish("Another native name");
  assertEquals(shown(), "Another native name");
});
