// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  ContainerDrainSummary,
  EffectiveContainerPath,
  ExecutionScope,
  ProgramTemplate,
} from "@otk/protocol";
import {
  type ContainerPathOverride,
  OtkDb,
  programsMigrations,
  ProgramStore,
} from "@otk/store";
import {
  type ContainerPathsPort,
  ProgramContainerRuntime,
} from "../../../core/features/program-container-runtime.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { fixture } from "../../support/config.ts";
import { test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";

function idle(): Promise<void> {
  return Promise.resolve();
}

function templateFixture(
  name: string,
  mounts: readonly string[],
  label = name,
): ProgramTemplate {
  return {
    name,
    label,
    network: "host",
    mounts,
  } as unknown as ProgramTemplate;
}

function testPathPort(
  home: string,
  templates: readonly ProgramTemplate[],
  basePaths: Readonly<
    Record<
      string,
      Readonly<Record<"mounts" | "shared" | "readonly", readonly string[]>>
    >
  >,
): ContainerPathsPort {
  const expand = (value: string) =>
    value.startsWith("~/") ? `${home}/${value.slice(2)}` : value;
  return {
    reload: () => Promise.resolve(templates),
    edit: () => Promise.resolve({ revision: "a".repeat(64) }),
    prepare: (_template, before) => Promise.resolve([...before]),
    merge: (previous, defaults) => [...previous, ...defaults],
    project(name, overrides): readonly EffectiveContainerPath[] | undefined {
      const base = basePaths[name];
      if (!base) return undefined;
      const rows: EffectiveContainerPath[] = [];
      for (const field of ["mounts", "shared", "readonly"] as const) {
        const byPath = new Map(
          overrides.filter((item) => item.field === field).map((item) => [
            expand(item.path),
            item,
          ]),
        );
        const known = new Set<string>();
        for (const path of base[field]) {
          const key = expand(path);
          known.add(key);
          const op = byPath.get(key)?.op;
          rows.push({
            field,
            path,
            source: "template",
            ...(op === "remove" ? { removedFromTemplate: true } : {}),
          });
        }
        for (const [key, item] of byPath) {
          if (known.has(key)) continue;
          if (item.op === "add") {
            rows.push({ field, path: item.path, source: "instance-add" });
          }
        }
      }
      return rows;
    },
    fingerprint: (name, overrides) => JSON.stringify([name, overrides]),
    normalize: expand,
  };
}

test("staged profiles are ignored by current placement and failed staged profiles advance next generation", async () => {
  const registry = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
  const scope: ExecutionScope = { kind: "program", id: "work" };
  const selected = { mode: "container", scope, template: "debian" } as const;
  const templates = [templateFixture("debian", ["/work"], "Debian")];
  const createdGenerations: number[] = [];
  const createdStaged: (boolean | undefined)[] = [];
  let seq = 1;
  const promoted: string[] = [];

  const runtime: ProgramContainerRuntime = new ProgramContainerRuntime(
    "debian",
    templates,
    undefined,
    (desired, generation, _signal, _paths, options) => {
      createdGenerations.push(generation);
      createdStaged.push(options?.staged);
      const id = `p-gen${generation}-${seq++}`;
      const instance = registry.add({ id, kind: "stub" }, stub());
      return Promise.resolve(runtime.add({
        instance,
        lifecycle: { startContainer: idle, stopContainer: idle },
        scope: desired.scope,
        template: desired.template,
        templateLabel: "Debian",
        generation,
        staged: options?.staged,
        promoteProfile: () => {
          promoted.push(id);
          return Promise.resolve();
        },
      }));
    },
  );

  const published: string[] = [];
  runtime.bind({
    attach: idle,
    publish(instance) {
      published.push(
        `${instance.descriptor.id}:${instance.container?.existingSessionsOnly}`,
      );
    },
  });

  const gen1 = registry.add({ id: "p-gen1", kind: "stub" }, stub());
  const gen1Extra = registry.add({ id: "p-gen1-extra", kind: "fake" }, stub());
  runtime.add({
    instance: gen1,
    additional: [gen1Extra],
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: "debian",
    templateLabel: "Debian",
    generation: 1,
  });
  runtime.policy(() => selected);

  assertEquals(runtime.instanceFor(selected), "p-gen1");
  assertEquals(runtime.isCurrent("p-gen1"), true);
  assertEquals(runtime.isStaged("p-gen1"), false);
  assertEquals(
    runtime.profileInstances("p-gen1").map((item) => item.descriptor.id),
    ["p-gen1", "p-gen1-extra"],
  );
  assertEquals(
    runtime.profileInstances("p-gen1-extra").map((item) => item.descriptor.id),
    ["p-gen1", "p-gen1-extra"],
  );
  assertEquals(runtime.profileInstances("missing"), []);

  // Create gen 2 staged (simulates a failed staged upgrade that stays staged).
  const failedStaged = await runtime.createStagedUpgradeProfile("p-gen1");
  assertEquals(createdGenerations, [2]);
  assertEquals(createdStaged, [true]);
  assertEquals(runtime.isStaged(failedStaged), true);
  assertEquals(runtime.isCurrent(failedStaged), false);
  assertEquals(runtime.isCurrent("p-gen1"), true);
  assertEquals(runtime.instanceFor(selected), "p-gen1");
  // Staged profile must never be marked existingSessionsOnly (even when policy changes).
  assertEquals(
    registry.get(failedStaged)?.container?.existingSessionsOnly,
    undefined,
  );
  assertEquals(!!gen1.container?.existingSessionsOnly, false);

  // Next upgrade must increment past failed gen 2 to gen 3 (no collision).
  const nextStaged = await runtime.createStagedUpgradeProfile("p-gen1");
  assertEquals(createdGenerations, [2, 3]);
  assertEquals(createdStaged, [true, true]);
  assertEquals(runtime.isStaged(nextStaged), true);
  assertEquals(runtime.isCurrent("p-gen1"), true);

  // profiles() projection exposes generation, staged, controls: false, and drain summary.
  const drainSummary: ContainerDrainSummary = {
    id: "drain-1",
    role: "target",
    peerInstance: "p-gen1",
    state: "starting",
    moved: 0,
    busy: 1,
    blocked: 0,
    remaining: 1,
  };
  const rowsBefore = runtime.profiles(
    [selected],
    () => "Work",
    () => ({ sessions: 1 }),
    (id) => id === nextStaged ? drainSummary : undefined,
  );
  const row1 = rowsBefore.find((row) => row.key === "p-gen1")!;
  const row3 = rowsBefore.find((row) => row.key === nextStaged)!;
  assertEquals(row1.generation, 1);
  assertEquals(row1.staged, undefined);
  assertEquals(row1.controls, true);
  assertEquals(row1.scopes, [scope]);
  assertEquals(row3.generation, 3);
  assertEquals(row3.staged, true);
  assertEquals(row3.controls, false);
  assertEquals(row3.scopes, []);
  assertEquals(row3.drain, drainSummary);

  // Promote gen 3: clears staged durably + in-memory and cuts over placement cleanly.
  let notifications = 0;
  const stopListen = runtime.listen(() => notifications++);
  try {
    await runtime.promoteStagedProfile(nextStaged);
  } finally {
    stopListen();
  }
  assertEquals(promoted, [nextStaged]);
  assertEquals(notifications, 1);
  assertEquals(runtime.isStaged(nextStaged), false);
  assertEquals(runtime.isCurrent(nextStaged), true);
  assertEquals(runtime.isCurrent("p-gen1"), false);
  assertEquals(runtime.instanceFor(selected), nextStaged);
  assertEquals(
    !!registry.get(nextStaged)?.container?.existingSessionsOnly,
    false,
  );
  assertEquals(
    registry.get(failedStaged)?.container?.existingSessionsOnly,
    undefined,
  );
  assertEquals(gen1.container?.existingSessionsOnly, true);
  assertEquals(gen1Extra.container?.existingSessionsOnly, true);
  assert(published.includes("p-gen1:true"));
  assert(published.includes("p-gen1-extra:true"));

  const rowsAfter = runtime.profiles(
    [selected],
    () => "Work",
    () => ({ sessions: 0 }),
  );
  const promotedRow = rowsAfter.find((row) => row.key === nextStaged)!;
  const retiredRow = rowsAfter.find((row) => row.key === "p-gen1")!;
  assertEquals(promotedRow.generation, 3);
  assertEquals(promotedRow.staged, undefined);
  assertEquals(promotedRow.controls, true);
  assertEquals(promotedRow.scopes, [scope]);
  assertEquals(retiredRow.scopes, []);
});

test("promoteStagedProfile keeps profile staged if durable persistence fails", async () => {
  const registry = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
  const scope: ExecutionScope = { kind: "program", id: "work" };
  const runtime = new ProgramContainerRuntime("debian", [], undefined, () => {
    return Promise.reject(new Error("unused"));
  });
  const source = registry.add({ id: "p-src", kind: "stub" }, stub());
  const target = registry.add({ id: "p-dst", kind: "stub" }, stub());
  runtime.add({
    instance: source,
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: "debian",
    generation: 1,
  });
  runtime.add({
    instance: target,
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: "debian",
    generation: 2,
    staged: true,
    promoteProfile: () => Promise.reject(new Error("disk full")),
  });

  await assertRejects(
    () => runtime.promoteStagedProfile("p-dst"),
    Error,
    "disk full",
  );
  assertEquals(runtime.isStaged("p-dst"), true);
  assertEquals(runtime.isCurrent("p-src"), true);
  assertEquals(runtime.isCurrent("p-dst"), false);
});

test("createStagedUpgradeProfile passes the source home and overrides without consuming scope defaults", async () => {
  const path = await fixture();
  const db = new OtkDb(path, [programsMigrations], { busyms: 5000 });
  try {
    const store = new ProgramStore(db);
    const registry = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
    const scope: ExecutionScope = { kind: "program", id: "work" };
    const templates = [templateFixture("debian", ["/home/user/Projects"])];
    const port = testPathPort("/home/user", templates, {
      debian: {
        mounts: ["~/Projects"],
        shared: [],
        readonly: [],
      },
    });
    const sourceOverrides: ContainerPathOverride[] = [
      { field: "mounts", path: "~/Extra", op: "add" },
      { field: "readonly", path: "~/Sources", op: "add" },
    ];
    const scopeDefaults: ContainerPathOverride[] = [
      { field: "mounts", path: "~/PendingDefault", op: "add" },
    ];
    store.paths.replace({ instance: "p-src" }, sourceOverrides);
    store.paths.replace({ scope }, scopeDefaults);
    const sourceHome = "/private/source/home";

    const runtime: ProgramContainerRuntime = new ProgramContainerRuntime(
      "debian",
      templates,
      undefined,
      (desired, generation, _signal, paths, options) => {
        const id = `p-dst-${generation}`;
        assertEquals(options?.sourceHome, sourceHome);
        paths?.materialize(id);
        const instance = registry.add({ id, kind: "stub" }, stub());
        return Promise.resolve(runtime.add({
          instance,
          lifecycle: { startContainer: idle, stopContainer: idle },
          scope: desired.scope,
          template: desired.template,
          generation,
          staged: options?.staged,
        }));
      },
      undefined,
      port,
    );
    runtime.bindPaths(store.paths);

    const source = registry.add({ id: "p-src", kind: "stub" }, stub());
    runtime.add({
      instance: source,
      lifecycle: { startContainer: idle, stopContainer: idle },
      scope,
      template: "debian",
      generation: 1,
      privateHome: sourceHome,
    });

    const targetID = await runtime.createStagedUpgradeProfile("p-src");
    assertEquals(store.paths.list({ instance: targetID }), sourceOverrides);
    // Scope defaults must remain intact (not consumed by a staged upgrade).
    assertEquals(store.paths.list({ scope }), scopeDefaults);
  } finally {
    await db.close();
  }
});

test("directoryInTargetMounts accepts mounted checkouts and rejects missing mounts or source private homes", async () => {
  const path = await fixture();
  const db = new OtkDb(path, [programsMigrations], { busyms: 5000 });
  try {
    const store = new ProgramStore(db);
    const registry = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
    const scope: ExecutionScope = { kind: "program", id: "work" };
    const home = "/home/user";
    const templates = [templateFixture("debian", [`${home}/Projects`])];
    const port = testPathPort(home, templates, {
      debian: {
        mounts: ["~/Projects", "~/Removed"],
        shared: ["~/Shared"],
        readonly: ["~/Sources"],
      },
    });
    const runtime = new ProgramContainerRuntime(
      "debian",
      templates,
      undefined,
      () => Promise.reject(new Error("unused")),
      undefined,
      port,
    );
    runtime.bindPaths(store.paths);

    const srcPrivateHome = `${home}/.local/share/otk/instances/p-src/home`;
    const dstPrivateHome = `${home}/.local/share/otk/instances/p-dst/home`;
    const source = registry.add({ id: "p-src", kind: "stub" }, stub());
    const target = registry.add({ id: "p-dst", kind: "stub" }, stub());
    runtime.add({
      instance: source,
      lifecycle: { startContainer: idle, stopContainer: idle },
      scope,
      template: "debian",
      generation: 1,
      privateHome: srcPrivateHome,
    });
    runtime.add({
      instance: target,
      lifecycle: { startContainer: idle, stopContainer: idle },
      scope,
      template: "debian",
      generation: 2,
      staged: true,
      privateHome: dstPrivateHome,
    });
    store.paths.replace({ instance: "p-dst" }, [
      { field: "mounts", path: "~/Added", op: "add" },
      { field: "mounts", path: "~/Removed", op: "remove" },
    ]);

    // Mounted checkouts accepted (exact, nested, tilde-normalized, added, shared, readonly).
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", `${home}/Projects`, "p-src"),
      true,
    );
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", `${home}/Projects/otk`, "p-src"),
      true,
    );
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", "~/Projects/otk", "p-src"),
      true,
    );
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", `${home}/Added/repo`, "p-src"),
      true,
    );
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", `${home}/Shared/cfg`, "p-src"),
      true,
    );
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", `${home}/Sources/lib`, "p-src"),
      true,
    );

    // Missing mounts, removed mounts, prefix-sibling collisions, and traversal rejected.
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", `${home}/Other/repo`, "p-src"),
      false,
    );
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", `${home}/Removed/repo`, "p-src"),
      false,
    );
    assertEquals(
      runtime.directoryInTargetMounts(
        "p-dst",
        `${home}/Projects2/otk`,
        "p-src",
      ),
      false,
    );
    assertEquals(
      runtime.directoryInTargetMounts(
        "p-dst",
        `${home}/Projects/../Other`,
        "p-src",
      ),
      false,
    );
    assertEquals(
      runtime.directoryInTargetMounts(
        "p-dst",
        `${home}/.local/share/native/worktree/wt-1`,
        "p-src",
      ),
      false,
    );

    // Source private-home path rejected even when a parent directory is mounted.
    store.paths.replace({ instance: "p-dst" }, [
      { field: "mounts", path: `${home}/.local/share/otk`, op: "add" },
    ]);
    assertEquals(
      runtime.directoryInTargetMounts(
        "p-dst",
        `${srcPrivateHome}/worktree/wt-1`,
        "p-src",
      ),
      false,
    );
    assertEquals(
      runtime.directoryInTargetMounts(
        "p-dst",
        `${dstPrivateHome}/worktree/wt-1`,
        "p-src",
      ),
      false,
    );
    assertEquals(
      runtime.directoryInTargetMounts("missing", `${home}/Projects`, "p-src"),
      false,
    );
  } finally {
    await db.close();
  }
});

