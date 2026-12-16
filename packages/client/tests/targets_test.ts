// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  TargetGrantInput,
  TargetsFrame,
  TargetUpsertInput,
} from "@otk/protocol";
import {
  buildUpsertInput,
  createTargets,
  emptyTargetDraft,
  targetScopeChoices,
} from "../targets.ts";

Deno.test("createTargets tracks live frames, monotonic revisions, edits, grants, and welcome reset", async () => {
  const upserts: TargetUpsertInput[] = [];
  const grants: TargetGrantInput[] = [];
  const revokes: TargetGrantInput[] = [];
  const removed: string[] = [];

  const owner = createTargets({
    connected: () => true,
    scopes: () => targetScopeChoices([{ id: "prog-1", name: "Main" }]),
    upsert(input) {
      upserts.push(input);
      owner.receive({
        t: "targets",
        revision: 2,
        targets: [{
          id: input.id,
          label: input.label,
          provider: input.provider,
          config: input.config,
          capabilities: input.capabilities ?? {},
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        }],
        grants: [],
      });
      return Promise.resolve({ revision: 2 });
    },
    grant(input) {
      grants.push(input);
      owner.receive({
        t: "targets",
        revision: 3,
        targets: owner.settings!.targets.map((t) => ({
          id: t.id,
          label: t.label,
          provider: t.provider,
          config: {
            uri: t.uri,
            domain: t.domain,
            sshUser: t.sshUser,
            workspace: t.workspace,
          },
          capabilities: { lifecycle: { start: true, stop: false } },
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
        })),
        grants: [{ ...input, grantedAt: 2 }],
      });
      return Promise.resolve({ revision: 3 });
    },
    revoke(input) {
      revokes.push(input);
      owner.receive({
        t: "targets",
        revision: 4,
        targets: [],
        grants: [],
      });
      return Promise.resolve({ revision: 4 });
    },
    remove(input) {
      removed.push(input.id);
      owner.receive({
        t: "targets",
        revision: 5,
        targets: [],
        grants: [],
      });
      return Promise.resolve({ revision: 5 });
    },
  });

  const initial: TargetsFrame = {
    t: "targets",
    revision: 1,
    targets: [],
    grants: [],
  };
  owner.receive(initial);
  assertEquals(owner.settings?.targets, []);

  owner.editDraft({
    id: "iput",
    label: "iput VM",
    domain: "iput-vm",
    workspace: "/home/tester/iput",
  });
  assertEquals(await owner.save(), true);
  assertEquals(upserts.length, 1);
  assertEquals(owner.settings?.targets.length, 1);
  assertEquals(owner.settings?.draft, emptyTargetDraft());

  const scope = { kind: "program", id: "prog-1" } as const;
  assertEquals(await owner.setGrant(scope, "iput", true), true);
  assertEquals(grants.length, 1);
  assertEquals(
    owner.settings?.targets[0].grants.find((g) => g.key === "program:prog-1")
      ?.checked,
    true,
  );

  // Older revisions are ignored.
  owner.receive(initial);
  assertEquals(owner.settings?.targets.length, 1);

  assertEquals(await owner.setGrant(scope, "iput", false), true);
  assertEquals(revokes.length, 1);

  assertEquals(await owner.remove("iput"), true);
  assertEquals(removed, ["iput"]);

  // Welcome resets frame cleanly.
  owner.receive({ t: "welcome" } as unknown as TargetsFrame);
  assertEquals(owner.settings, undefined);

  const built = buildUpsertInput({
    ...emptyTargetDraft(),
    id: "vm-2",
    label: "VM 2",
    domain: "vm-2",
    workspace: "/home/tester/work",
    port: "2222",
    allowSnapshots: true,
  });
  assertEquals(built.config.port, 2222);
  assertEquals(built.capabilities?.snapshots?.create, true);

  owner.stop();
});
