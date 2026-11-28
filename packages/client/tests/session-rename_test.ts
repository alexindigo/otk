// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import * as client from "../mod.ts";

Deno.test("rename owns cancellation, unchanged titles, retry and stale completion", async () => {
  assert("createSessionRename" in client, "Missing rename state owner");
  const { createSessionRename } = client;
  const calls: unknown[] = [];
  let fail = false;
  let release: (() => void) | undefined;
  const owner = createSessionRename({
    rename: async (target, title) => {
      calls.push([target, title]);
      if (fail) throw new Error("Rename unavailable");
      await new Promise<void>((resolve) => release = resolve);
    },
  });
  const target = { sidecarId: "a", sessionID: "s", title: "Original" };
  owner.start(target, "row");
  await owner.commit("   ");
  assertEquals(owner.state.editing, undefined);
  owner.start(target, "tab");
  await owner.commit(" Original ");
  assertEquals(calls, []);
  owner.start(target, "chip");
  fail = true;
  await owner.commit(" New ");
  assertEquals(
    owner.state.error && owner.state.error.failure?.reason,
    "OTK has no further details",
  );
  assertEquals(
    owner.state.error && owner.state.error.failure?.value.facts?.target?.label,
    "Original",
  );
  assertEquals(owner.state.error && owner.state.error.failure?.target, {
    label: "",
  });
  assertEquals(owner.state.editing?.origin, "chip");
  fail = false;
  const commit = owner.commit(" New ");
  await Promise.resolve();
  owner.start({ ...target, sessionID: "other" }, "row");
  release!();
  await commit;
  assertEquals(owner.state.editing?.sessionID, "other");
  owner.cancel();
  assertEquals(owner.state.editing, undefined);
  assertEquals(calls.map((call) => (call as unknown[])[1]), ["New", "New"]);
});

Deno.test("rename keeps editing until the authoritative index title arrives", async () => {
  assert("createSessionRename" in client);
  let title = "Old";
  const owner = client.createSessionRename({
    rename: () => Promise.resolve(),
    title: () => title,
  });
  owner.start({ sidecarId: "a", sessionID: "s", title }, "row");
  await owner.commit("New");
  assertEquals(owner.state.pendingTitle, "New");
  assertEquals(owner.state.editing?.title, "Old");
  owner.observe();
  assert(owner.state.editing);
  title = "New";
  owner.observe();
  assertEquals(owner.state.editing, undefined);
});

Deno.test("row rename matches its captured project, not the session's native directory", async () => {
  let deleted = false;
  const owner = client.createSessionRename({
    rename: () => Promise.reject(new Error("Rejected")),
    deleted: () => deleted,
  });
  const row = { sidecarId: "a", sessionID: "s", projectDirectory: "/root" };
  owner.start({ ...row, directory: "/root/nested", title: "Old" }, "row");
  const commit = owner.commit("New");
  assertEquals(owner.state.pendingTitle, "New");
  assert(owner.matches(row, "row"));
  assert(!owner.matches({ ...row, projectDirectory: "/root/nested" }, "row"));
  assert(!owner.matches({ ...row, sidecarId: "b" }, "row"));
  assert(!owner.matches({ ...row, sessionID: "other" }, "row"));
  await commit;
  assert(owner.matches(row, "row"));
  deleted = true;
  owner.observe();
  assertEquals(owner.state.editing, undefined);
});
