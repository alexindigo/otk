// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Harness } from "@otk/harness";
import type { RequestEvent, ServerFrame } from "@otk/protocol";
import {
  computeTargetsMigrations,
  ComputeTargetsStore,
  OtkDb,
  programsMigrations,
  ProgramStore,
  Requests,
  requestsMigrations,
} from "@otk/store";
import type { TargetProvider } from "@otk/target-contract";
import { RequestCoordinator, RpcRegistry } from "../../../core/mod.ts";
import {
  diffTargetSecurityFields,
  intersectProviderCapabilities,
  parseTargetSummaryReceipt,
  TARGET_SECURITY_FIELDS,
  TargetsFeature,
  validateTargetCapabilities,
  validateTargetID,
  validateTargetScope,
} from "../../../core/features/targets.ts";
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
    db.close();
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
    db.close();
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
    db.close();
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
    db.close();
  }
});
