// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import type { HarnessToolHost } from "@otk/harness";
import { IndexStore } from "../../../core/index/store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { stub } from "./rpc_test.ts";
import {
  assertToolSessionInScope,
  HarnessToolDemand,
  resolveSessionToolLocation,
  type ToolHostLocation,
  toolScopeKey,
} from "../../../core/tools/demand.ts";

const host: HarnessToolHost = {
  attach() {
    return { update() {}, close() {} };
  },
};
const location = { instanceID: "owner", directory: "/repo", toolHost: host };

Deno.test("tool scopes are tuple keys and validate directory and owner", () => {
  assertEquals(toolScopeKey(location), '["owner","/repo"]');
  assert(
    toolScopeKey(location) !==
      toolScopeKey({ ...location, instanceID: "other" }),
  );
  assertToolSessionInScope(() => location, location, "s");
  for (
    const other of [undefined, { ...location, directory: "/other" }, {
      ...location,
      instanceID: "other",
    }]
  ) {
    assertThrows(() => assertToolSessionInScope(() => other, location, "s"));
  }
});

Deno.test("tool location resolves only active indexed sessions with available targets", () => {
  const index = new IndexStore(), native = stub();
  const rpc = new RpcRegistry({
    ...native,
    core: { ...native.core, toolHost: host },
  }, undefined);
  assertEquals(resolveSessionToolLocation(index, rpc, "test-s"), undefined);
  const entry = {
    id: "test-s",
    directory: "/repo",
    projectID: "p",
    title: "S",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle" as const,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
  };
  index.upsertMetadata(entry);
  assertEquals(
    resolveSessionToolLocation(index, rpc, entry.id)?.toolHost,
    host,
  );
  index.upsertMetadata({ ...entry, archived: true });
  assertEquals(resolveSessionToolLocation(index, rpc, entry.id), undefined);
  index.remove(entry.id);
  assertEquals(resolveSessionToolLocation(index, rpc, entry.id), undefined);
});

for (const trigger of ["activity", "refresh"] as const) {
  Deno.test(`tool demand replaces scope identity on host swap through ${trigger}`, async () => {
    let current = location, sequence = 0;
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const seen: { id: number; current: boolean }[] = [], retired: number[] = [];
    const demand = new HarnessToolDemand({
      location: () => current,
      create: () => ({ id: ++sequence }),
      retire: (scope) => retired.push(scope.state.id),
      async reconcile(scope, isCurrent) {
        if (scope.state.id === 1) {
          entered.resolve();
          await release.promise;
        }
        seen.push({ id: scope.state.id, current: isCurrent() });
      },
    });
    demand.subscriptions("s", 1);
    await entered.promise;
    current = { ...location, toolHost: { ...host } };
    if (trigger === "activity") demand.activity("s");
    release.resolve();
    await demand.refresh();
    assertEquals(retired, [1]);
    assert(seen.some((item) => item.id === 2 && item.current));
    if (trigger === "activity") {
      assert(seen.some((item) => item.id === 1 && !item.current));
    }
    await demand.close();
    assertEquals(retired, [1, 2]);
  });
}

Deno.test("tool demand snapshots skip a scope retired while an earlier reconciliation yields", async () => {
  const locations = new Map<string, ToolHostLocation>([
    ["a", location],
    ["b", { ...location, instanceID: "other" }],
  ]);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const reconciled: string[] = [];
  const demand = new HarnessToolDemand({
    location: (id) => locations.get(id),
    create: () => ({}),
    retire() {},
    async reconcile(scope) {
      reconciled.push(scope.location.instanceID);
      if (scope.location.instanceID === "owner") {
        entered.resolve();
        await release.promise;
      }
    },
  });
  demand.subscriptions("a", 1);
  demand.subscriptions("b", 1);
  await entered.promise;
  locations.delete("b");
  demand.connection("other", "unavailable");
  release.resolve();
  await demand.refresh();
  assertEquals(reconciled.includes("other"), false);
  await demand.close();
});

Deno.test("tool demand aggregates subscriptions and work, keeps same hosts, and expires idle scopes", async () => {
  const timers = new Map<number, () => void>();
  let next = 0, created = 0, retired = 0;
  const demand = new HarnessToolDemand({
    location: () => location,
    create: () => {
      created++;
      return {};
    },
    reconcile: () => Promise.resolve(),
    retire() {
      retired++;
    },
    clock: {
      now: () => 0,
      setTimeout(fn) {
        timers.set(++next, fn);
        return next;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
  });
  demand.subscriptions("a", 1);
  demand.observe("b", true);
  await demand.refresh();
  demand.connection("owner", "connected");
  await demand.refresh();
  assertEquals(created, 1);
  demand.subscriptions("a", 0);
  await demand.refresh();
  assertEquals(timers.size, 0);
  demand.observe("b", false);
  await demand.refresh();
  for (const callback of timers.values()) callback();
  assertEquals(retired, 1);
  await demand.close();
  demand.activity("a");
  await demand.refresh();
  assertEquals(created, 1);
});