test("directoryInTargetMounts falls back to template mounts without a pathPort and recorded staged profiles stay staged", () => {
  const registry = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
  const scope: ExecutionScope = { kind: "program", id: "work" };
  const templates = [templateFixture("debian", ["/work"], "Debian")];
  const runtime = new ProgramContainerRuntime(
    "debian",
    templates,
    undefined,
    () => Promise.reject(new Error("unused")),
  );
  const src = registry.add({ id: "p-src", kind: "stub" }, stub());
  const dst = registry.add({ id: "p-dst", kind: "stub" }, stub());
  runtime.add({
    instance: src,
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: "debian",
    generation: 1,
    privateHome: "/work/private-src",
  }, true);
  runtime.add({
    instance: dst,
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: "debian",
    generation: 2,
    staged: true,
  }, true);

  assertEquals(runtime.isStaged("p-dst"), true);
  assertEquals(runtime.isCurrent("p-src"), true);
  assertEquals(runtime.isCurrent("p-dst"), false);
  assertEquals(
    runtime.directoryInTargetMounts("p-dst", "/work/repo", "p-src"),
    true,
  );
  assertEquals(
    runtime.directoryInTargetMounts("p-dst", "/work/private-src/wt", "p-src"),
    false,
  );
  assertEquals(
    runtime.directoryInTargetMounts("p-dst", "/elsewhere/repo", "p-src"),
    false,
  );
});

