// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertObjectMatch,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import {
  createDockerProfile,
  createMaterializedDockerProfile,
  recordedDockerProfiles,
  SHIPPED_TEMPLATE,
} from "@otk/containers";
import {
  entityKey,
  type ExecutionState,
  type ProgramsFrame,
} from "@otk/protocol";
import {
  type ContainerPathOverride,
  OtkDb,
  programsMigrations,
  ProgramStore,
  ProjectOrderStore,
  projectsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { readStartupPathMaterializations } from "../../../application.ts";
import { applicationMigrations } from "../../../core/storage/migrations.ts";
import {
  deriveProgram,
  effectiveProgram,
  ProjectPrograms,
} from "../../../core/features/programs.ts";
import {
  inAdapterOrder,
  ProgramContainerRuntime,
} from "../../../core/features/program-container-runtime.ts";
import { PlacementResolver } from "../../../core/placement.ts";
import { InstanceRegistry, InstanceRuntime } from "../../../core/instances.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { stub } from "./rpc_test.ts";
import { EntityStates } from "../../../core/index/entity-states.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";
import { cfg, fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";

async function setup(runtime?: ProgramContainerRuntime) {
  const path = await fixture();
  const db = new OtkDb(path, [
    projectsMigrations,
    programsMigrations,
    sessionOwnersMigrations,
  ], {
    busyms: 5000,
  });
  const order = new ProjectOrderStore(db, (user, retired, survivor, tx) => {
    programs.mergeExecution(user, retired, survivor, tx);
  });
  const store = new ProgramStore(db);
  const owners = new Map([["/a", "zeta"], ["/b", "alpha"], ["/c", "zeta"]]);
  const programs = new ProjectPrograms(store, order, {
    owner: (dir) => owners.get(dir),
  }, runtime);
  const a = order.create("u", "/a");
  const b = order.create("u", "/b");
  const c = order.create("u", "/c");
  return {
    db,
    path,
    order,
    store,
    programs,
    owners,
    a,
    b,
    c,
    async close() {
      programs.close();
      await db.close();
    },
  };
}

const other = { kind: "other", id: "other" } as const;
const mode = ["inherit", "host", "container"] as const;

Deno.test("the place projection has one recorded identity per materialized container", function placeProjection() {
  const runtime = new ProgramContainerRuntime(
    "fixture",
    [],
    undefined,
    undefined,
    undefined,
    undefined,
    function epoch(place) {
      assertEquals(place, "work");
      return 4;
    },
  );
  const profile = {
    key: "work",
    instance: "work",
    label: "Workspace",
    template: "fixture",
    templateLabel: "Fixture",
    scope: other,
    scopes: [other],
    status: "stopped" as const,
    sessions: 0,
    controls: true,
  };
  assertEquals(
    runtime.places([profile, {
      ...profile,
      key: "pending",
      instance: undefined,
    }]),
    [{
      id: "work",
      label: "Workspace",
      kind: "container",
      status: "stopped",
      epoch: 4,
    }],
  );
});

test("effectiveProgram derives only when the choice is empty and auto is on", () => {
  const unexpectedOwnerLookup = () => {
    throw new Error("Unexpected owner lookup");
  };
  assertEquals(effectiveProgram("manual", true, unexpectedOwnerLookup), {
    program: "manual",
    by: "user",
  });
  assertEquals(
    effectiveProgram(undefined, false, unexpectedOwnerLookup),
    undefined,
  );
  assertEquals(effectiveProgram(undefined, true, () => "owner"), {
    program: "owner",
    by: "auto",
  });
  assertEquals(effectiveProgram(undefined, true, () => undefined), undefined);
});

test("D129: a program choice survives regrouping until cleared", async () => {
  const { programs, order, a, b, close } = await setup();
  try {
    const noRemote = order.create("u", "/local");
    const frame = () => programs.frame("u");
    programs.setAuto("u", true);
    const zeta = frame().members[a].program!;
    const alpha = frame().members[b].program!;
    assertEquals(frame().members[noRemote], undefined);
    programs.assign("u", { project: a, program: alpha });
    for (const auto of [false, true]) {
      programs.setAuto("u", auto);
      assertEquals(frame().members[a], { program: alpha, by: "user" });
      assertEquals(
        frame().members[b],
        auto ? { program: alpha, by: "auto" } : undefined,
      );
    }
    programs.assign("u", { project: a, program: null });
    assertEquals(frame().members[a], { program: zeta, by: "auto" });
    programs.delete("u", zeta);
    assertEquals(frame().members[a], undefined);
  } finally {
    await close();
  }
});

test("program delete receipts apply D129 fallback and D84 owner dismissal", async () => {
  const { programs, db, a, b, close } = await setup();
  try {
    const rpc = new RpcRegistry(stub(), db);
    programs.register(rpc, () => "u", () => 0);
    const manual = programs.create("u", { name: "Manual", projects: [a] });
    programs.setAuto("u", true);
    const remove = (id: string) =>
      rpc.dispatch("programs.delete", { id }) as Promise<
        { projection?: { programs: ProgramsFrame } }
      >;
    const ordinary = (await remove(manual)).projection?.programs;
    assertEquals(ordinary, programs.frame("u"));
    const zeta = ordinary!.programs.find((row) => row.owner === "zeta")!;
    assertEquals(ordinary!.members[a], { program: zeta.id, by: "auto" });
    programs.assign("u", { project: b, program: zeta.id });
    const automatic = (await remove(zeta.id)).projection?.programs;
    assertEquals(automatic, programs.frame("u"));
    const alpha = automatic!.programs.find((row) => row.owner === "alpha")!;
    assertEquals(automatic!.members[b], { program: alpha.id, by: "auto" });
    assertEquals(automatic!.members[a], undefined);
  } finally {
    await close();
  }
});

test("program assignment receipt carries the same membership and rank owners publish", async () => {
  const { programs, order, db, a, b, c, close } = await setup();
  try {
    const rpc = new RpcRegistry(stub(), db);
    let orderRevision = 1;
    const unlisten = order.listen(() => orderRevision++);
    const orderFrame = () => ({
      t: "projects.order" as const,
      revision: orderRevision,
      projects: order.list("u").map(({ id, directories }) => ({
        id,
        directories,
      })),
    });
    programs.register(rpc, () => "u", () => orderRevision, orderFrame);
    const id = programs.create("u", { name: "Destination", projects: [c] });
    try {
      const receipt = await rpc.dispatch("programs.assign", {
        project: a,
        program: id,
        after: c,
      });
      assertEquals(receipt, {
        revision: programs.frame("u").revision,
        orderRevision,
        projection: { programs: programs.frame("u"), order: orderFrame() },
      });
      assertEquals(orderFrame().projects.map((project) => project.id), [
        b,
        c,
        a,
      ]);
    } finally {
      unlisten();
    }
  } finally {
    await close();
  }
});

test("execution publishes owner kind even when the explicit setting equals its default", async () => {
  const { programs, store, a, b, close } = await setup();
  try {
    const program = {
      kind: "program",
      id: programs.create("u", { name: "Work", projects: [a, b] }),
    } as const;
    const project = { kind: "project", id: a } as const;
    const target = (id: string) =>
      programs.frame("u").execution!.find(
        (entry) => entry.scope.kind === "project" && entry.scope.id === id,
      )!;
    assertObjectMatch(target(a), { targetKind: "host-default" });
    store.policies.setExecution(project, { mode: "host" });
    assertObjectMatch(target(a), { targetKind: "host-custom" });
    const choice = { mode: "container", template: "debian" } as const;
    store.policies.setExecution(program, choice);
    store.policies.setExecution(project, choice);
    assertObjectMatch(target(a), { targetKind: "container-custom" });
    assertObjectMatch(target(b), { targetKind: "container-default" });
  } finally {
    await close();
  }
});

test("placement keeps the first profile instance as default and retains all old owners", function allProfileOwners() {
  const registry = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
  const runtime = new ProgramContainerRuntime(
    "debian",
    [],
    undefined,
    function unused() {
      return Promise.reject(new Error("unexpected creation"));
    },
  );
  const scope = { kind: "program", id: "work" } as const;
  const first = registry.add({ id: "first", kind: "stub" }, stub());
  const second = registry.add({ id: "second", kind: "fake" }, stub());
  const selected = { mode: "container", scope, template: "debian" } as const;
  function idle() {
    return Promise.resolve();
  }
  runtime.add({
    instance: first,
    additional: [second],
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: selected.template,
    generation: 1,
  });
  runtime.policy(function selectContainer() {
    return selected;
  });
  assertEquals(runtime.instanceFor(selected), "first");
  assertEquals(runtime.instancesFor(selected), ["first", "second"]);
  runtime.publishStatus("first", "running");
  assertEquals(second.container?.status, "running");
  runtime.policy(function selectHost() {
    return { mode: "host" };
  });
  assertEquals(first.container?.existingSessionsOnly, true);
  assertEquals(second.container?.existingSessionsOnly, true);
});

test("a fresh primary can replace a place-only profile without restarting its container", () => {
  const harness = stub();
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, harness);
  const runtime = new ProgramContainerRuntime(
    "debian",
    [],
    undefined,
    () => Promise.reject(new Error("Unexpected profile creation")),
  );
  const desired = {
    mode: "container",
    scope: { kind: "program", id: "work" },
    template: "debian",
  } as const;
  const descriptor = { id: "p-work", kind: "stub" };
  const place = new InstanceRuntime(descriptor, harness);
  const unexpected = () =>
    Promise.reject(new Error("Unexpected container control"));
  runtime.add({
    instance: place,
    placeOnly: true,
    lifecycle: { startContainer: unexpected, stopContainer: unexpected },
    scope: desired.scope,
    template: desired.template,
    generation: 1,
  });
  runtime.publishStatus(descriptor.id, "running");
  const secondary = instances.add(
    { id: "secondary", kind: "fixture" },
    harness,
  );
  runtime.attachAdditional(descriptor.id, secondary);
  assertEquals(runtime.instancesFor(desired), ["secondary"]);
  for (const _ of [1, 2]) {
    const primary = instances.add(descriptor, harness);
    runtime.setPrimaryInstance(descriptor.id, primary);
    assertEquals(runtime.instancesFor(desired), ["p-work", "secondary"]);
    assertEquals(primary.container?.status, "running");
    runtime.setPrimaryInstance(descriptor.id, undefined);
    instances.remove(descriptor.id);
    assertEquals(runtime.instancesFor(desired), ["secondary"]);
    assertEquals(runtime.statusFor(descriptor.id), "running");
    assertEquals(secondary.container?.status, "running");
  }
  assertEquals(runtime.detachAdditional(descriptor.id, "secondary"), secondary);
  assertEquals(runtime.instancesFor(desired), []);
  assertEquals(runtime.statusFor(descriptor.id), "running");
});

test("additional adapters keep registration order, whatever order they attach in", () => {
  const harness = stub();
  const instances = new InstanceRegistry<
    { id: string; kind: string; adapterKind?: string }
  >({ id: "host", kind: "stub" }, harness);
  function owner(id: string, adapterKind?: string) {
    return instances.add({ id, kind: "stub", adapterKind }, harness);
  }
  const first = owner("one", "first"), second = owner("two", "second");
  const other = owner("three");
  const kinds = ["first", "second"];
  assertEquals(inAdapterOrder([other, second, first], kinds), [
    first,
    second,
    other,
  ]);
  assertEquals(inAdapterOrder([second, first], []), [second, first]);

  const idle = () => Promise.resolve();
  const desired = {
    mode: "container",
    scope: { kind: "program", id: "work" },
    template: "debian",
  } as const;
  const runtime = new ProgramContainerRuntime(
    "debian",
    [],
    undefined,
    () => Promise.reject(new Error("Unexpected profile creation")),
  );
  runtime.add({
    instance: new InstanceRuntime({ id: "p-work", kind: "stub" }, harness),
    placeOnly: true,
    additional: [first, second],
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope: desired.scope,
    template: desired.template,
    generation: 1,
  });
  assertEquals(runtime.instancesFor(desired), ["one", "two"]);
  runtime.detachAdditional("p-work", "one");
  assertEquals(runtime.instancesFor(desired), ["two"]);
  runtime.attachAdditional("p-work", first, kinds);
  assertEquals(runtime.instancesFor(desired), ["one", "two"]);
});

test("execution profile publications follow lifecycle and retain old containers after a policy change", async () => {
  const harness = stub();
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, harness);
  const runtime = new ProgramContainerRuntime(
    "debian",
    [{
      name: "debian",
      label: "Debian",
      network: "host",
      kind: "injected",
      opencode: "2.2.6",
      mounts: [],
    }],
    undefined,
    () => Promise.reject(new Error("Must not start a container")),
  );
  const { programs, store, a, close } = await setup(runtime);
  try {
    const scope = {
      kind: "program",
      id: programs.create("u", { name: "Work", projects: [a] }),
    } as const;
    const frame = () => programs.frame("u");
    store.policies.setExecution(scope, {
      mode: "container",
      template: "debian",
    });
    assertObjectMatch(frame(), {
      profiles: [{
        templateLabel: "Debian",
        status: "not-started",
        scopes: [scope],
      }],
    });
    const instance = instances.add({ id: "p-work", kind: "stub" }, stub());
    let applied = 0;
    runtime.add({
      instance,
      scope,
      template: "debian",
      generation: 1,
      lifecycle: {
        startContainer: async () => {},
        stopContainer: async () => {},
        applyContainerTemplate: function applyTestTemplate() {
          applied++;
          runtime.publishTemplateStatus("p-work", {});
          return Promise.resolve();
        },
      },
    });
    runtime.publishStatus("p-work", "running");
    assertObjectMatch(frame(), {
      profiles: [{ key: "p-work", status: "running", scopes: [scope] }],
    });
    runtime.publishTemplateStatus("p-work", {
      templateChanged: ["+ mount ~/Sources"],
    });
    assertObjectMatch(frame(), {
      profiles: [{
        key: "p-work",
        status: "running",
        templateChanged: ["+ mount ~/Sources"],
      }],
    });
    const release = instance.trackNativeEffect("busy", "session-1");
    await assertRejects(() => runtime.applyInstanceTemplate("p-work"), Error);
    assertEquals(applied, 0);
    release();
    await runtime.applyInstanceTemplate("p-work");
    assertEquals(applied, 1);
    assertEquals(frame().profiles?.[0]?.templateChanged, undefined);
    store.policies.setExecution(scope, { mode: "host" });
    assertObjectMatch(frame(), {
      profiles: [{ key: "p-work", status: "running", scopes: [] }],
    });
  } finally {
    await close();
  }
});

