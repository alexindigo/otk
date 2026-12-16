// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  computeTargetsMigrations,
  ComputeTargetsStore,
  OtkDb,
} from "@otk/store";
import type { TargetProvider } from "@otk/target-contract";
import { RpcRegistry } from "../../../core/mod.ts";
import {
  TargetsFeature,
  validateTargetCapabilities,
  validateTargetID,
  validateTargetScope,
} from "../../../core/features/targets.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

function fakeProvider(kind = "fake-vm"): TargetProvider {
  return {
    kind,
    validateConfig(config) {
      if (typeof config.workspace !== "string" || !config.workspace) {
        return Promise.reject(new Error("workspace is required"));
      }
      return Promise.resolve({ ...config });
    },
    workspaceOf(config) {
      return String(config.workspace ?? "");
    },
    status(target) {
      return Promise.resolve({
        id: target.id,
        state: "running",
        workspace: String(target.config.workspace),
      });
    },
    async *exec() {
      yield { t: "exit", code: 0 };
    },
    sync() {
      return Promise.reject(new Error("not used"));
    },
    async *pull() {},
  };
}

test("target validation helpers enforce strict IDs, scopes, and capability flags", () => {
  assertEquals(validateTargetID("vm-build.1"), "vm-build.1");
  assertThrows(() => validateTargetID(""));
  assertThrows(() => validateTargetID("../escape"));
  assertThrows(() => validateTargetID("UPPER"));

  assertEquals(validateTargetScope({ kind: "program", id: "p1" }), {
    kind: "program",
    id: "p1",
  });
  assertThrows(() => validateTargetScope({ kind: "host", id: "x" }));
  assertThrows(() => validateTargetScope({ kind: "project", id: "" }));

  assertEquals(
    validateTargetCapabilities({
      lifecycle: { start: true },
      snapshots: { list: true, create: true },
    }),
    {
      lifecycle: { start: true },
      snapshots: { list: true, create: true },
    },
  );
  assertThrows(() =>
    validateTargetCapabilities({ lifecycle: { start: "yes" } })
  );
});

test("TargetsFeature RPCs handle live upsert, grants, revoke/remove hooks, and scope liveness", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const revoked: string[] = [];
  const removed: string[] = [];
  const activePrograms = new Set(["prog-1"]);
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [fakeProvider()], {
    onRevoke(scope, targetID) {
      revoked.push(`${scope.kind}:${scope.id}:${targetID}`);
    },
    onRemove(targetID) {
      removed.push(targetID);
    },
    scopeActive(scope) {
      return scope.kind !== "program" || activePrograms.has(scope.id);
    },
  });
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  try {
    const initial = await rpc.dispatch("targets.list", {}) as {
      revision: number;
      targets: unknown[];
      grants: unknown[];
    };
    assertEquals(initial.targets, []);
    assertEquals(initial.grants, []);

    const upserted = await rpc.dispatch("targets.upsert", {
      id: "vm-1",
      label: "Build VM",
      provider: "fake-vm",
      config: { workspace: "/home/tester/work" },
      capabilities: { lifecycle: { start: true } },
    }) as {
      revision: number;
      target: { revision: number; config: Record<string, unknown> };
    };
    assertEquals(upserted.target.revision, 1);

    const scope = { kind: "program", id: "prog-1" } as const;
    await rpc.dispatch("targets.grant", { scope, targetID: "vm-1" });
    assertEquals(feature.isGrantedLive(scope, "vm-1"), true);
    assertEquals(feature.targetsForScope(scope).map((t) => t.id), ["vm-1"]);

    activePrograms.delete("prog-1");
    assertEquals(feature.isGrantedLive(scope, "vm-1"), false);
    assertEquals(feature.targetsForScope(scope), []);
    activePrograms.add("prog-1");

    await rpc.dispatch("targets.revoke", { scope, targetID: "vm-1" });
    assertEquals(revoked, ["program:prog-1:vm-1"]);
    assertEquals(feature.isGrantedLive(scope, "vm-1"), false);

    await rpc.dispatch("targets.grant", { scope, targetID: "vm-1" });
    await rpc.dispatch("targets.remove", { id: "vm-1" });
    assertEquals(removed, ["vm-1"]);
    assertEquals(feature.targetsForScope(scope), []);

    await assertRejects(() =>
      rpc.dispatch("targets.upsert", {
        id: "vm-2",
        label: "Bad",
        provider: "missing-provider",
        config: {},
      })
    );
  } finally {
    feature.close();
    db.close();
  }
});
