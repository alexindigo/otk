// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  OperationFailure,
  type RequestEvent,
  type ServerFrame,
} from "@otk/protocol";
import {
  computeTargetsMigrations,
  ComputeTargetsStore,
  OtkDb,
  programsMigrations,
  ProgramStore,
  Requests,
  requestsMigrations,
} from "@otk/store";
import type {
  TargetManagedInstance,
  TargetProvider,
} from "@otk/target-contract";
import { RequestCoordinator, RpcRegistry } from "../../../core/mod.ts";
import {
  groupPoolsByScanScope,
  snapshotCreatingForkIds,
  TargetReaper,
} from "../../../core/features/target-reaper.ts";
import {
  diffTargetSecurityFields,
  generateForkID,
  intersectProviderCapabilities,
  parseTargetSummaryReceipt,
  preserveExistingSecretFields,
  stripSecretConfigFields,
  TARGET_SECURITY_FIELDS,
  TargetsFeature,
  validateForkID,
  validateTargetCapabilities,
  validateTargetID,
  validateTargetScope,
} from "../../../core/features/targets.ts";
import { createDigitalOceanProvider } from "@otk/target-digitalocean";
import {
  createAdbBrokerProxy,
  encodeAdbFrame,
  readAdbBytes,
  readAdbFrame,
  writeAdbBytes,
} from "@otk/target-adb";
import { closeFake, FakeAdbServer } from "../../support/fake-adb.ts";
import { test } from "../../support/resources.ts";
import { cfg, fixture } from "./support.ts";

function fakeProvider(
  kind = "fake-vm",
  supports: {
    start?: boolean;
    stop?: boolean;
    snapshots?: boolean;
    modes?: readonly ("static" | "pool")[];
    publicKeys?: readonly string[];
  } = {},
): TargetProvider {
  return {
    kind,
    descriptor: {
      kind,
      label: `Provider ${kind}`,
      description: `Test provider ${kind}`,
      modes: supports.modes ?? ["static"],
      fields: [
        {
          key: "workspace",
          title: "Workspace",
          type: "string",
          required: true,
        },
        {
          key: "host",
          title: "Host",
          type: "string",
        },
      ],
      supportedCapabilities: {
        ...(supports.start || supports.stop
          ? {
            lifecycle: {
              ...(supports.start ? { start: true } : {}),
              ...(supports.stop ? { stop: true } : {}),
            },
          }
          : {}),
        ...(supports.snapshots
          ? {
            snapshots: {
              list: true,
              create: true,
              revert: true,
              delete: true,
            },
          }
          : {}),
      },
    },
    validateConfig(config) {
      if (typeof config.workspace !== "string" || !config.workspace) {
        return Promise.reject(new Error("workspace is required"));
      }
      return Promise.resolve({ ...config });
    },
    publicConfig(config) {
      const keys = supports.publicKeys ?? ["workspace", "host"];
      const out: Record<string, unknown> = {};
      for (const key of keys) {
        if (config[key] !== undefined) out[key] = config[key];
      }
      return out;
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
    ...(supports.start ? { start: () => Promise.resolve() } : {}),
    ...(supports.stop ? { stop: () => Promise.resolve() } : {}),
    ...(supports.snapshots
      ? {
        snapshots: {
          list: () => Promise.resolve([]),
          create: (_t, name) => Promise.resolve({ name }),
          revert: () => Promise.resolve(),
          delete: () => Promise.resolve(),
        },
      }
      : {}),
  };
}

test("authorization subscription closes idle ADB and owned forwards on uncoupled ProgramStore deactivation", async () => {
  const db = new OtkDb(await fixture(), [
    computeTargetsMigrations,
    programsMigrations,
  ], { busyms: 5000 });
  const store = new ComputeTargetsStore(db);
  // Deliberately no targets argument: deactivation must not depend on deleting grants.
  const programs = new ProgramStore(db);
  const server = new FakeAdbServer();
  const root = await Deno.makeTempDir({ prefix: "adb-auth-" });
  let scopeStops = 0;
  const feature = new TargetsFeature(store, [fakeProvider()], {
    scopeActive: (scope) =>
      scope.kind !== "program" || programs.hasActive("local", scope.id),
    listenScopeChanges(changed) {
      const stop = programs.listen(() => changed());
      return () => {
        scopeStops++;
        stop();
      };
    },
  });
  const clients: Deno.Conn[] = [];
  const proxies: Awaited<ReturnType<typeof createAdbBrokerProxy>>[] = [];
  let activeSubscriptions = 0;
  try {
    store.upsert({
      id: "phone",
      label: "Phone",
      provider: "fake-vm",
      config: { serial: "A", adbPort: server.port },
      capabilities: {},
    });
    for (const deactivate of ["remove", "dismiss"] as const) {
      const id = deactivate === "remove"
        ? programs.create("local", "Build")
        : programs.ensureAuto("local", "project");
      const scope = { kind: "program", id } as const;
      store.grant(scope, "phone");
      await Promise.resolve();
      const before = store.grants();
      const snapshot = feature.snapshot();
      let authorizationChanges = 0, frames = 0;
      const stopAuthorization = feature.listenAuthorization(() =>
        authorizationChanges++
      );
      const stopFrames = feature.listen(() => frames++);
      const path = root + "/" + deactivate;
      const proxy = await createAdbBrokerProxy({
        socketPath: path,
        resolveAllowedDevices: () =>
          feature.targetsForScope(scope).map((target) => ({
            serial: String(target.config.serial),
            adbPort: Number(target.config.adbPort),
          })),
        subscribeGrants(changed) {
          activeSubscriptions++;
          const stop = feature.listenAuthorization(changed);
          return () => {
            activeSubscriptions--;
            stop();
          };
        },
      });
      proxies.push(proxy);
      const idle = await Deno.connect({ transport: "unix", path });
      clients.push(idle);
      await writeAdbBytes(idle, encodeAdbFrame("host:transport:A"));
      assertEquals(
        new TextDecoder().decode(await readAdbBytes(idle, 4)),
        "OKAY",
      );
      await writeAdbBytes(idle, encodeAdbFrame("shell:idle"));
      assertEquals(
        new TextDecoder().decode(await readAdbBytes(idle, 4)),
        "OKAY",
      );
      const forward = await Deno.connect({ transport: "unix", path });
      clients.push(forward);
      await writeAdbBytes(
        forward,
        encodeAdbFrame("host-serial:A:forward:tcp:0;tcp:7"),
      );
      assertEquals(
        new TextDecoder().decode(await readAdbBytes(forward, 8)),
        "OKAYOKAY",
      );
      const port = Number(await readAdbFrame(forward));
      const stream = await Deno.connect({ hostname: "127.0.0.1", port });
      clients.push(stream);
      await writeAdbBytes(stream, new Uint8Array([42]));
      assertEquals(await readAdbBytes(stream, 1), new Uint8Array([42]));
      programs[deactivate]("local", id);
      assertEquals(feature.targetsForScope(scope), []);
      assertEquals(store.grants(), before);
      assertEquals(await idle.read(new Uint8Array(1)), null);
      assertEquals(await stream.read(new Uint8Array(1)), null);
      await assertRejects(() => Deno.connect({ hostname: "127.0.0.1", port }));
      assertEquals(feature.snapshot(), snapshot);
      assertEquals(frames, 0);
      assertEquals(authorizationChanges, 1);
      stopAuthorization();
      store.revoke(scope, "phone");
      assertEquals(authorizationChanges, 1);
      stopFrames();
      await proxy.close(); // Same authorization unsubscribe owned by composition's lease.
      assertEquals(activeSubscriptions, 0);
    }
    let changes = 0, hookStops = 0;
    let scopeChanged = () => {};
    const stop = feature.listenAuthorization(() => changes++);
    const stopHooks = feature.addHooks({
      listenScopeChanges(changed) {
        scopeChanged = changed;
        return () => hookStops++;
      },
    });
    const before = changes;
    scopeChanged();
    assertEquals(changes, before + 1);
    stopHooks();
    stopHooks();
    assertEquals(hookStops, 1);
    const after = changes;
    stop();
    store.grant({ kind: "other", id: "other" }, "phone");
    store.revoke({ kind: "other", id: "other" }, "phone");
    assertEquals(changes, after);
    let revocations = 0;
    feature.listenAuthorization(() => revocations++);
    store.grant({ kind: "other", id: "other" }, "phone");
    store.revoke({ kind: "other", id: "other" }, "phone");
    assertEquals(revocations, 2);
    feature.close();
    assertEquals(scopeStops, 1);
    programs.create("local", "After close");
    store.grant({ kind: "other", id: "other" }, "phone");
    assertEquals(revocations, 2);
  } finally {
    clients.forEach(closeFake);
    await Promise.all(proxies.map((proxy) => proxy.close()));
    feature.close();
    await server.close();
    await db.close();
    await Deno.remove(root, { recursive: true });
  }
});

test("authorization close joins every synchronous scope/store unsubscribe even if one fails", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db);
  const listen = store.listen.bind(store);
  let storeStops = 0, scopeStops = 0, otherStops = 0;
  store.listen = (changed) => {
    const stop = listen(changed);
    return () => {
      storeStops++;
      stop();
    };
  };
  const hook = {
    listenScopeChanges: (_changed: () => void) => () => {
      scopeStops++;
      throw new Error("fixture unsubscribe failure");
    },
  };
  const feature = new TargetsFeature(store, [], hook);
  try {
    const stop = feature.addHooks(hook);
    assertEquals(feature.addHooks(hook), stop);
    feature.addHooks({
      listenScopeChanges: () => () => {
        otherStops++;
      },
    });
    assertThrows(() => feature.close(), AggregateError);
    assertEquals([scopeStops, otherStops, storeStops], [1, 1, 1]);
    feature.close();
    stop();
    assertEquals([scopeStops, otherStops, storeStops], [1, 1, 1]);
  } finally {
    feature.close();
    await db.close();
  }
});

