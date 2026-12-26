// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { HarnessError } from "@otk/harness";
import {
  OtkDb,
  permissionMigrations,
  PermissionStore,
  Seen,
  seenMigrations,
  SessionOwners,
  sessionOwnersMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { OperationFailure, type ReceiptData } from "@otk/protocol";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { selectCreateSlot } from "../../../core/placement.ts";
import {
  parseCreateCorrelationKey,
  taskCreate,
} from "../../../core/features/task-create.ts";
import { fixture } from "./support.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";
import type { RequestExecution } from "../../../core/requests/types.ts";

Deno.test("parseCreateCorrelationKey validates UUID markers and normalizes casing", () => {
  const key = "11111111-2222-3333-4444-555555555555";
  assertEquals(parseCreateCorrelationKey(undefined), undefined);
  assertEquals(parseCreateCorrelationKey(key.toUpperCase()), key);
  assertThrows(
    () => parseCreateCorrelationKey("not-a-uuid"),
    HarnessError,
  );
});

test("tasks.createSession reuses marker-correlated sessions idempotently and forwards slot without host fallback", async () => {
  const db = new OtkDb(await fixture(), [
    tasksMigrations,
    seenMigrations,
    sessionOwnersMigrations,
  ], { busyms: 5000 });
  const directory = "/workspace/project";
  const correlationKey = "11111111-2222-3333-4444-555555555555";
  const createdSessions: {
    id: string;
    directory: string;
    marker?: string;
    owner: string;
  }[] = [];
  let createCalls = 0;

  function makeHarness(owner: string) {
    const h = stub();
    h.core.createSession = (input) => {
      createCalls++;
      const id = `tstv1-${owner}-${createCalls}`;
      const marker = input.correlation?.kind === "marker"
        ? input.correlation.key
        : undefined;
      createdSessions.push({ id, directory: input.directory, marker, owner });
      return Promise.resolve({
        id,
        directory: input.directory,
        title: "Created",
        projectID: "proj-1",
        archived: false,
        time: { created: 100, updated: 100 },
      });
    };
    h.core.findTaskCreateMarker = (dir, key) => {
      return Promise.resolve(
        createdSessions.find((s) =>
          s.owner === owner && s.directory === dir && s.marker === key
        )?.id,
      );
    };
    h.core.getSession = (id) => {
      const found = createdSessions.find((s) =>
        s.id === id && s.owner === owner
      );
      if (!found) {
        return Promise.reject(new HarnessError("session", "Missing"));
      }
      return Promise.resolve({
        id: found.id,
        directory: found.directory,
        title: "Created",
        projectID: "proj-1",
        archived: false,
        time: { created: 100, updated: 100 },
      });
    };
    return h;
  }

  const hostHarness = makeHarness("host");
  const containerPrimary = makeHarness("ctr-primary");
  const containerSecondary = makeHarness("ctr-secondary");

  const instances = new InstanceRegistry(
    { id: "host", kind: "primary-kind", adapterKind: "primary-slot" },
    hostHarness,
  );
  const ctrPrimaryRuntime = instances.add(
    { id: "ctr-primary", kind: "primary-kind", adapterKind: "primary-slot" },
    containerPrimary,
  );
  const ctrSecondaryRuntime = instances.add(
    {
      id: "ctr-secondary",
      kind: "secondary-kind",
      adapterKind: "secondary-slot",
    },
    containerSecondary,
  );
  const ready = new Set<string>(["host"]);

  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  const tasks = new Tasks(db);
  const seen = new Seen(db);
  const index = new IndexStore();
  const rpc = new RpcRegistry(hostHarness, db);
  const startedContainers: string[] = [];

  rpc.bindSessions(
    instances,
    ownership,
    { resolve: () => "ctr-primary" },
    {
      place: (scope) => {
        startedContainers.push(scope.slot ?? "default");
        ready.add("ctr-primary");
        ready.add("ctr-secondary");
        const candidates = [ctrPrimaryRuntime, ctrSecondaryRuntime].map(
          (runtime) => ({
            id: runtime.descriptor.id,
            kind: runtime.descriptor.kind,
            adapterKind: runtime.descriptor.adapterKind,
          }),
        );
        return Promise.resolve(
          selectCreateSlot(
            scope.slot,
            "ctr-primary",
            candidates,
            (id) => ready.has(id),
          ),
        );
      },
      resume: () => Promise.resolve(),
    },
  );

  const feature = taskCreate(
    tasks,
    seen,
    index,
    () => "local",
    () => {},
  );
  feature.register(rpc);

  try {
    // Reject both instance and slot together.
    await assertRejects(
      () =>
        rpc.dispatch("tasks.createSession", {
          directory,
          instance: "ctr-secondary",
          slot: "secondary-slot",
        }),
      HarnessError,
    );

    // Stopped container + secondary slot starts container and selects matching secondary slot.
    const first = await rpc.dispatch("tasks.createSession", {
      directory,
      name: "Draft task",
      slot: "secondary-slot",
      correlationKey,
      waitFor: {
        mode: "container",
        scope: { kind: "project", id: directory },
        template: "default",
      },
    }) as { task: { id: string; name: string }; session: { id: string } };
    assertEquals(startedContainers, ["secondary-slot"]);
    assertEquals(first.session.id, "tstv1-ctr-secondary-1");
    assertEquals(first.task.name, "Draft task");
    assertEquals(createCalls, 1);

    // Replaying with the same correlationKey returns the existing task/session without creating a duplicate.
    const replay = await rpc.dispatch("tasks.createSession", {
      directory,
      name: "Draft task",
      slot: "secondary-slot",
      correlationKey,
    }) as { task: { id: string }; session: { id: string } };
    assertEquals(replay.session.id, first.session.id);
    assertEquals(replay.task.id, first.task.id);
    assertEquals(createCalls, 1);

    // Unavailable slot rejects cleanly and never falls back to host.
    await assertRejects(
      () =>
        rpc.dispatch("tasks.createSession", {
          directory,
          slot: "missing-slot",
        }),
      OperationFailure,
    );
    assertEquals(createCalls, 1);
  } finally {
    await db.close();
  }
});

test("tasks.createSession commits each permission choice and recovers without resetting a live edit", async () => {
  const db = new OtkDb(await fixture(), [
    tasksMigrations,
    seenMigrations,
    permissionMigrations,
  ], { busyms: 5000 });
  const directory = "/workspace/project";
  const tasks = new Tasks(db);
  const permissions = new PermissionStore(db);
  permissions.setProject("host", "p", true);
  const published: { id: string; placed: boolean }[] = [];
  const stop = permissions.listen((change) => {
    if (change.kind === "policy" && change.scope === "session") {
      published.push({
        id: change.id,
        placed: tasks.list().some((task) => task.sessions.includes(change.id)),
      });
    }
  });
  const harness = stub();
  let creates = 0;
  harness.core.createSession = (input) =>
    Promise.resolve({
      id: `tstv1-created-${++creates}`,
      directory: input.directory,
      title: "Created",
      projectID: "p",
      archived: false,
      time: { created: 1, updated: 1 },
    });
  const rpc = new RpcRegistry(harness, db);
  taskCreate(
    tasks,
    new Seen(db),
    new IndexStore(),
    () => "local",
    () => {},
    undefined,
    undefined,
    permissions,
  ).register(rpc);
  const policy = rpc.policy("tasks.createSession")!;
  let checkpoint: ReceiptData | undefined;
  let completion: ReceiptData | undefined;
  let interrupted = false;
  const execution: RequestExecution = {
    key: { clientID: "test", key: "test", window: "test" },
    signal: new AbortController().signal,
    progress() {},
    beforeEffect: () => Promise.resolve(),
    checkpoint(_kind, receipt) {
      checkpoint = receipt;
      return Promise.resolve();
    },
    local(run, encode) {
      return db.write((tx) => {
        const result = run(tx), receipt = encode(result);
        if (interrupted) throw new Error("Interrupted local transaction");
        completion = receipt;
        return result;
      });
    },
  };
  function recover(receipt: ReceiptData) {
    return policy.recover(
      rpc.context,
      {
        receipt_kind: receipt.kind,
        receipt_json: JSON.stringify(receipt.value),
      } as Parameters<typeof policy.recover>[1],
      execution,
    );
  }
  try {
    for (const choice of [true, false, undefined]) {
      const result = await rpc.prepare("tasks.createSession", {
        directory,
        permissionAuto: choice,
      }).run(execution) as import("@otk/protocol").RpcResult<
        "tasks.createSession"
      >;
      assertEquals(permissions.sessionPolicy(result.session.id), choice);
      assertEquals(result.approval, {
        selected: choice ?? null,
        effective: choice ?? true,
        projectEnabled: true,
      });
    }
    interrupted = true;
    await assertRejects(
      () =>
        rpc.prepare("tasks.createSession", {
          directory,
          permissionAuto: true,
        }).run(execution),
      Error,
      "Interrupted local transaction",
    );
    const recoveredID = "tstv1-created-4";
    assertEquals(permissions.sessionPolicy(recoveredID), undefined);
    assert(!tasks.list().some((task) => task.sessions.includes(recoveredID)));
    assertEquals(published, [
      { id: "tstv1-created-1", placed: true },
      { id: "tstv1-created-2", placed: true },
    ]);
    assert(checkpoint);
    interrupted = false;
    assertEquals((await recover(checkpoint)).state, "complete");
    assertEquals(permissions.sessionPolicy(recoveredID), true);
    assert(tasks.list().some((task) => task.sessions.includes(recoveredID)));
    assertEquals(published.at(-1), { id: recoveredID, placed: true });
    assert(completion);
    permissions.setAuto(recoveredID, false);
    assertEquals((await recover(completion)).state, "complete");
    assertEquals(permissions.sessionPolicy(recoveredID), false);
    assertEquals(creates, 4);
  } finally {
    stop();
    await db.close();
  }
});