test("path edits publish one programs revision and recompute just the affected container", async () => {
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
  const templates = [{
    name: "debian",
    label: "Debian",
    network: "host",
    kind: "injected",
    opencode: "2.2.6",
    mounts: ["/work"],
  }] as const;
  let template = "/work";
  const revision = "a".repeat(64);
  const runtime = new ProgramContainerRuntime(
    "debian",
    templates,
    undefined,
    () => Promise.reject(),
    undefined,
    {
      reload: () => Promise.resolve(templates),
      edit: () => {
        template = "/next";
        return Promise.resolve({ revision });
      },
      prepare: (_name, _, edit) =>
        Promise.resolve(
          (edit.add ?? []).map((path) => ({
            field: edit.field,
            path,
            op: "add",
          })),
        ),
      merge: (previous, next) => [...previous, ...next],
      fingerprint: (name, rows) =>
        JSON.stringify([name === "debian" ? template : name, rows]),
      project: (_name, rows) =>
        rows.map(({ field, path }) => ({
          field,
          path,
          source: "instance-add",
        })),
    },
  );
  const { programs, a, b, db, close } = await setup(runtime);
  try {
    const rpc = new RpcRegistry(stub(), db);
    programs.register(rpc, () => "u", () => 0);
    const updates: string[] = [];
    for (
      const [id, scopeID, template, generation] of [
        ["A", a, "debian", 1],
        ["B", a, "debian", 2],
        ["C", b, "other", 1],
      ] as const
    ) {
      runtime.add({
        instance: instances.add({ id, kind: "stub" }, stub()),
        scope: { kind: "project", id: scopeID },
        template,
        generation,
        lifecycle: {
          startContainer: () => Promise.resolve(),
          stopContainer: () => Promise.resolve(),
          currentTemplateChanges: () => {
            updates.push(id);
            return Promise.resolve({ templateChanged: [`Pending ${id}`] });
          },
        },
      });
    }
    const before = programs.frame("u").revision;
    await runtime.editExecutionPaths({
      instance: "A",
      field: "mounts",
      add: ["/one"],
    }, (target, rows) => {
      programs.store.paths.replace(target, rows);
      return Promise.resolve();
    });
    const after = programs.frame("u");
    assertEquals(after.revision, before + 1);
    assertEquals(updates, ["A"]);
    assertEquals(
      after.profiles?.find((row) => row.key === "A")?.effectivePaths,
      [{ field: "mounts", path: "/one", source: "instance-add" }],
    );
    assertEquals(
      after.profiles?.find((row) => row.key === "B")?.effectivePaths,
      [],
    );
    await runtime.editTemplatePaths({
      template: "debian",
      field: "mounts",
      add: ["/next"],
      revision,
    });
    assertEquals(updates, ["A", "A", "B"]);
    assertEquals(programs.frame("u").revision, after.revision + 1);
  } finally {
    await close();
  }
});