test("target validation helpers enforce strict IDs, scopes, capability flags, security diffs, and provider intersection", () => {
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

  // Intersecting capabilities with provider implementations drops unsupported flags.
  const execOnly = fakeProvider("exec-only");
  assertEquals(
    intersectProviderCapabilities(
      {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true, revert: true, delete: true },
      },
      execOnly,
    ),
    {},
  );
  const startAndSnap = fakeProvider("start-snap", {
    start: true,
    snapshots: true,
  });
  assertEquals(
    intersectProviderCapabilities(
      {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: false, revert: true },
      },
      startAndSnap,
    ),
    {
      lifecycle: { start: true },
      snapshots: { list: true, revert: true },
    },
  );

  // diffTargetSecurityFields detects every security-relevant field and ignores benign metadata.
  assertEquals([...TARGET_SECURITY_FIELDS], [
    "host",
    "sshUser",
    "sshKeyPath",
    "knownHosts",
    "workspace",
    "uri",
    "domain",
  ]);
  assertEquals(
    diffTargetSecurityFields(
      { host: "10.0.0.1", workspace: "/work", note: "old" },
      { host: "10.0.0.1", workspace: "/work", note: "new" },
    ),
    [],
  );
  assertEquals(
    diffTargetSecurityFields(
      {
        host: "10.0.0.1",
        sshUser: "tester",
        sshKeyPath: "/k1",
        knownHosts: "/kh1",
        workspace: "/w1",
        uri: "qemu:///session",
        domain: "vm-a",
      },
      {
        host: "10.0.0.2",
        sshUser: "admin",
        sshKeyPath: "/k2",
        knownHosts: "/kh2",
        workspace: "/w2",
        uri: "qemu:///system",
        domain: "vm-b",
      },
    ),
    [
      "host",
      "sshUser",
      "sshKeyPath",
      "knownHosts",
      "workspace",
      "uri",
      "domain",
    ],
  );

  const parsed = parseTargetSummaryReceipt({
    id: "vm-1",
    label: "Build VM",
    provider: "fake-vm",
    config: { workspace: "/work" },
    capabilities: { lifecycle: { start: true } },
    revision: 2,
    createdAt: 100,
    updatedAt: 200,
  });
  assertEquals(parsed.id, "vm-1");
  assertThrows(() => parseTargetSummaryReceipt({ id: "UPPER" }));
});

