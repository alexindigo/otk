// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { isInventoryInvalidationEvent } from "../adapter.ts";
import {
  packProjectSeedsPayload,
  projectPresentation,
  readProject,
  readRepository,
  unpackProjectSeedsPayload,
} from "../project-presentation.ts";
import type { V2Client } from "../client.ts";

Deno.test("V2 project presentation preserves native identity and avatar precedence", () => {
  const base = {
    id: "repo",
    canonical: "/repo",
    name: "Native name",
    vcs: "git",
  };
  assertEquals(projectPresentation(base), {
    id: "repo",
    root: "/repo",
    name: "Native name",
    icon: undefined,
    color: undefined,
    repository: "Local repository",
  });
  assertEquals(
    projectPresentation({
      ...base,
      icon: { color: "blue", url: "https://example.com/icon.png" },
    }).icon,
    undefined,
  );
  assertEquals(
    projectPresentation({ ...base, icon: { color: "blue" } }).color,
    "#3250df",
  );
  assertEquals(
    projectPresentation({ ...base, icon: { color: "unreported-color" } }).color,
    undefined,
  );
  assertEquals(
    projectPresentation({
      ...base,
      icon: { color: "blue", override: "data:image/png;base64,AA==" },
    }).icon,
    "data:image/png;base64,AA==",
  );
  assertEquals(
    projectPresentation({ id: "global", canonical: "/" }).root,
    undefined,
  );
  assertEquals(
    projectPresentation({ id: "global", canonical: "/" }).repository,
    undefined,
  );
});

Deno.test("V2 project and repository reads use native location ownership and current facts", async () => {
  const project = {
    id: "repo",
    canonical: "/repo",
    name: "Native",
    vcs: "git",
  };
  const api = {
    server: { info: () => Promise.resolve({ hostname: "native-host" }) },
    location: { get: () => Promise.resolve({ project: { id: "repo" } }) },
    project: {
      list: () => Promise.resolve([{ ...project, id: "foreign" }, project]),
    },
    vcs: {
      get: () =>
        Promise.resolve({
          data: { provider: "git", branch: { current: "topic" } },
        }),
      status: () => Promise.resolve({ data: [{ file: "file.txt" }] }),
    },
  };
  const client = {
    read: (read: (api: unknown) => Promise<unknown>) => read(api),
  } as unknown as V2Client;
  const signal = new AbortController().signal;
  assertEquals(await readProject(client, "/repo/subdirectory", signal), [
    { ...projectPresentation(project), machine: "native-host" },
  ]);
  assertEquals(await readRepository(client, "/repo/subdirectory", signal), [{
    branch: "topic",
    changes: "1 changed file",
  }]);
  api.vcs.status = () => Promise.resolve({ data: [] });
  assertEquals(await readRepository(client, "/repo", signal), [{
    branch: "topic",
    changes: "No changes",
  }]);
  api.vcs.status = () => Promise.reject(new Error("Unavailable status"));
  await assertRejects(
    () => readRepository(client, "/repo", signal),
    Error,
    "Unavailable status",
  );
});

Deno.test("isInventoryInvalidationEvent matches only structural topology events", () => {
  assertEquals(isInventoryInvalidationEvent("worktree.updated"), true);
  assertEquals(isInventoryInvalidationEvent("worktree.resolved"), true);
  assertEquals(isInventoryInvalidationEvent("location.shutdown"), true);
  assertEquals(
    isInventoryInvalidationEvent("session.execution.started"),
    false,
  );
  assertEquals(isInventoryInvalidationEvent("session.metadata.updated"), false);
  assertEquals(isInventoryInvalidationEvent("session.created"), false);
  assertEquals(isInventoryInvalidationEvent("shell.updated"), false);
});

Deno.test("packProjectSeedsPayload and unpackProjectSeedsPayload deduplicate and share frozen inventories", () => {
  const shared = [
    { directory: "/repo/wt-1", kind: "worktree" as const },
    { directory: "/repo/wt-2", kind: "worktree" as const },
  ];
  const packed = packProjectSeedsPayload({
    projects: [],
    observed: [],
    directories: [
      {
        directory: "/repo",
        sessions: 2,
        owners: ["r1"],
        identity: [{
          source: "opencode-v2",
          repoID: "r1",
          canonicalRoot: "/repo",
          recordedRoot: "/repo",
          inventory: shared,
        }],
      },
      {
        directory: "/repo/wt-1",
        sessions: 1,
        owners: ["r1"],
        identity: [{
          source: "opencode-v2",
          repoID: "r1",
          canonicalRoot: "/repo",
          recordedRoot: "/repo/wt-1",
          inventory: [...shared],
        }],
      },
      {
        directory: "/other",
        sessions: 0,
        owners: ["global"],
        identity: [{
          source: "opencode-v2",
          repoID: "global",
          recordedRoot: null,
        }],
      },
    ],
  });
  assertEquals(Object.keys(packed.inventories), ["r1"]);
  assertEquals(packed.directories[0].identity?.[0].inventoryRef, "r1");
  assertEquals(packed.directories[1].identity?.[0].inventoryRef, "r1");
  assertEquals(packed.directories[2].identity?.[0].inventoryRef, undefined);
  assertEquals("inventory" in packed.directories[0].identity![0], false);

  // Round-trip through JSON to simulate worker transport.
  const unpacked = unpackProjectSeedsPayload(
    JSON.parse(JSON.stringify(packed)),
  );
  const inv0 = unpacked.directories[0].identity?.[0].inventory;
  const inv1 = unpacked.directories[1].identity?.[0].inventory;
  assert(inv0 !== undefined);
  assert(inv0 === inv1, "unpacked directories must share one array reference");
  assertEquals(Object.isFrozen(inv0), true);
  assertEquals(inv0, shared);
  assertEquals(unpacked.directories[2].identity?.[0].inventory, undefined);
});