test("execution publishes the full project, program and Other precedence matrix", async () => {
  const { programs, order, db, a, b, close } = await setup();
  try {
    const rpc = new RpcRegistry(stub(), db);
    programs.register(rpc, () => "u", () => 0);
    const p = {
      kind: "program",
      id: programs.create("u", { name: "Work", projects: [a] }),
    } as const;
    const project = { kind: "project", id: a } as const;
    const unassigned = { kind: "project", id: b } as const;
    order.attach("u", "/a/worktree", a);
    const set = (
      scope: typeof other | typeof p | typeof project,
      choice: typeof mode[number],
    ) =>
      rpc.dispatch("execution.set", {
        scope,
        mode: choice,
        ...(choice === "container"
          ? { template: `template-${scope.kind}` }
          : {}),
      });
    for (const fallback of mode) {
      await set(other, fallback);
      for (const program of mode) {
        await set(p, program);
        for (const override of mode) {
          await set(project, override);
          const { desired, setting } = await rpc.dispatch("execution.get", {
            scope: project,
          }) as ExecutionState;
          assertEquals(setting.mode, override);
          const source = override !== "inherit"
            ? project
            : program !== "inherit"
            ? p
            : undefined;
          const effective = override !== "inherit" ? override : program;
          assertEquals(
            desired,
            effective === "container"
              ? {
                mode: "container",
                scope: source!,
                template: `template-${source!.kind}`,
              }
              : { mode: "host", ...(source ? { scope: source } : {}) },
          );
          assertEquals(
            programs.desiredExecution("u", { directory: "/a/worktree" }),
            desired,
          );
          assertEquals(
            (await rpc.dispatch("execution.get", {
              scope: unassigned,
            }) as ExecutionState).desired,
            fallback === "container"
              ? { mode: "container", scope: other, template: "template-other" }
              : {
                mode: "host",
                ...(fallback === "host" ? { scope: other } : {}),
              },
          );
        }
      }
    }
    await set(project, "inherit");
    await set(p, "container");
    const desired = () => programs.desiredExecution("u", { directory: "/a" });
    const resolver = new PlacementResolver(
      "other",
      () => desired().mode === "host" ? "host" : "work-profile",
      (id) => id === "host" || id === "other",
    );
    assertEquals(resolver.resolve({ directory: "/a" }), "other");
    await set(project, "host");
    assertEquals(resolver.resolve({ directory: "/a" }), "host");
    await set(project, "inherit");
    programs.rename("u", p.id, "Renamed");
    assertEquals(desired(), {
      mode: "container",
      scope: p,
      template: "template-program",
    });
    programs.delete("u", p.id);
    assertEquals(desired(), {
      mode: "container",
      scope: other,
      template: "template-other",
    });
    await assertRejects(() => set(p, "host"), Error, "Unknown program");
    programs.setAuto("u", true);
    const auto = {
      kind: "program",
      id: programs.frame("u").members[a].program!,
    } as const;
    await set(auto, "container");
    programs.delete("u", auto.id);
    assertEquals(desired(), {
      mode: "container",
      scope: other,
      template: "template-other",
    });
    assertEquals(programs.store.policies.execution(auto), undefined);
  } finally {
    await close();
  }
});