test("TargetsFeature RPCs handle live upsert, provider-change rejection, addHooks multi-listener, onEdit, and scope liveness", async () => {
  const db = new OtkDb(await fixture(), [
    computeTargetsMigrations,
    programsMigrations,
  ], {
    busyms: 5000,
  });
  const revoked: string[] = [];
  const removed: string[] = [];
  const editsA: Array<{ id: string; fields: readonly string[] }> = [];
  const editsB: Array<{ id: string; fields: readonly string[] }> = [];
  const activePrograms = new Set(["prog-1"]);
  const store = new ComputeTargetsStore(db);
  const programs = new ProgramStore(db, undefined, store);
  const feature = new TargetsFeature(
    store,
    [
      fakeProvider("fake-vm", { start: true }),
      fakeProvider("exec-only"),
    ],
    {
      onRevoke(scope, targetID) {
        revoked.push(`${scope.kind}:${scope.id}:${targetID}`);
      },
      onRemove(targetID) {
        removed.push(targetID);
      },
      scopeActive(scope) {
        return scope.kind !== "program" || activePrograms.has(scope.id);
      },
    },
  );
  const removeHookA = feature.addHooks({
    onEdit(id, fields) {
      editsA.push({ id, fields: [...fields] });
    },
  });
  const removeHookB = feature.addHooks({
    onEdit(id, fields) {
      editsB.push({ id, fields: [...fields] });
    },
    onRevoke(scope, targetID) {
      revoked.push(`b:${scope.kind}:${scope.id}:${targetID}`);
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
      config: { workspace: "/home/tester/work", host: "10.0.0.10" },
      capabilities: {
        lifecycle: { start: true, stop: true },
        snapshots: { list: true, create: true },
      },
    }) as {
      revision: number;
      target: {
        revision: number;
        config: Record<string, unknown>;
        capabilities: Record<string, unknown>;
      };
    };
    assertEquals(upserted.target.revision, 1);
    // Initial create is not an edit.
    assertEquals(editsA, []);
    assertEquals(editsB, []);
    // Provider only implements `start`; `stop` and `snapshots` must be stripped.
    assertEquals(upserted.target.capabilities, { lifecycle: { start: true } });
    assertEquals(store.get("vm-1")?.capabilities, {
      lifecycle: { start: true },
    });

    // Reject changing provider kind for an existing target ID.
    await assertRejects(
      () =>
        rpc.dispatch("targets.upsert", {
          id: "vm-1",
          label: "Build VM",
          provider: "exec-only",
          config: { workspace: "/home/tester/work" },
        }),
      Error,
      "Cannot change provider",
    );
    assertEquals(store.get("vm-1")?.provider, "fake-vm");

    // Non-security edit notifies both hook listeners with empty changedSecurityFields.
    await rpc.dispatch("targets.upsert", {
      id: "vm-1",
      label: "Renamed VM",
      provider: "fake-vm",
      config: { workspace: "/home/tester/work", host: "10.0.0.10" },
      capabilities: { lifecycle: { start: true } },
    });
    assertEquals(editsA, [{ id: "vm-1", fields: [] }]);
    assertEquals(editsB, [{ id: "vm-1", fields: [] }]);

    // Unsubscribing hook A stops future deliveries to A while B still receives them.
    removeHookA();
    await rpc.dispatch("targets.upsert", {
      id: "vm-1",
      label: "Renamed VM",
      provider: "fake-vm",
      config: { workspace: "/home/tester/work2", host: "10.0.0.11" },
      capabilities: { lifecycle: { start: true } },
    });
    assertEquals(editsA.length, 1);
    assertEquals(editsB, [
      { id: "vm-1", fields: [] },
      { id: "vm-1", fields: ["host", "workspace"] },
    ]);

    const scope = { kind: "program", id: "prog-1" } as const;
    await rpc.dispatch("targets.grant", { scope, targetID: "vm-1" });
    assertEquals(feature.isGrantedLive(scope, "vm-1"), true);
    assertEquals(feature.targetsForScope(scope).map((t) => t.id), ["vm-1"]);

    activePrograms.delete("prog-1");
    assertEquals(feature.isGrantedLive(scope, "vm-1"), false);
    assertEquals(feature.targetsForScope(scope), []);
    activePrograms.add("prog-1");

    await rpc.dispatch("targets.revoke", { scope, targetID: "vm-1" });
    assertEquals(revoked, [
      "program:prog-1:vm-1",
      "b:program:prog-1:vm-1",
    ]);
    assertEquals(feature.isGrantedLive(scope, "vm-1"), false);
    removeHookB();

    // Deleting a program revokes its grants via revokeAllForScope and fires onRevoke.
    const realProgID = programs.create("local", "Ephemeral");
    activePrograms.add(realProgID);
    const realProgScope = { kind: "program", id: realProgID } as const;
    await rpc.dispatch("targets.grant", {
      scope: realProgScope,
      targetID: "vm-1",
    });
    assertEquals(feature.isGrantedLive(realProgScope, "vm-1"), true);
    programs.remove("local", realProgID);
    await Promise.resolve();
    assertEquals(store.grantsForScope(realProgScope), []);
    assertEquals(revoked, [
      "program:prog-1:vm-1",
      "b:program:prog-1:vm-1",
      `program:${realProgID}:vm-1`,
    ]);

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
    await db.close();
  }
});