test("directoryInTargetMounts uses running container activeMounts instead of pending path edits", async () => {
  const path = await fixture();
  const db = new OtkDb(path, [programsMigrations], { busyms: 5_000 });
  try {
    const store = new ProgramStore(db);
    const registry = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
    const scope: ExecutionScope = { kind: "program", id: "work" };
    const home = "/home/user";
    const templates = [templateFixture("debian", [`${home}/Projects`])];
    const port = testPathPort(home, templates, {
      debian: {
        mounts: ["~/Projects"],
        shared: [],
        readonly: [],
      },
    });
    const runtime = new ProgramContainerRuntime(
      "debian",
      templates,
      undefined,
      () => Promise.reject(new Error("unused")),
      undefined,
      port,
    );
    runtime.bindPaths(store.paths);
    const src = registry.add({ id: "p-src", kind: "stub" }, stub());
    const dst = registry.add({ id: "p-dst", kind: "stub" }, stub());
    const runningMounts = [`${home}/Projects`, `${home}/LiveOnly`];
    runtime.add({
      instance: src,
      lifecycle: { startContainer: idle, stopContainer: idle },
      scope,
      template: "debian",
      generation: 1,
    }, true);
    runtime.add({
      instance: dst,
      lifecycle: {
        startContainer: idle,
        stopContainer: idle,
        activeMounts: () => runningMounts,
      },
      scope,
      template: "debian",
      generation: 2,
    }, true);
    // Save pending unapplied edits: remove ~/Projects, add ~/PendingOnly.
    store.paths.replace({ instance: "p-dst" }, [
      { field: "mounts", path: "~/Projects", op: "remove" },
      { field: "mounts", path: "~/PendingOnly", op: "add" },
    ]);

    // Running container STILL has /Projects and /LiveOnly mounted, and does NOT have /PendingOnly yet!
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", `${home}/Projects/otk`, "p-src"),
      true,
    );
    assertEquals(
      runtime.directoryInTargetMounts("p-dst", `${home}/LiveOnly/app`, "p-src"),
      true,
    );
    assertEquals(
      runtime.directoryInTargetMounts(
        "p-dst",
        `${home}/PendingOnly/app`,
        "p-src",
      ),
      false,
    );

    // Editable projection for Settings still reflects the pending path edits.
    const row = runtime.profiles(
      [{ mode: "container", scope, template: "debian" }],
      () => "Work",
      () => ({ sessions: 0 }),
    ).find((entry) => entry.instance === "p-dst");
    assert(
      row?.effectivePaths?.some((p) =>
        p.path === "~/PendingOnly" && !p.removedFromTemplate
      ),
    );
    assert(
      row?.effectivePaths?.some((p) =>
        p.path === "~/Projects" && p.removedFromTemplate === true
      ),
    );
  } finally {
    await db.close();
  }
});