test("project retirement keeps the survivor's execution and reports the discarded difference after commit", async () => {
  const { programs, order, db, a, b, c, close } = await setup();
  try {
    const backend = stub();
    const rpc = new RpcRegistry(backend, db);
    const oldBackend = stub();
    const instances = new InstanceRegistry(
      { id: "host", kind: "stub" },
      backend,
    );
    const oldProfile = instances.add(
      { id: "profile-b", kind: "stub" },
      oldBackend,
    );
    const ownership = new OwnershipMap(new SessionOwners(db), () => {});
    const existing = "tstv1-existing";
    assert(ownership.scope(oldProfile.publication()).claim(existing));
    rpc.bindSessions(
      instances,
      ownership,
      new PlacementResolver(
        "host",
        (scope) =>
          programs.desiredExecution("u", scope).mode === "host"
            ? "host"
            : "profile-b",
        (id) => !!instances.get(id),
      ),
    );
    programs.register(rpc, () => "u", () => 0);
    const set = (id: string, choice: "host" | "container") =>
      rpc.dispatch("execution.set", {
        scope: { kind: "project", id },
        mode: choice,
        ...(choice === "container" ? { template: "work" } : {}),
      });
    await set(a, "host");
    await set(b, "container");
    assert(
      rpc.context.placedTarget({ directory: "/b" }).harness === oldBackend,
    );
    const notices: unknown[] = [];
    const stop = programs.executionNotices.listen((frame) =>
      notices.push(frame)
    );
    assertThrows(
      () =>
        db.write((tx) => {
          order.attach("u", "/b", a, tx);
          throw new Error("rollback");
        }),
      Error,
      "rollback",
    );
    assertEquals(notices, []);
    assertEquals(
      programs.desiredExecution("u", { directory: "/b" }).mode,
      "container",
    );
    await set(c, "host");
    order.attach("u", "/c", a);
    assertEquals(notices, []);
    order.attach("u", "/b", a);
    assert(rpc.context.placedTarget({ directory: "/b" }).harness === backend);
    assert(rpc.context.sessionTarget(existing).harness === oldBackend);
    assertEquals(programs.desiredExecution("u", { directory: "/b" }), {
      mode: "host",
      scope: { kind: "project", id: a },
    });
    assertEquals(
      programs.store.policies.execution({ kind: "project", id: b }),
      undefined,
    );
    assertEquals(notices, [{
      t: "execution.conflict",
      survivor: a,
      retired: b,
      survivorName: "a",
      retiredName: "b",
      directory: "/a",
      kept: { mode: "host" },
      discarded: { mode: "container", template: "work" },
    }]);
    const paths = programs.store.paths;
    const target = {
      scope: { kind: "project", id: order.create("u", "/paths") },
    } as const;
    const kept = { scope: { kind: "project", id: a } } as const;
    const defaults = [{ field: "shared", path: "/shared", op: "add" }] as const;
    paths.replace(target, defaults);
    assertThrows(
      () =>
        db.write((tx) => {
          order.attach("u", "/paths", a, tx);
          assertEquals(paths.list(target), []);
          throw new Error("rollback path retirement");
        }),
      Error,
      "rollback path retirement",
    );
    assertEquals(notices.length, 1);
    assertEquals(paths.list(target), [...defaults]);
    order.attach("u", "/paths", a);
    assertEquals(paths.list(target), []);
    assertEquals(paths.list(kept), []);
    assertEquals(notices[1], {
      t: "execution.conflict",
      survivor: a,
      retired: target.scope.id,
      survivorName: "a",
      retiredName: "paths",
      directory: "/a",
      kept: { mode: "host" },
      discarded: { mode: "inherit" },
      pathsConflict: true,
    });
    stop();
  } finally {
    await close();
  }
});