test("targets.discover filters preset IDs and exposes only provider public config and capabilities", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const provider = fakeProvider("fake-vm", { start: true });
  const signal = new AbortController().signal;
  let seenExistingIDs: string[] = [];
  const preset = {
    id: "vm-1",
    label: "Build VM",
    detail: "running",
    mode: "static" as const,
    config: { workspace: "/work", privateKey: "secret" },
    capabilities: { lifecycle: { start: true, stop: true } },
  };
  const store = new ComputeTargetsStore(db);
  store.upsert({
    id: "existing-host",
    label: "Existing Host",
    provider: "manual",
    mode: "static",
    config: { workspace: "/srv/existing", apiTokenRef: "env:SECRET_REF" },
    capabilities: {},
  });
  const feature = new TargetsFeature(store, [
    {
      ...provider,
      stop: () => Promise.resolve(),
      discover(options) {
        assertEquals(options?.signal, signal);
        seenExistingIDs = (options?.existingTargets ?? []).map((t) => t.id);
        return Promise.resolve([
          preset,
          { ...preset, id: "f-12345678" },
          { ...preset, id: "Invalid" },
        ]);
      },
    },
    fakeProvider("manual"),
  ]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  try {
    assertEquals(
      await rpc.dispatch(
        "targets.discover",
        { provider: "fake-vm" },
        undefined,
        { signal },
      ),
      {
        provider: "fake-vm",
        presets: [{
          ...preset,
          config: { workspace: "/work" },
          capabilities: { lifecycle: { start: true } },
        }],
      },
    );
    assertEquals(seenExistingIDs, ["existing-host"]);
    assertEquals(
      await rpc.dispatch("targets.discover", { provider: "manual" }),
      {
        provider: "manual",
        presets: [],
      },
    );
    await assertRejects(
      () => rpc.dispatch("targets.discover", { provider: "unknown" }),
      Error,
      "Unknown target provider",
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("create-only upsert rejects a competing creation during provider validation", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db);
  const validated = Promise.withResolvers<void>();
  const enteredValidation = Promise.withResolvers<void>();
  const provider = fakeProvider();
  const feature = new TargetsFeature(store, [{
    ...provider,
    async validateConfig(config) {
      if (config.workspace === "/preset") {
        enteredValidation.resolve();
        await validated.promise;
      }
      return await provider.validateConfig(config);
    },
  }]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  const original = {
    id: "vm-1",
    provider: provider.kind,
    label: "Original VM",
    config: { workspace: "/original" },
  };
  const preset = {
    ...original,
    label: "Preset VM",
    createOnly: true,
    config: { workspace: "/preset" },
  };
  try {
    const conflict = assertRejects(
      () => rpc.dispatch("targets.upsert", preset),
      OperationFailure,
    );
    await enteredValidation.promise;
    await rpc.dispatch("targets.upsert", original);
    const existing = store.get(original.id);
    validated.resolve();
    const failure = await conflict;
    assertEquals(failure.outcome, "rejected");
    assertEquals(failure.code, "targets.exists");
    assertEquals(store.get(original.id), existing);
    await assertRejects(
      () => rpc.dispatch("targets.upsert", preset),
      OperationFailure,
    );
    await rpc.dispatch("targets.upsert", { ...original, label: "Updated VM" });
    assertEquals(store.get(original.id)?.label, "Updated VM");
  } finally {
    validated.resolve();
    feature.close();
    await db.close();
  }
});

test("targets.list and snapshot() never consume pending grant revocation diffs or suppress frame notifications", async () => {
  const db = new OtkDb(await fixture(), [
    computeTargetsMigrations,
    programsMigrations,
  ], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db);
  const programs = new ProgramStore(db, undefined, store);
  const revoked: string[] = [];
  const frames: ServerFrame[] = [];
  const feature = new TargetsFeature(store, [fakeProvider("fake-vm")]);
  feature.addHooks({
    onRevoke(scope, targetID) {
      revoked.push(`${scope.kind}:${scope.id}:${targetID}`);
    },
  });
  const unlisten = feature.listen((frame) => frames.push(frame));
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  try {
    const progID = programs.create("local", "Build");
    const scope = { kind: "program", id: progID } as const;
    await rpc.dispatch("targets.upsert", {
      id: "vm-1",
      label: "VM 1",
      provider: "fake-vm",
      config: { workspace: "/work" },
    });
    await rpc.dispatch("targets.grant", { scope, targetID: "vm-1" });
    const framesBefore = frames.length;
    const revBefore = feature.snapshot().revision;

    // Trigger external store revocation (queues microtask #publish()).
    programs.remove("local", progID);

    // Call read paths synchronously BEFORE the queued microtask runs.
    const listed = await rpc.dispatch("targets.list", {}) as {
      revision: number;
      grants: unknown[];
    };
    const snap = feature.snapshot();
    assertEquals(listed.grants, []);
    assertEquals(snap.grants, []);

    // Wait for queued microtask(s) to flush.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Pending revocation MUST still have fired AND frame listener MUST have been notified.
    assertEquals(revoked, [`program:${progID}:vm-1`]);
    assert(frames.length > framesBefore);
    assert(feature.snapshot().revision > revBefore);
  } finally {
    unlisten();
    feature.close();
    await db.close();
  }
});

test("targets.upsert request recovery replays the exact upserted target rather than targets[0]", async () => {
  const db = new OtkDb(await fixture(), [
    computeTargetsMigrations,
    requestsMigrations,
  ], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db);
  const feature = new TargetsFeature(store, [
    fakeProvider("fake-vm", { start: true }),
  ]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  const receipts = new Requests(db);
  const makeCoordinator = () =>
    new RequestCoordinator({
      registry: rpc,
      receipts,
      policy: cfg().requests,
    });
  let coordinator = makeCoordinator();
  await coordinator.start();
  const clientID = crypto.randomUUID();
  const windowID = coordinator.window().id;
  async function runUpsert(id: string, label: string) {
    const ref = {
      id: crypto.randomUUID(),
      clientID,
      key: crypto.randomUUID(),
      window: windowID,
    };
    const events: RequestEvent[] = [];
    const recipient = {
      send: (event: RequestEvent) => events.push(event),
      lease: {
        id: "targets-replay",
        signal: new AbortController().signal,
        defer() {},
      },
    };
    await coordinator.accept("local", {
      t: "request",
      ref,
      method: "targets.upsert",
      params: {
        id,
        label,
        provider: "fake-vm",
        config: { workspace: `/work/${id}` },
        capabilities: { lifecycle: { start: true } },
      },
    }, recipient);
    await coordinator.idle();
    const result = events.at(-1);
    assert(result?.t === "request.result" && result.outcome.ok);
    return { ref, result: result.outcome.result };
  }
  try {
    const alpha = await runUpsert("alpha", "Alpha VM");
    const beta = await runUpsert("beta", "Beta VM");

    // Restart coordinator and replay beta's receipt.
    await coordinator.stop();
    coordinator = makeCoordinator();
    await coordinator.start();

    const replayEvents: RequestEvent[] = [];
    await coordinator.accept("local", {
      t: "request.resume",
      items: [{
        ref: { ...beta.ref, id: crypto.randomUUID() },
        after: 0,
      }],
    }, {
      send: (event: RequestEvent) => replayEvents.push(event),
      lease: {
        id: "targets-replay-2",
        signal: new AbortController().signal,
        defer() {},
      },
    });
    await coordinator.idle();
    const replay = replayEvents.at(-1);
    assert(replay?.t === "request.result" && replay.outcome.ok);
    const recovered = replay.outcome.result as {
      revision: number;
      target: { id: string; label: string };
    };
    assertEquals(recovered.target.id, "beta");
    assertEquals(recovered.target.label, "Beta VM");
    assertEquals(recovered, beta.result);
    assert(
      recovered.target.id !==
        (alpha.result as { target: { id: string } }).target.id,
    );
  } finally {
    await coordinator.stop();
    feature.close();
    await db.close();
  }
});

test("TargetsFeature publishes provider descriptors, enforces allowlist publicConfig, and supports static/pool modes", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db);
  // Seed a Slice 1 row directly without mode metadata and with an internal key.
  store.upsert({
    id: "legacy-row",
    label: "Legacy Target",
    provider: "unregistered-provider",
    config: { workspace: "/work", secretToken: "must-never-leak" },
    capabilities: {},
  });

  const feature = new TargetsFeature(store, [
    fakeProvider("pool-vm", {
      start: true,
      modes: ["static", "pool"],
      publicKeys: ["workspace", "host"],
    }),
    fakeProvider("static-only", {
      modes: ["static"],
      publicKeys: ["workspace"],
    }),
  ]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  try {
    const snap = feature.snapshot();
    assertEquals(
      snap.providers?.map((p) => p.kind),
      ["pool-vm", "static-only"],
    );
    // Unregistered provider rows fail closed (empty public config) and default mode to "static".
    const legacySummary = snap.targets.find((t) => t.id === "legacy-row");
    assertEquals(legacySummary?.mode, "static");
    assertEquals(legacySummary?.config, {});

    // Unsupported mode is rejected.
    await assertRejects(
      () =>
        rpc.dispatch("targets.upsert", {
          id: "bad-pool",
          label: "Bad Pool",
          provider: "static-only",
          mode: "pool",
          config: { workspace: "/work" },
        }),
      Error,
      'does not support mode "pool"',
    );

    // Invalid mode value is rejected.
    await assertRejects(
      () =>
        rpc.dispatch("targets.upsert", {
          id: "bad-mode",
          label: "Bad Mode",
          provider: "pool-vm",
          mode: "ephemeral",
          config: { workspace: "/work" },
        }),
      Error,
      'Target mode must be "static" or "pool"',
    );

    // Pool mode persists cleanly, strips internal/non-public keys on wire, and preserves clean config in TargetRecord.
    const upserted = await rpc.dispatch("targets.upsert", {
      id: "build-pool",
      label: "Build Pool",
      provider: "pool-vm",
      mode: "pool",
      config: {
        workspace: "/home/tester/work",
        host: "10.0.0.2",
        internalTokenRef: "hidden-internal-key",
      },
      capabilities: { lifecycle: { start: true } },
    }) as {
      revision: number;
      target: {
        id: string;
        mode?: string;
        config: Record<string, unknown>;
      };
    };
    assertEquals(upserted.target.mode, "pool");
    assertEquals(upserted.target.config, {
      workspace: "/home/tester/work",
      host: "10.0.0.2",
    });
    assertEquals("internalTokenRef" in upserted.target.config, false);
    assertEquals("__otkMode" in upserted.target.config, false);

    // TargetRecord retains internal config needed by provider while keeping __otkMode out of provider config.
    const record = feature.getTarget("build-pool");
    assertEquals(record?.mode, "pool");
    assertEquals(record?.config, {
      workspace: "/home/tester/work",
      host: "10.0.0.2",
      internalTokenRef: "hidden-internal-key",
    });

    // targets.list includes providers and allowlist-projected targets.
    const listed = await rpc.dispatch("targets.list", {}) as {
      providers?: { kind: string }[];
      targets: { id: string; mode?: string; config: Record<string, unknown> }[];
    };
    assertEquals(
      listed.providers?.map((p) => p.kind),
      ["pool-vm", "static-only"],
    );
    const poolSummary = listed.targets.find((t) => t.id === "build-pool");
    assertEquals(poolSummary?.mode, "pool");
    assertEquals(poolSummary?.config, {
      workspace: "/home/tester/work",
      host: "10.0.0.2",
    });
  } finally {
    feature.close();
    await db.close();
  }
});

interface StatefulPoolBackend {
  readonly live: Map<
    string,
    {
      readonly instanceID: string;
      readonly installID: string;
      readonly externalRef: string;
      readonly destroyMeta: Record<string, unknown>;
      readonly workspace: string;
    }
  >;
  forkCalls: number;
  destroyCalls: { externalRef: string; destroyMeta: Record<string, unknown> }[];
  failNextDestroy: boolean;
  onForkStart?: () => Promise<void> | void;
  onDestroyStart?: () => Promise<void> | void;
}

function createStatefulPoolProvider(
  kind = "fake-pool",
): { provider: TargetProvider; backend: StatefulPoolBackend } {
  let seq = 0;
  const backend: StatefulPoolBackend = {
    live: new Map(),
    forkCalls: 0,
    destroyCalls: [],
    failNextDestroy: false,
  };
  const base = fakeProvider(kind, {
    start: true,
    stop: true,
    modes: ["static", "pool"],
    publicKeys: [
      "workspace",
      "maxInstances",
      "maxInstancesPerScope",
      "defaultTtlHours",
      "maxTtlHours",
    ],
  });
  const provider: TargetProvider = {
    ...base,
    pool: {
      async fork(pool, input) {
        backend.forkCalls++;
        await backend.onForkStart?.();
        const externalRef = `ext-${++seq}`;
        const workspace = `/home/tester/forks/${input.instanceID}`;
        const destroyMeta = {
          provider: kind,
          poolID: pool.id,
          instanceID: input.instanceID,
          installID: input.installID,
          externalRef,
        };
        backend.live.set(externalRef, {
          instanceID: input.instanceID,
          installID: input.installID,
          externalRef,
          destroyMeta,
          workspace,
        });
        return {
          externalRef,
          config: { workspace, externalRef },
          destroyMeta,
        };
      },
      async destroy(destroyMeta, externalRef) {
        await backend.onDestroyStart?.();
        backend.destroyCalls.push({
          externalRef,
          destroyMeta: { ...destroyMeta },
        });
        if (backend.failNextDestroy) {
          backend.failNextDestroy = false;
          throw new Error("transient provider destroy outage");
        }
        backend.live.delete(externalRef);
      },
      listManaged(_pool, installID): Promise<readonly TargetManagedInstance[]> {
        const items: TargetManagedInstance[] = [];
        for (const entry of backend.live.values()) {
          if (entry.installID === installID) {
            items.push({
              instanceID: entry.instanceID,
              externalRef: entry.externalRef,
              destroyMeta: entry.destroyMeta,
            });
          }
        }
        return Promise.resolve(items);
      },
    },
  };
  return { provider, backend };
}

test("Target pools enforce reserved f- namespace, ON DELETE RESTRICT, mode lock, caps, TTL clamping, mid-fork revoke, single-flight destroy, and orphan/TTL reaper", async () => {
  // Static IDs can NEVER collide with server-generated fork IDs.
  assertThrows(() => validateTargetID("f-12345678"));
  const sampleForkID = generateForkID();
  assertThrows(() => validateTargetID(sampleForkID));
  assertEquals(validateForkID(sampleForkID), sampleForkID);

  let now = 1_000_000;
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db, () => now);
  const { provider, backend } = createStatefulPoolProvider("fake-pool");
  const feature = new TargetsFeature(store, [provider]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  const reaper = new TargetReaper(feature, {
    clock: () => now,
    intervalMs: 0,
    onError: () => {},
  });

  try {
    await rpc.dispatch("targets.upsert", {
      id: "dev-pool",
      label: "Dev Pool",
      provider: "fake-pool",
      mode: "pool",
      config: {
        workspace: "/home/tester/base",
        maxInstances: 2,
        maxInstancesPerScope: 1,
        defaultTtlHours: 2,
        maxTtlHours: 4,
      },
      capabilities: { lifecycle: { start: true, stop: true } },
    });

    const scopeA = { kind: "program", id: "prog-a" } as const;
    const scopeB = { kind: "program", id: "prog-b" } as const;
    const scopeC = { kind: "other", id: "other" } as const;
    await rpc.dispatch("targets.grant", {
      scope: scopeA,
      targetID: "dev-pool",
    });
    await rpc.dispatch("targets.grant", {
      scope: scopeB,
      targetID: "dev-pool",
    });
    await rpc.dispatch("targets.grant", {
      scope: scopeC,
      targetID: "dev-pool",
    });

    // Fork 1: requested ttlHours=99 clamps to pool's maxTtlHours=4.
    const fork1 = await feature.forkFromPool(scopeA, "dev-pool", {
      name: "Scope A Fork",
      ttlHours: 99,
    });
    assertEquals(fork1.fork.state, "ready");
    assertEquals(fork1.fork.ttlExpiresAt, now + 4 * 3_600_000);
    assertEquals(backend.live.size, 1);

    // Scope A cannot exceed maxInstancesPerScope=1.
    await assertRejects(
      () => feature.forkFromPool(scopeA, "dev-pool"),
      Error,
      "Scope instance limit",
    );

    // Pool removal is refused cleanly while forks exist (ON DELETE RESTRICT + explicit message).
    await assertRejects(
      () => rpc.dispatch("targets.remove", { id: "dev-pool" }),
      Error,
      "destroy active forks first",
    );

    // Toggling mode on Edit is refused while forks exist.
    await assertRejects(
      () =>
        rpc.dispatch("targets.upsert", {
          id: "dev-pool",
          label: "Dev Pool",
          provider: "fake-pool",
          mode: "static",
          config: { workspace: "/home/tester/base" },
        }),
      Error,
      "Cannot change mode",
    );

    // Fork 2 for scope B uses defaultTtlHours=2.
    const fork2 = await feature.forkFromPool(scopeB, "dev-pool");
    assertEquals(fork2.fork.ttlExpiresAt, now + 2 * 3_600_000);
    assertEquals(backend.live.size, 2);

    // Scope C hits pool maxInstances=2.
    await assertRejects(
      () => feature.forkFromPool(scopeC, "dev-pool"),
      Error,
      "Pool instance limit",
    );

    // Transient destroy failure keeps DB row in `failed` (NEVER deletes row until verified!).
    backend.failNextDestroy = true;
    await assertRejects(
      () => rpc.dispatch("targets.fork.destroy", { id: fork1.fork.id }),
      Error,
      "transient provider destroy outage",
    );
    assertEquals(store.getFork(fork1.fork.id)?.state, "failed");

    // Operator RPC targets.fork.destroy retries cleanly and deletes DB row after verified destroy.
    await rpc.dispatch("targets.fork.destroy", { id: fork1.fork.id });
    assertEquals(store.getFork(fork1.fork.id), undefined);
    assertEquals(backend.live.size, 1);

    // Single-flight destroy: two concurrent destroys invoke provider.pool.destroy EXACTLY ONCE.
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    backend.onDestroyStart = async () => {
      started.resolve();
      await gate.promise;
    };
    const destroysBefore = backend.destroyCalls.length;
    const d1 = feature.destroyFork(fork2.fork.id);
    await started.promise;
    const d2 = feature.destroyFork(fork2.fork.id);
    gate.resolve();
    const [r1, r2] = await Promise.all([d1, d2]);
    backend.onDestroyStart = undefined;
    assertEquals(r1.destroyed, true);
    assertEquals(r2.destroyed, true);
    assertEquals(backend.destroyCalls.length - destroysBefore, 1);
    assertEquals(store.getFork(fork2.fork.id), undefined);
    assertEquals(backend.live.size, 0);

    // Revoke mid-fork immediately destroys the newly created resource!
    backend.onForkStart = () => {
      store.revoke(scopeA, "dev-pool");
    };
    await assertRejects(
      () => feature.forkFromPool(scopeA, "dev-pool"),
      Error,
      "Target not found",
    );
    backend.onForkStart = undefined;
    assertEquals(backend.live.size, 0);
    assertEquals(store.listForks(), []);

    // Re-grant scope A and create a fork to test TTL reaper with injectable clock.
    await rpc.dispatch("targets.grant", {
      scope: scopeA,
      targetID: "dev-pool",
    });
    const forkTtl = await feature.forkFromPool(scopeA, "dev-pool", {
      ttlHours: 1,
    });
    assertEquals(backend.live.size, 1);

    // Before expiry: reaper leaves fork untouched.
    now += 30 * 60_000;
    const beforeReport = await reaper.reconcile();
    assertEquals(beforeReport.expiredDestroyed, 0);
    assertEquals(store.getFork(forkTtl.fork.id)?.state, "ready");

    // Past expiry: reaper destroys fork and removes DB row.
    now += 31 * 60_000;
    const afterReport = await reaper.reconcile();
    assertEquals(afterReport.expiredDestroyed, 1);
    assertEquals(store.getFork(forkTtl.fork.id), undefined);
    assertEquals(backend.live.size, 0);

    // Startup reconciliation cleans up:
    // (a) stuck `creating` row WITH provider-side resource,
    // (b) stuck `creating` row WITHOUT provider-side resource,
    // (c) DB-less provider orphan tagged with our installID!
    const installID = store.installation();
    store.reserveForkIntent({
      id: "f-aaaaaaaaaaaa",
      poolID: "dev-pool",
      provider: "fake-pool",
      ownerScope: scopeA,
      label: "Stuck With Resource",
      ttlExpiresAt: now + 3_600_000,
      maxPoolInstances: 4,
      maxScopeInstances: 4,
    });
    backend.live.set("ext-stuck", {
      instanceID: "f-aaaaaaaaaaaa",
      installID,
      externalRef: "ext-stuck",
      destroyMeta: { provider: "fake-pool", externalRef: "ext-stuck" },
      workspace: "/home/tester/forks/f-aaaaaaaaaaaa",
    });
    store.reserveForkIntent({
      id: "f-bbbbbbbbbbbb",
      poolID: "dev-pool",
      provider: "fake-pool",
      ownerScope: scopeB,
      label: "Stuck Without Resource",
      ttlExpiresAt: now + 3_600_000,
      maxPoolInstances: 4,
      maxScopeInstances: 4,
    });
    backend.live.set("ext-orphan", {
      instanceID: "f-cccccccccccc",
      installID,
      externalRef: "ext-orphan",
      destroyMeta: { provider: "fake-pool", externalRef: "ext-orphan" },
      workspace: "/home/tester/forks/f-cccccccccccc",
    });

    const startupReport = await reaper.reconcile({ startup: true });
    assertEquals(startupReport.stuckDestroyed, 2);
    assertEquals(startupReport.orphansDestroyed, 1);
    assertEquals(startupReport.errors, 0);
    assertEquals(store.listForks(), []);
    assertEquals(backend.live.size, 0);

    // Now that all forks are destroyed, removing the pool succeeds cleanly!
    await rpc.dispatch("targets.remove", { id: "dev-pool" });
    assertEquals(feature.getTarget("dev-pool"), undefined);
  } finally {
    await reaper.stop();
    feature.close();
    await db.close();
  }
});

test("TargetsFeature.poolCapacity matches reserveForkIntent pool_limit across all active fork states", async () => {
  const now = 1_000_000;
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db, () => now);
  const { provider } = createStatefulPoolProvider("fake-pool");
  const feature = new TargetsFeature(store, [provider]);

  try {
    const scope = { kind: "program", id: "prog-cap" } as const;
    store.upsert({
      id: "cap-pool",
      label: "Cap Pool",
      provider: "fake-pool",
      mode: "pool",
      config: { workspace: "/home/tester/work", maxInstances: 3 },
      capabilities: {},
    });
    store.upsert({
      id: "default-pool",
      label: "Default Pool",
      provider: "fake-pool",
      mode: "pool",
      config: { workspace: "/home/tester/work" },
      capabilities: {},
    });
    store.grant(scope, "cap-pool");

    const pool = feature.getTarget("cap-pool")!;
    const defaultPool = feature.getTarget("default-pool")!;
    assertEquals(feature.poolCapacity(pool), {
      active: 0,
      max: 3,
      available: 3,
    });
    assertEquals(feature.poolCapacity(defaultPool), {
      active: 0,
      max: 4,
      available: 4,
    });

    // 1. creating -> counts as active.
    const r1 = store.reserveForkIntent({
      id: "f-000000000001",
      poolID: "cap-pool",
      provider: "fake-pool",
      ownerScope: scope,
      label: "Creating Fork",
      ttlExpiresAt: now + 3_600_000,
      maxPoolInstances: 3,
      maxScopeInstances: 3,
    });
    assertEquals(r1.ok, true);
    assertEquals(feature.poolCapacity(pool), {
      active: 1,
      max: 3,
      available: 2,
    });

    // 2. ready -> still counts as active.
    store.markForkReady(
      "f-000000000001",
      "manual-ext-1",
      { workspace: "/home/tester/forks/f-000000000001" },
      { provider: "fake-pool" },
    );
    assertEquals(feature.poolCapacity(pool), {
      active: 1,
      max: 3,
      available: 2,
    });

    // 3. failed -> still counts toward pool_limit until deleted.
    const r2 = store.reserveForkIntent({
      id: "f-000000000002",
      poolID: "cap-pool",
      provider: "fake-pool",
      ownerScope: scope,
      label: "Failed Fork",
      ttlExpiresAt: now + 3_600_000,
      maxPoolInstances: 3,
      maxScopeInstances: 3,
    });
    assertEquals(r2.ok, true);
    store.markForkFailed("f-000000000002");
    assertEquals(feature.poolCapacity(pool), {
      active: 2,
      max: 3,
      available: 1,
    });

    // 4. destroying -> still counts toward pool_limit until deleted.
    const r3 = store.reserveForkIntent({
      id: "f-000000000003",
      poolID: "cap-pool",
      provider: "fake-pool",
      ownerScope: scope,
      label: "Destroying Fork",
      ttlExpiresAt: now + 3_600_000,
      maxPoolInstances: 3,
      maxScopeInstances: 3,
    });
    assertEquals(r3.ok, true);
    store.compareAndSetDestroying("f-000000000003");
    assertEquals(feature.poolCapacity(pool), {
      active: 3,
      max: 3,
      available: 0,
    });

    // available === 0 matches 429 pool_limit 1:1.
    const limitErr = await assertRejects(
      () => feature.forkFromPool(scope, "cap-pool"),
      Error,
      "Pool instance limit (3) reached",
    );
    assertEquals((limitErr as { status?: number }).status, 429);
    assertEquals((limitErr as { code?: string }).code, "pool_limit");

    // Lowering maxInstances below active clamps available to 0 (never negative).
    assertEquals(
      feature.poolCapacity({
        ...pool,
        config: { ...pool.config, maxInstances: 1 },
      }),
      { active: 3, max: 1, available: 0 },
    );

    // Deleting a destroyed row frees a slot and lets forkFromPool succeed again.
    store.deleteForkRecord("f-000000000003");
    assertEquals(feature.poolCapacity(pool), {
      active: 2,
      max: 3,
      available: 1,
    });
    const forked = await feature.forkFromPool(scope, "cap-pool", {
      name: "Recovered Slot",
    });
    assertEquals(forked.fork.state, "ready");
    assertEquals(feature.poolCapacity(pool), {
      active: 3,
      max: 3,
      available: 0,
    });
  } finally {
    feature.close();
    await db.close();
  }
});

test("TargetsFeature preserves secret fields on edit, supports DigitalOcean maxInstances 8 -> 16, and never leaks secrets on wire", async () => {
  const db = new OtkDb(await fixture(), [computeTargetsMigrations], {
    busyms: 5000,
  });
  const store = new ComputeTargetsStore(db);
  const doProvider = createDigitalOceanProvider();

  // Direct unit checks of preserveExistingSecretFields and stripSecretConfigFields.
  assertEquals(
    preserveExistingSecretFields(
      { maxInstances: 16 },
      { apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN", maxInstances: 8 },
      doProvider.descriptor,
    ),
    { maxInstances: 16, apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN" },
  );
  assertEquals(
    preserveExistingSecretFields(
      { apiTokenRef: "  ", maxInstances: 16 },
      { apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN", maxInstances: 8 },
      doProvider.descriptor,
    ),
    { maxInstances: 16, apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN" },
  );
  assertEquals(
    preserveExistingSecretFields(
      { apiTokenRef: "file:do-prod", maxInstances: 16 },
      { apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN", maxInstances: 8 },
      doProvider.descriptor,
    ),
    { maxInstances: 16, apiTokenRef: "file:do-prod" },
  );
  assertEquals(
    stripSecretConfigFields(
      {
        apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
        maxInstances: 16,
      },
      doProvider.descriptor,
    ),
    { maxInstances: 16 },
  );

  const feature = new TargetsFeature(store, [doProvider]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  try {
    // Wire descriptor exposes secret: true on apiTokenRef.
    const listedInitial = await rpc.dispatch("targets.list", {}) as {
      providers?: {
        kind: string;
        fields: { key: string; secret?: boolean; required?: boolean }[];
      }[];
    };
    const doDesc = listedInitial.providers?.find((p) =>
      p.kind === "digitalocean"
    );
    const tokenField = doDesc?.fields.find((f) => f.key === "apiTokenRef");
    assertEquals(tokenField?.secret, true);
    assertEquals(tokenField?.required, true);

    // 1. Create DigitalOcean pool with maxInstances: 8 and apiTokenRef.
    const created = await rpc.dispatch("targets.upsert", {
      id: "do-pool",
      label: "DigitalOcean Pool",
      provider: "digitalocean",
      mode: "pool",
      config: {
        apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
        networkType: "public",
        image: "ubuntu-24-04-x64",
        size: "s-8vcpu-16gb",
        region: "sfo3",
        sshKeyIds: "12345678",
        sshUser: "tester",
        workspace: "/home/tester/work",
        sshKeyPath: "/home/user/.ssh/do_ed25519",
        maxInstances: 8,
        maxTtlHours: 4,
      },
      capabilities: { lifecycle: { start: true, stop: true } },
    }) as {
      revision: number;
      target: { id: string; config: Record<string, unknown> };
    };
    assertEquals(created.target.config.maxInstances, 8);
    assertEquals("apiTokenRef" in created.target.config, false);

    // 2. Edit pool omitting apiTokenRef (as the browser does after redaction) and bump maxInstances 8 -> 16.
    const edited = await rpc.dispatch("targets.upsert", {
      id: "do-pool",
      label: "DigitalOcean Pool",
      provider: "digitalocean",
      mode: "pool",
      config: {
        networkType: "public",
        image: "ubuntu-24-04-x64",
        size: "s-8vcpu-16gb",
        region: "sfo3",
        sshKeyIds: "12345678",
        sshUser: "tester",
        workspace: "/home/tester/work",
        sshKeyPath: "/home/user/.ssh/do_ed25519",
        maxInstances: 16,
        maxTtlHours: 4,
      },
      capabilities: { lifecycle: { start: true, stop: true } },
    }) as {
      revision: number;
      target: { id: string; config: Record<string, unknown> };
    };
    assertEquals(edited.target.config.maxInstances, 16);
    assertEquals("apiTokenRef" in edited.target.config, false);

    // Stored record preserved apiTokenRef and updated maxInstances.
    const storedAfterBump = feature.getTarget("do-pool");
    assertEquals(storedAfterBump?.config.maxInstances, 16);
    assertEquals(
      storedAfterBump?.config.apiTokenRef,
      "env:DIGITALOCEAN_ACCESS_TOKEN",
    );

    // 3. Explicit secret rotation replaces apiTokenRef while staying redacted on wire.
    const rotated = await rpc.dispatch("targets.upsert", {
      id: "do-pool",
      label: "DigitalOcean Pool",
      provider: "digitalocean",
      mode: "pool",
      config: {
        apiTokenRef: "file:do-prod",
        networkType: "public",
        image: "ubuntu-24-04-x64",
        size: "s-8vcpu-16gb",
        region: "sfo3",
        sshKeyIds: "12345678",
        sshUser: "tester",
        workspace: "/home/tester/work",
        sshKeyPath: "/home/user/.ssh/do_ed25519",
        maxInstances: 16,
        maxTtlHours: 4,
      },
      capabilities: { lifecycle: { start: true, stop: true } },
    }) as {
      revision: number;
      target: { id: string; config: Record<string, unknown> };
    };
    assertEquals("apiTokenRef" in rotated.target.config, false);
    assertEquals(
      feature.getTarget("do-pool")?.config.apiTokenRef,
      "file:do-prod",
    );
  } finally {
    feature.close();
    await db.close();
  }
});

test("2.392: TargetReaper deduplicates shared listManaged scopes across pools, propagates failures, and runs non-blocking startup reconciliation", async () => {
  const dir = await fixture();
  const db = new OtkDb(dir, [
    computeTargetsMigrations,
    requestsMigrations,
    programsMigrations,
  ], { busyms: 5000 });
  const store = new ComputeTargetsStore(db);
  const now = 5_000_000;
  let listCalls = 0;
  let failList = false;
  let onListStart: (() => void) | undefined;
  let releaseList: (() => void) | undefined;
  const destroyed: string[] = [];

  const base = fakeProvider("shared-pool", {
    start: true,
    stop: true,
    modes: ["pool"],
    publicKeys: ["workspace", "scope"],
  });
  const sharedPoolProvider: TargetProvider = {
    ...base,
    pool: {
      listManagedScopeKey(pool) {
        return typeof pool.config.scope === "string"
          ? pool.config.scope
          : undefined;
      },
      fork(_pool, input) {
        return Promise.resolve({
          externalRef: `ext-${input.instanceID}`,
          config: { host: "127.0.0.1" },
          destroyMeta: { provider: "shared-pool", id: input.instanceID },
        });
      },
      destroy(_meta, externalRef) {
        destroyed.push(externalRef);
        return Promise.resolve();
      },
      async listManaged(_pool, _installID, signal) {
        listCalls++;
        onListStart?.();
        if (releaseList) {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () =>
              reject(new DOMException("Aborted", "AbortError"));
            signal?.addEventListener("abort", onAbort, { once: true });
            const prev = releaseList!;
            releaseList = () => {
              signal?.removeEventListener("abort", onAbort);
              prev();
              resolve();
            };
          });
        }
        if (failList) throw new Error("hypervisor unreachable");
        return [{
          instanceID: "f-orphan000001",
          externalRef: "ext-orphan-1",
          destroyMeta: { provider: "shared-pool", id: "f-orphan000001" },
        }];
      },
    },
  };

  const feature = new TargetsFeature(store, [sharedPoolProvider]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  const reaper = new TargetReaper(feature, {
    clock: () => now,
    intervalMs: 0,
    onError: () => {},
  });

  try {
    for (const id of ["pool-1", "pool-2", "pool-3"]) {
      await rpc.dispatch("targets.upsert", {
        id,
        label: id,
        provider: "shared-pool",
        mode: "pool",
        config: { workspace: "/work", scope: "qemu:///session|/vms/forks" },
        capabilities: { lifecycle: { start: true, stop: true } },
      });
    }
    await rpc.dispatch("targets.upsert", {
      id: "pool-separate",
      label: "Separate",
      provider: "shared-pool",
      mode: "pool",
      config: { workspace: "/work", scope: "qemu:///session|/vms/other" },
      capabilities: { lifecycle: { start: true, stop: true } },
    });

    const groups = groupPoolsByScanScope(
      feature.listPools(),
      (kind) => feature.provider(kind),
    );
    assertEquals(groups.length, 2);
    assertEquals(groups[0].poolIDs, ["pool-1", "pool-2", "pool-3"]);
    assertEquals(groups[1].poolIDs, ["pool-separate"]);

    // One reconcile pass scans the shared scope once (plus the separate scope once = 2 total, not 4).
    const report = await reaper.reconcile();
    assertEquals(listCalls, 2);
    assertEquals(report.orphansDestroyed, 2);
    assertEquals(destroyed.length, 2);

    // When a shared scope scan fails, stuck creating intents on ALL pools in that scope are spared.
    store.reserveForkIntent({
      id: "f-stuck0000001",
      poolID: "pool-2",
      provider: "shared-pool",
      ownerScope: { kind: "program", id: "prog-a" },
      label: "Stuck on pool-2",
      ttlExpiresAt: now + 3_600_000,
      maxPoolInstances: 4,
      maxScopeInstances: 4,
    });
    failList = true;
    const failedReport = await reaper.reconcile({ startup: true });
    assertEquals(failedReport.errors, 2);
    assertEquals(failedReport.stuckDestroyed, 0);
    assertEquals(store.getFork("f-stuck0000001")?.state, "creating");

    // start({ startupReconcile: true }) returns immediately while listManaged is pending and aborts cleanly on stop().
    failList = false;
    releaseList = () => {};
    listCalls = 0;
    const blockingStarted = Promise.withResolvers<void>();
    onListStart = () => blockingStarted.resolve();
    const blockingReaper = new TargetReaper(feature, {
      clock: () => now,
      intervalMs: 0,
      onError: () => {},
    });
    blockingReaper.start({ startupReconcile: true });
    await blockingStarted.promise;
    assertEquals(listCalls, 1);
    await blockingReaper.stop();
  } finally {
    await reaper.stop();
    feature.close();
    await db.close();
  }
});

test("2.392: startup reconciliation recovers pre-boot creating forks without destroying live forks created mid-pass", async () => {
  const dir = await fixture();
  const db = new OtkDb(dir, [
    computeTargetsMigrations,
    requestsMigrations,
    programsMigrations,
  ], { busyms: 5000 });
  const store = new ComputeTargetsStore(db);
  const now = 6_000_000;
  const destroyed: string[] = [];
  const step1DestroyStarted = Promise.withResolvers<void>();
  const releaseStep1Destroy = Promise.withResolvers<void>();
  const reconcileDone = Promise.withResolvers<void>();

  const base = fakeProvider("startup-race-pool", {
    start: true,
    stop: true,
    modes: ["pool"],
    publicKeys: ["workspace"],
  });
  const provider: TargetProvider = {
    ...base,
    pool: {
      fork(_pool, input) {
        return Promise.resolve({
          externalRef: `ext-${input.instanceID}`,
          config: { host: "127.0.0.1" },
          destroyMeta: { provider: "startup-race-pool", id: input.instanceID },
        });
      },
      async destroy(_meta, externalRef) {
        destroyed.push(externalRef);
        if (externalRef === "ext-old-destroying") {
          step1DestroyStarted.resolve();
          await releaseStep1Destroy.promise;
        }
      },
      listManaged() {
        return Promise.resolve([
          {
            instanceID: "f-preboot00001",
            externalRef: "ext-preboot-creating",
            destroyMeta: {
              provider: "startup-race-pool",
              id: "f-preboot00001",
            },
          },
          {
            instanceID: "f-livenew00001",
            externalRef: "ext-live-new",
            destroyMeta: {
              provider: "startup-race-pool",
              id: "f-livenew00001",
            },
          },
        ]);
      },
    },
  };

  const feature = new TargetsFeature(store, [provider]);
  const rpc = new RpcRegistry({ core: {}, capabilities: {} } as Harness, db);
  feature.register(rpc);
  const reaper = new TargetReaper(feature, {
    clock: () => now,
    intervalMs: 0,
    onError: () => {},
  });

  try {
    await rpc.dispatch("targets.upsert", {
      id: "pool-race",
      label: "Race Pool",
      provider: "startup-race-pool",
      mode: "pool",
      config: { workspace: "/work" },
      capabilities: { lifecycle: { start: true, stop: true } },
    });

    // Pre-boot row left in `destroying` so step 1 awaits provider destroy.
    store.reserveForkIntent({
      id: "f-olddest00001",
      poolID: "pool-race",
      provider: "startup-race-pool",
      ownerScope: { kind: "program", id: "prog-a" },
      label: "Old Destroying",
      ttlExpiresAt: now + 3_600_000,
      maxPoolInstances: 4,
      maxScopeInstances: 4,
    });
    store.markForkReady(
      "f-olddest00001",
      "ext-old-destroying",
      { host: "127.0.0.1" },
      { provider: "startup-race-pool", id: "f-olddest00001" },
    );
    store.compareAndSetDestroying("f-olddest00001");

    // Pre-boot row left in `creating` from a prior crash: must be recovered.
    store.reserveForkIntent({
      id: "f-preboot00001",
      poolID: "pool-race",
      provider: "startup-race-pool",
      ownerScope: { kind: "program", id: "prog-a" },
      label: "Pre-boot Creating",
      ttlExpiresAt: now + 3_600_000,
      maxPoolInstances: 4,
      maxScopeInstances: 4,
    });
    assertEquals(
      [...snapshotCreatingForkIds(store.listForks({ state: "creating" }))],
      ["f-preboot00001"],
    );

    // Start async startup reconciliation (as application.ts does before exposing the broker).
    reaper.start({ startupReconcile: true });
    await step1DestroyStarted.promise;

    // A new live fork is admitted while startup reconciliation is mid-cleanup.
    store.reserveForkIntent({
      id: "f-livenew00001",
      poolID: "pool-race",
      provider: "startup-race-pool",
      ownerScope: { kind: "program", id: "prog-a" },
      label: "Live New Creating",
      ttlExpiresAt: now + 3_600_000,
      maxPoolInstances: 4,
      maxScopeInstances: 4,
    });

    // Release step 1 and wait for the in-flight startup reconcile to finish.
    releaseStep1Destroy.resolve();
    const report = await reaper.reconcile();
    reconcileDone.resolve();

    assertEquals(report.destroyingRecovered, 1);
    assertEquals(report.stuckDestroyed, 1);
    assertEquals(destroyed, ["ext-old-destroying", "ext-preboot-creating"]);
    assertEquals(store.getFork("f-preboot00001"), undefined);
    assertEquals(store.getFork("f-livenew00001")?.state, "creating");
  } finally {
    releaseStep1Destroy.resolve();
    await reconcileDone.promise.catch(() => {});
    await reaper.stop();
    feature.close();
    await db.close();
  }
});
