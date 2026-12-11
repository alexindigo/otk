// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { assertEquals } from "@std/assert";
import { RequestLifetimes } from "../request-lifetime.ts";
import type { PermissionRequest } from "@otk/protocol";

Deno.test("inventory-proven children keep the newer live body across a stale scoped read", async () => {
  const owner = new RequestLifetimes();
  const old: PermissionRequest = {
    id: "p",
    sessionID: "child",
    kind: "read",
    title: "Old body",
    patterns: [],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "generic", summary: "Read" },
    time: 1,
  };
  const live = { ...old, title: "Live body" };
  const rows = new Map<string, { parentID?: string }>();
  const lookup = (id: string) => rows.get(id);
  owner.replace("permission", [old], "root", lookup);
  const held = Promise.withResolvers<PermissionRequest[]>();
  const read = owner.readPermissions("root", lookup, () => held.promise, {
    replayops: 8,
    replaybytes: 8192,
  });
  owner.receive({ op: "permission.upsert", request: live });
  held.resolve([old]);
  assertEquals(await read, [live]);

  rows.set("child", { parentID: "elsewhere" });
  rows.set("elsewhere", {});
  owner.resetPermissionScopes();
  const next = owner.readPermissions(
    "root",
    lookup,
    () => Promise.resolve([old]),
    {
      replayops: 8,
      replaybytes: 8192,
    },
  );
  assertEquals(await next, []);
  assertEquals(owner.permissions("elsewhere", lookup), [live]);
});