test("Other's container setting is server-scoped and independent of the running container", async () => {
  const template = {
    name: "debian",
    label: "Debian",
    network: "host" as const,
    kind: "injected" as const,
    opencode: "2.2.6",
    mounts: ["/work"],
  };
  const runtime = new ProgramContainerRuntime(
    template.name,
    [template],
    template.name,
  );
  const { programs, store, db, close } = await setup(runtime);
  try {
    const settings = (user: string) => programs.frame(user).containerSettings!;
    assertEquals(settings("u").templates, [template]);
    assertEquals(settings("u").setting, {
      program: "other",
      container: false,
      template: "debian",
    });
    assertEquals(settings("u").status, "starting");
    assertEquals(settings("v").restartRequired, true);
    const published = new Set<string>();
    const stop = programs.listen((user) => published.add(user));
    runtime.setStatus("running");
    assertEquals(published, new Set(["u", "v"]));
    assertEquals(settings("v").status, "running");
    stop();
    const rpc = new RpcRegistry(stub(), db);
    programs.register(rpc, () => "u", () => 0);
    await rpc.dispatch("programs.container", {
      program: "other",
      container: true,
      template: "debian",
    });
    assertObjectMatch(
      await rpc.dispatch("execution.get", { scope: other }) as ExecutionState,
      {
        scope: other,
        setting: { mode: "container", template: "debian" },
        desired: { mode: "container", scope: other, template: "debian" },
      },
    );
    const restarted = new ProjectPrograms(
      store,
      programs.order,
      programs.identity,
      runtime,
    );
    try {
      const next = restarted.frame("u").containerSettings!;
      assertEquals(restarted.frame("v").containerSettings, next);
      assertEquals(next.setting.container, true);
      assertEquals(next.restartRequired, false);
    } finally {
      restarted.close();
    }
  } finally {
    await close();
  }
});

