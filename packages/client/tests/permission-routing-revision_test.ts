// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { assertEquals } from "@std/assert";
import { RequestLifetimes } from "../request-lifetime.ts";
import type { IndexEntry, PermissionRequest } from "@otk/protocol";

Deno.test("a permission read replays an event admitted by routing that arrived while it was held", async () => {
  const owner = new RequestLifetimes();
  const pending: PermissionRequest = {
    id: "p",
    sessionID: "child",
    kind: "read",
    title: "Read",
    patterns: [],
    alwaysPatterns: [],
    options: standardPermissionOptions,
    detail: { kind: "generic", summary: "Read" },
    time: 1,
  };
  const old = { ...pending, id: "existing", sessionID: "root" };
  const entries = new Map<string, IndexEntry>();
  const lookup = (id: string) => entries.get(id);
  const held = Promise.withResolvers<PermissionRequest[]>();
  const read = owner.readPermissions("root", lookup, () => held.promise, {
    replayops: 8,
    replaybytes: 8192,
  });
  owner.receive({ op: "permission.upsert", request: pending });
  const child = {
    id: "child",
    parentID: "root",
    directory: "/p",
    projectID: "p",
    title: "Child",
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 1,
    attention: {
      permissions: 1,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    activity: { permissions: { fresh: true, keys: [pending.id] } },
    digest: { state: "digesting", revision: 0, turns: {} },
  } satisfies IndexEntry;
  entries.set(child.id, child);
  owner.observePermissionScopes({
    generation: "index",
    revision: 2,
    baseline: false,
    changes: [{ id: child.id, after: child }],
  }, lookup);
  held.resolve([old]);
  assertEquals((await read).map(({ id }) => id).sort(), ["existing", "p"]);
  assertEquals(owner.permissions("root", lookup).map(({ id }) => id).sort(), [
    "existing",
    "p",
  ]);
});
