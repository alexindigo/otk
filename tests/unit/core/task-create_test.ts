// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { HarnessError } from "@otk/harness";
import {
  OtkDb,
  Seen,
  seenMigrations,
  SessionOwners,
  sessionOwnersMigrations,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import { OperationFailure, OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import { startApplication } from "../../../application.ts";
import { ProgramContainerRuntime } from "../../../core/features/program-container-runtime.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { selectCreateSlot } from "../../../core/placement.ts";
import {
  parseCreateCorrelationKey,
  taskCreate,
} from "../../../core/features/task-create.ts";
import { cfg, fixture } from "./support.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";

Deno.test("parseCreateCorrelationKey validates UUID markers and normalizes casing", () => {
  const key = "11111111-2222-3333-4444-555555555555";
  assertEquals(parseCreateCorrelationKey(undefined), undefined);
  assertEquals(parseCreateCorrelationKey(key.toUpperCase()), key);
  assertThrows(
    () => parseCreateCorrelationKey("not-a-uuid"),
    HarnessError,
  );
});

test("tasks.createSession waits for the requested container slot even while the primary is disconnected", async () => {
  const config = cfg();
  config.state.path = await fixture();
  config.server.port = 0;
  config.auth.type = "none";
  const secondaryCalls: unknown[] = [];
  const secondary = stub({}, secondaryCalls);
  secondary.core.start = (sink) => {
    sink.connection("connected");
    return Promise.resolve();
  };
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
  const primary = instances.add({ id: "primary", kind: "stub" }, stub());
  const extra = instances.add(
    { id: "extra", kind: "secondary-slot" },
    secondary,
  );
  const primaryWait = Promise.withResolvers<void>();
  const subscribe = primary.onServingChange.bind(primary);
  primary.onServingChange = (listener) => {
    primaryWait.resolve();
    return subscribe(listener);
  };
  const scope = { kind: "other", id: OTHER_CONTAINER_PROGRAM } as const;
  let starts = 0;
  const runtime = new ProgramContainerRuntime(
    "debian",
    [],
    undefined,
    () => Promise.reject(new Error("Profile already exists")),
  );
  runtime.add({
    instance: primary,
    additional: [extra],
    scope,
    template: "debian",
    generation: 1,
    lifecycle: {
      startContainer() {
        starts++;
        runtime.publishStatus("primary", "running");
        return Promise.resolve();
      },
      stopContainer: () => Promise.resolve(),
    },
  });
  const app = await startApplication(config, instances, config.state.path, {
    programContainers: runtime,
  });
  try {
    const rpc = app.connections.rpc;
    await rpc.dispatch("execution.set", {
      scope,
      mode: "container",
      template: "debian",
    });
    const creation = rpc.dispatch("tasks.createSession", {
      directory: "/workspace/project",
      name: "Secondary",
      slot: "secondary-slot",
    });
    const outcome = await Promise.race([
      creation.then(() => "created"),
      primaryWait.promise.then(() => "waiting on primary"),
    ]);
    assertEquals(outcome, "created");
    assertEquals(primary.serving, false);
    assertEquals(starts, 1);
    assertEquals(
      secondaryCalls.filter((call) =>
        Array.isArray(call) && call[0] === "create"
      ).length,
      1,
    );
  } finally {
    await app.stop();
  }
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
    db.close();
  }
});