test("auto grouping survives reopening without overriding choices or reviving a dismissed owner", async () => {
  const { programs, path, owners, a, b, c, close } = await setup();
  try {
    assertEquals(programs.frame("u").auto, false);
    const manual = programs.create("u", { name: "Manual", projects: [a] });
    programs.setAuto("u", true);
    const frame = programs.frame("u");
    const zeta = frame.programs.find((p) => p.owner === "zeta")!;
    const alpha = frame.programs.find((p) => p.owner === "alpha")!;
    assertEquals(frame.members, {
      [a]: { program: manual, by: "user" },
      [b]: { program: alpha.id, by: "auto" },
      [c]: { program: zeta.id, by: "auto" },
    });
    programs.delete("u", zeta.id);
  } finally {
    await close();
  }
  const db = new OtkDb(path, [projectsMigrations, programsMigrations], {
    busyms: 5000,
  });
  const reopened = new ProjectPrograms(
    new ProgramStore(db),
    new ProjectOrderStore(db),
    { owner: (dir) => owners.get(dir) },
  );
  try {
    const frame = () => reopened.frame("u");
    assertEquals(frame().auto, true);
    assertEquals(reopened.frame("other").auto, false);
    assertEquals(frame().programs.map((p) => p.name), ["Manual", "alpha"]);
    const [manual, alpha] = frame().programs.map((p) => p.id);
    assertEquals(frame().members, {
      [a]: { program: manual, by: "user" },
      [b]: { program: alpha, by: "auto" },
    });
    reopened.setAuto("u", false);
    assertEquals(frame().programs.map((p) => p.name), ["Manual"]);
    assertEquals(frame().members, { [a]: { program: manual, by: "user" } });
    reopened.setAuto("u", true);
    assertEquals(frame().programs.map((p) => p.name), ["Manual", "alpha"]);
    assertEquals(frame().members, {
      [a]: { program: manual, by: "user" },
      [b]: { program: alpha, by: "auto" },
    });
  } finally {
    reopened.close();
    await db.close();
  }
});

