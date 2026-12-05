// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { StorageReconcileState } from "@otk/protocol";
import {
  createStorageReconciliation,
  reconcilePersistedRecord,
} from "../storage-reconciliation.ts";

Deno.test("load disposition separates server custody, dirty input, recovery, orphans and an unavailable server", () => {
  const dirty = { forwarded: false, userInput: true };
  const forwarded = { ...dirty, forwarded: true };
  const cache = { ...dirty, userInput: false };
  assertEquals(reconcilePersistedRecord(dirty, "settled"), "drop");
  assertEquals(reconcilePersistedRecord(forwarded, "current"), "server");
  assertEquals(reconcilePersistedRecord(dirty, "absent"), "restore");
  assertEquals(reconcilePersistedRecord(forwarded, "absent"), "recover");
  assertEquals(reconcilePersistedRecord(forwarded, "unknown"), "recover");
  assertEquals(reconcilePersistedRecord(dirty, "orphan"), "recover");
  assertEquals(reconcilePersistedRecord(cache, "orphan"), "drop");
  assertEquals(reconcilePersistedRecord(forwarded, "unavailable"), "park");
  assertEquals(reconcilePersistedRecord(dirty, "unavailable"), "park");
});

Deno.test("one load registry batches exact IDs before restore and ignores stale generations", async () => {
  const writes: string[] = [];
  const completions = [
    Promise.withResolvers<readonly StorageReconcileState[]>(),
    Promise.withResolvers<readonly StorageReconcileState[]>(),
  ];
  let calls = 0;
  const ref = {
    kind: "prompt" as const,
    sessionID: "opcv2-ses_fixture",
    messageID: "msg_exact",
  };
  const registry = createStorageReconciliation((sidecar, probes) => {
    assertEquals(sidecar, "local");
    assertEquals(probes, [ref]);
    return completions[calls++].promise;
  });
  function register(name: string) {
    return registry.register(name, {
      records: () => [{ sidecar: "local", probe: ref }],
      reconcile(state) {
        writes.push(`${name}:${state(ref).state}`);
      },
    });
  }
  register("draft-captures");
  register("legacy-send-lifecycle");
  const old = registry.reconcile("local");
  const current = registry.reconcile("local");
  assertEquals(writes, []);
  completions[1].resolve([{ state: "settled" }]);
  await current;
  completions[0].resolve([{ state: "absent" }]);
  await old;
  assertEquals(writes, [
    "draft-captures:settled",
    "legacy-send-lifecycle:settled",
  ]);
});

Deno.test("unreachable reconciliation retains owners for another connection", async () => {
  const seen: string[] = [];
  const probe = { kind: "session" as const, sessionID: "opcv1-ses_fixture" };
  let connected = false;
  const registry = createStorageReconciliation(() =>
    connected
      ? Promise.resolve([{ state: "orphan" }])
      : Promise.reject(new Error("offline"))
  );
  registry.register("drafts", {
    records: () => [{ sidecar: "local", probe }],
    reconcile(state) {
      seen.push(state(probe).state);
    },
  });
  await registry.reconcile("local");
  connected = true;
  await registry.reconcile("local");
  assertEquals(seen, ["unavailable", "orphan"]);
});