test("demoteProfile marks target staged durably and restores prior generation existingSessionsOnly to false", async () => {
  const registry = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
  const scope: ExecutionScope = { kind: "program", id: "work" };
  const selected = { mode: "container", scope, template: "debian" } as const;
  const demoted: string[] = [];
  const runtime = new ProgramContainerRuntime(
    "debian",
    [templateFixture("debian", ["/work"], "Debian")],
    undefined,
    () => Promise.reject(new Error("unused")),
  );
  const published: string[] = [];
  runtime.bind({
    attach: idle,
    publish(instance) {
      published.push(
        `${instance.descriptor.id}:${instance.container?.existingSessionsOnly}`,
      );
    },
  });
  const gen1 = registry.add({ id: "p-gen1", kind: "stub" }, stub());
  const gen1Extra = registry.add({ id: "p-gen1-extra", kind: "fake" }, stub());
  const gen2 = registry.add({ id: "p-gen2", kind: "stub" }, stub());
  runtime.add({
    instance: gen1,
    additional: [gen1Extra],
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: "debian",
    generation: 1,
  });
  runtime.add({
    instance: gen2,
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: "debian",
    generation: 2,
    staged: false,
    demoteProfile: () => {
      demoted.push("p-gen2");
      return Promise.resolve();
    },
  });
  runtime.policy(() => selected);

  assertEquals(runtime.isCurrent("p-gen2"), true);
  assertEquals(runtime.previousCurrentForScope(scope, "p-gen2"), "p-gen1");
  assertEquals(gen1.container?.existingSessionsOnly, true);
  assertEquals(gen1Extra.container?.existingSessionsOnly, true);

  await runtime.demoteProfile("p-gen2");
  assertEquals(demoted, ["p-gen2"]);
  assertEquals(runtime.isStaged("p-gen2"), true);
  assertEquals(runtime.isCurrent("p-gen1"), true);
  assertEquals(runtime.instanceFor(selected), "p-gen1");
  assertEquals(gen1.container?.existingSessionsOnly, false);
  assertEquals(gen1Extra.container?.existingSessionsOnly, false);
  assert(published.includes("p-gen1:false"));
  assert(published.includes("p-gen1-extra:false"));
});

test("demoteProfile keeps profile non-staged if durable persistence fails", async () => {
  const registry = new InstanceRegistry({ id: "host", kind: "stub" }, stub());
  const scope: ExecutionScope = { kind: "program", id: "work" };
  const runtime = new ProgramContainerRuntime("debian", [], undefined, () => {
    return Promise.reject(new Error("unused"));
  });
  const source = registry.add({ id: "p-src", kind: "stub" }, stub());
  const target = registry.add({ id: "p-dst", kind: "stub" }, stub());
  runtime.add({
    instance: source,
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: "debian",
    generation: 1,
  });
  runtime.add({
    instance: target,
    lifecycle: { startContainer: idle, stopContainer: idle },
    scope,
    template: "debian",
    generation: 2,
    staged: false,
    demoteProfile: () => Promise.reject(new Error("disk full")),
  });

  await assertRejects(
    () => runtime.demoteProfile("p-dst"),
    Error,
    "disk full",
  );
  assertEquals(runtime.isStaged("p-dst"), false);
  assertEquals(runtime.isCurrent("p-dst"), true);
  assertEquals(runtime.isCurrent("p-src"), false);
});