test("programs honor explicit choices and stable automatic admission", async () => {
  const { programs, order, owners, a, b, c, close } = await setup();
  try {
    const frame = () => programs.frame("u");
    const manual = programs.create("u", { name: "Manual" });
    programs.assign("u", { project: a, program: null });
    programs.assign("u", { project: b, program: manual });
    programs.setAuto("u", true);
    const zeta = frame().programs[1].id;
    assertEquals(frame().programs.map((p) => p.name), ["Manual", "zeta"]);
    assertEquals(frame().members, {
      [a]: { program: zeta, by: "auto" },
      [b]: { program: manual, by: "user" },
      [c]: { program: zeta, by: "auto" },
    });
    programs.unassign("u", b);
    assertEquals(frame().members[a], { program: zeta, by: "auto" });
    assertEquals(frame().programs.map((p) => p.name), [
      "Manual",
      "zeta",
      "alpha",
    ]);
    const alpha = frame().programs[2].id;
    programs.rename("u", zeta, "  Team  ");
    programs.move("u", alpha, { before: manual });
    programs.assign("u", { project: c, program: zeta });
    programs.setAuto("u", false);
    assertEquals(frame().programs.map((p) => p.name), ["Manual", "Team"]);
    programs.setAuto("u", true);
    assertEquals(frame().programs.map((p) => p.name), [
      "alpha",
      "Manual",
      "Team",
    ]);
    assertEquals(frame().programs[2], {
      id: zeta,
      name: "Team",
      named: true,
      origin: "auto",
      owner: "zeta",
    });
    programs.assign("u", { project: b, program: zeta });
    programs.delete("u", zeta);
    assertEquals([a, b, c].map((id) => frame().members[id]?.program ?? null), [
      null,
      alpha,
      null,
    ]);
    programs.setAuto("u", false);
    programs.setAuto("u", true);
    const d = order.create("u", "/d");
    owners.set("/d", "zeta");
    programs.identityChanged("u");
    assertEquals(frame().members[d]?.program ?? null, null);
    assertEquals(frame().programs.map((p) => p.name), ["alpha", "Manual"]);
    owners.set("/d", "new-owner");
    programs.identityChanged("u");
    assertEquals(frame().programs.map((p) => p.name), [
      "alpha",
      "Manual",
      "new-owner",
    ]);
    assertEquals(programs.frame("other").programs, []);
  } finally {
    await close();
  }
});

test("assignment and move commit together; merge forgets only the retired ID", async () => {
  const { programs, order, store, db, a, b, c, close } = await setup();
  try {
    const first = programs.create("u", { name: "First", projects: [a, b] });
    const second = programs.create("u", { name: "Second", projects: [c] });
    assertThrows(() =>
      programs.assign("u", { project: b, program: second, before: "missing" })
    );
    assertEquals(store.members("u").get(b), first);
    assertEquals(order.list("u").map((p) => p.id), [a, b, c]);
    const observed: string[] = [];
    const stopOrder = order.listen(({ user }) => {
      assertEquals(store.members(user).get(b), second);
      observed.push("order");
    });
    const stop = programs.listen(() => {
      assertEquals(order.list("u").map((p) => p.id), [a, c, b]);
      observed.push("programs");
    });
    db.write((tx) => {
      programs.assign("u", { project: b, program: second, after: c }, tx);
      assertEquals(observed, []);
    });
    assertEquals(observed.toSorted(), ["order", "programs"]);
    stop();
    stopOrder();
    order.attach("u", "/b", a);
    assertEquals(store.members("u"), new Map([[a, first], [c, second]]));
    assertEquals(programs.frame("u").members[b], undefined);
    programs.delete("u", first);
    assertEquals(programs.frame("u").members[a]?.program ?? null, null);
  } finally {
    await close();
  }
});

test("program and Other entities follow D78 project evidence through moves", () => {
  const states = new EntityStates(new SessionSupervision(), {
    getMetadata: () => undefined,
    ancestors: () => [],
    descendants: () => new Set(),
  }, () => {});
  try {
    const status = (id: string) => states.get(entityKey("program", id))?.state;
    // Program membership can arrive before ProjectSummaries publishes leaves.
    states.checkout("/local", 1);
    states.programs(new Map([["local", ["/local"]]]));
    assertEquals(status("local"), "blocked");
    states.drop("/local");
    assertEquals(status("local"), "none");
    states.project("/red", ["/red/child"]);
    states.project("/yellow", []);
    states.project("/green", []);
    states.checkout("/red/child", 1);
    states.checkoutOperation("/green", "working");
    const id = "tstv1-yellow";
    states.member(id, "/yellow");
    states.session(
      {
        id,
        directory: "/yellow",
        projectID: "yellow",
        title: "yellow",
        status: "idle",
        timeCreated: 1,
        timeUpdated: 2,
        archived: false,
        attention: {
          permissions: 0,
          questions: 0,
          childPermissions: 0,
          childQuestions: 0,
        },
        activity: { terminal: 2 },
      },
      0,
      2,
    );
    states.programs(
      new Map([["main", ["/red", "/yellow", "/green"]], ["none", []]]),
    );
    assertEquals(status("main"), "blocked");
    states.programs(
      new Map([["main", ["/yellow", "/green"]], ["none", ["/red"]]]),
    );
    assertEquals([status("main"), status("none")], ["finished", "blocked"]);
    states.programs(
      new Map([["main", ["/green"]], ["none", ["/red", "/yellow"]]]),
    );
    assertEquals(status("main"), "working");
    states.checkout("/red/child", 0);
    assertEquals(status("none"), "finished");
    states.checkoutOperation("/green");
    assertEquals(status("main"), "none");
    states.programs(new Map());
    assert(!states.get(entityKey("program", "main")));
  } finally {
    states.close();
  }
});
test("deriveProgram uses only a project's field, owner evidence and settings", () => {
  const settings = {
    auto: true,
    owners: new Map([["alexindigo", "program-a"]]),
  };
  const owner = () => "alexindigo";
  assertEquals(deriveProgram({}, owner, settings), {
    program: "program-a",
    by: "auto",
  });
  assertEquals(deriveProgram({ chosen: "manual" }, owner, settings), {
    program: "manual",
    by: "user",
  });
  assertEquals(
    deriveProgram({}, owner, { ...settings, auto: false }),
    undefined,
  );
  assertEquals(
    deriveProgram({}, owner, { ...settings, owners: new Map() }),
    undefined,
  );
  assertEquals(deriveProgram({}, () => undefined, settings), undefined);
});

test("readStartupPathMaterializations recovers a committed Docker profile staged on direct OtkDb", async () => {
  const home = await fixture();
  const statePath = join(home, "state");
  const workspace = join(home, "workspace");
  await Deno.mkdir(workspace, { recursive: true });
  await Deno.mkdir(statePath, { recursive: true });
  const env = { HOME: home };
  const template = { ...SHIPPED_TEMPLATE, mounts: [workspace], shared: [] };
  const scope = { kind: "project", id: "project" } as const;
  const unoccupied = () => Promise.resolve({ code: 1, stdout: "", stderr: "" });
  const invalid = (_key: string, error: unknown): never => {
    throw error;
  };
  const serviceCfg = {
    ...cfg(),
    state: { path: statePath },
  };

  const legacy = await createDockerProfile(
    template,
    scope,
    1,
    statePath,
    env,
    unoccupied,
  );
  const db = new OtkDb(statePath, applicationMigrations, {
    busyms: 5000,
    backgroundCheckpoint: false,
  });
  let committedKey = "";
  const abortAfterCommit = new AbortController();
  const defaults: ContainerPathOverride[] = [
    { field: "readonly", path: workspace, op: "add" },
  ];
  try {
    const paths = new ProgramStore(db).paths;
    await assertRejects(
      () =>
        createMaterializedDockerProfile(template, scope, 2, statePath, env, {
          signal: abortAfterCommit.signal,
          runner: unoccupied,
          materialize(instance) {
            committedKey = instance;
            paths.materialize(scope, instance, []);
            abortAfterCommit.abort(new Error("crash after commit"));
          },
        }),
      Error,
      "crash after commit",
    );
    // Subsequent scope defaults written after crash stay intact when the empty handover recovers.
    paths.replace({ scope }, defaults);
  } finally {
    await db.close();
  }

  // Without witness proof, only the finalized legacy record is returned.
  const before = await recordedDockerProfiles(statePath, env, invalid);
  assertEquals(before.map(({ key }) => key), [legacy.key]);

  // Startup proof via direct OtkDb recovers and finalizes the committed pending profile.
  const recovered = await recordedDockerProfiles(
    statePath,
    env,
    invalid,
    (keys) => readStartupPathMaterializations(serviceCfg, keys),
  );
  assertEquals(
    recovered.map(({ key }) => key).sort(),
    [legacy.key, committedKey].sort(),
  );

  // Finalization makes startup proof unnecessary on the next restart.
  const after = await recordedDockerProfiles(statePath, env, invalid);
  assertEquals(
    after.map(({ key }) => key).sort(),
    [legacy.key, committedKey].sort(),
  );

  const verify = new OtkDb(statePath, applicationMigrations, {
    busyms: 5000,
    backgroundCheckpoint: false,
  });
  try {
    const paths = new ProgramStore(verify).paths;
    assertEquals(paths.isMaterialized(committedKey), true);
    assertEquals(paths.list({ instance: committedKey }), []);
    assertEquals(paths.list({ scope }), defaults);
  } finally {
    await verify.close();
  }
});
