// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { dirname, join } from "@std/path";
import { OperationFailure, type ServerFrame } from "@otk/protocol";
import {
  adapterSettingsMigrations,
  AdapterSettingsStore,
  OtkDb,
} from "@otk/store";
import {
  adapterDetachOwners,
  evaluateAdapterDisable,
} from "../../../core/features/adapter-admission.ts";
import {
  adapterSettingsSnapshot,
  parseAdapterSet,
  registerAdapterSettings,
} from "../../../core/features/adapters.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { noHarness, selectHarness } from "../../../harness-selection.ts";
import composition from "../../fixtures/adapter-composition.json" with {
  type: "json",
};
import { cfg } from "../../support/config.ts";
import { resources, tempDir, test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

Deno.test("adapter settings projects saved, applied and locked independently", function projection() {
  const definition = {
    kind: "fixture",
    label: "Agent",
    description: "Starts an agent",
  };
  const saved = new Map([[definition.kind, true]]);
  assertEquals(
    adapterSettingsSnapshot(
      [definition],
      { override: false, enabled: [] },
      saved,
      new Set(),
    ),
    {
      items: [{ ...definition, enabled: true, applied: false, locked: false }],
    },
  );
  assertEquals(
    adapterSettingsSnapshot(
      [definition],
      { override: true, enabled: [] },
      saved,
      new Set(),
    ),
    {
      items: [{ ...definition, enabled: false, applied: false, locked: true }],
    },
  );
});

Deno.test("adapter writes accept only a registered kind and an explicit boolean", function validation() {
  const known = new Set(["fixture"]);
  assertEquals(parseAdapterSet({ kind: "fixture", enabled: false }, known), {
    kind: "fixture",
    enabled: false,
  });
  assertEquals(
    parseAdapterSet({ kind: "fixture", enabled: false, force: true }, known),
    { kind: "fixture", enabled: false, force: true },
  );
  assertThrows(() =>
    parseAdapterSet({ kind: "fixture", enabled: false, force: "true" }, known)
  );
  assertThrows(() =>
    parseAdapterSet({ kind: "fixture", enabled: true, mode: "now" }, known)
  );
  assertThrows(() =>
    parseAdapterSet({ kind: "fixture", enabled: "true" }, known)
  );
  assertThrows(() =>
    parseAdapterSet({ kind: "unknown", enabled: true }, known)
  );
});

test("auto host selection applies C5 to the displaced fallback before committing the preferred adapter", async () => {
  const db = new OtkDb(await fixture(), [adapterSettingsMigrations], {
    busyms: 5000,
  });
  await using _close = { [Symbol.asyncDispose]: () => db.close() };
  const store = new AdapterSettingsStore(db);
  const root = await tempDir("auto-host-");
  let registered = false;
  const native = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      switch (new URL(request.url).pathname) {
        case "/global/health":
          return Response.json({ healthy: true, version: "1.19.3" });
        case "/api/info":
          return registered
            ? Response.json({ version: "2.2.6", pid: 42 })
            : new Response(null, { status: 404 });
        default:
          return new Response(null, { status: 404 });
      }
    },
  );
  resources().defer("host discovery fixture", () => native.shutdown());
  const url = `http://127.0.0.1:${native.addr.port}`;
  const config = { ...cfg().harness, type: "auto", url };
  const env = { HOME: root, XDG_STATE_HOME: root };
  const selected = await selectHarness(config, env, undefined, {
    registered: false,
    fallback: true,
  });
  assert(selected);
  const [first, second] = composition.hostKinds;
  const previous = {
    id: "host",
    kind: selected.kind,
    adapterKind: first,
    label: "Fallback host",
  };
  const preferred = {
    id: "host",
    kind: composition.hostV2RuntimeKind,
    adapterKind: second,
    label: "Preferred host",
  };
  const registration = join(root, composition.hostServiceRecord);
  await Deno.mkdir(dirname(registration));
  await Deno.writeTextFile(
    registration,
    JSON.stringify({
      version: "2.2.6",
      pid: 42,
      url,
    }),
    { mode: 0o600 },
  );
  registered = true;
  const instances = new InstanceRegistry<typeof previous | typeof preferred>(
    previous,
    noHarness,
  );
  const old = instances.default;
  const registrations = [previous, preferred].map(({ adapterKind, label }) => ({
    kind: adapterKind,
    label,
    description: label,
  }));
  const applied = new Set([first]);
  store.initialize(
    new Map([[first, true], [second, false]]),
    1,
  );
  const rpc = new RpcRegistry(noHarness, db);
  const observed: unknown[] = [];
  const feature = registerAdapterSettings(
    rpc,
    store,
    { override: false, enabled: [] },
    registrations,
    applied,
    {
      async admit(change) {
        const next = await selectHarness(config, env, undefined, {
          registered: change.enabled,
          fallback: true,
        });
        assert(next);
        assertEquals(next.kind, preferred.kind);
        return () =>
          evaluateAdapterDisable(
            adapterDetachOwners(instances, change, next.kind),
            { sessions: () => [] },
            change.force === true,
          );
      },
      reconcile(change) {
        observed.push(store.list().get(change.kind));
        instances.replaceDefault(preferred, noHarness);
      },
    },
  );
  const frames: ServerFrame[] = [];
  feature.listen((frame) => frames.push(frame));
  function enable(force?: boolean) {
    return rpc.dispatch("adapters.set", {
      kind: second,
      enabled: true,
      ...(force === undefined ? {} : { force }),
    });
  }
  const release = old.trackNativeEffect("effect");
  assertEquals(
    (await assertRejects(() => enable(true), OperationFailure)).code,
    "adapter.busy",
  );
  release();
  assertEquals(
    (await assertRejects(() => enable(), OperationFailure)).code,
    "adapter.unproven",
  );
  assertEquals(store.list().get(second), false);
  assertEquals(instances.default, old);
  assertEquals(observed, []);
  db.connection.exec(
    "CREATE TRIGGER reject_adapter_update BEFORE UPDATE ON adapter_settings BEGIN SELECT RAISE(ABORT, 'settings write failed'); END",
  );
  await assertRejects(() => enable(true), Error, "settings write failed");
  assertEquals(instances.default, old);
  assertEquals(store.list().get(second), false);
  assertEquals(observed, []);
  assertEquals(frames, []);
  db.connection.exec("DROP TRIGGER reject_adapter_update");
  old.connectionState = "connected";
  await enable();
  assertEquals(observed, [true]);
  assertEquals(instances.default.descriptor, preferred);
  assertEquals(applied.has(second), true);
  assertEquals(frames.length, 1);
});

test("concurrent toggles admit against the runtime left by the previous intent", async () => {
  const db = new OtkDb(await fixture(), [adapterSettingsMigrations], {
    busyms: 5000,
  });
  await using _close = { [Symbol.asyncDispose]: () => db.close() };
  const store = new AdapterSettingsStore(db);
  const rpc = new RpcRegistry(noHarness, db);
  const applied = new Set<string>();
  const kind = "fixture";
  const admission: boolean[] = [];
  const reconciling = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const feature = registerAdapterSettings(
    rpc,
    store,
    { override: false, enabled: [] },
    [{ kind, label: "Agent", description: "Starts an agent" }],
    applied,
    {
      admit(change) {
        return () => admission.push(applied.has(change.kind));
      },
      async reconcile(change) {
        if (change.enabled) {
          reconciling.resolve();
          await release.promise;
        }
      },
    },
  );
  const frames: boolean[][] = [];
  feature.listen((frame) => {
    if (frame.t === "adapters") {
      frames.push(frame.items.map((item) => item.enabled && item.applied));
    }
  });
  const on = rpc.dispatch("adapters.set", { kind, enabled: true });
  try {
    await Promise.race([
      reconciling.promise,
      on.then(() => {
        throw new Error("Toggle settled before reconciliation");
      }),
    ]);
    const off = rpc.dispatch("adapters.set", { kind, enabled: false });
    assertEquals(store.list().get(kind), true);
    assertEquals(admission, [false]);
    assertEquals(frames, []);
    release.resolve();
    await Promise.all([on, off]);
    assertEquals(admission, [false, true]);
    assertEquals(frames, [[true], [false]]);
    assertEquals(store.list().get(kind), false);
  } finally {
    release.resolve();
  }
});

for (const enabled of [false, true]) {
  test(`reconcile failure rolls back a committed adapter ${enabled ? "enable" : "disable"}`, async function () {
    const db = new OtkDb(await fixture(), [adapterSettingsMigrations], {
      busyms: 5000,
    });
    await using _close = { [Symbol.asyncDispose]: () => db.close() };
    const store = new AdapterSettingsStore(db);
    const rpc = new RpcRegistry(noHarness, db);
    const kind = "fixture";
    const applied = new Set(enabled ? [] : [kind]);
    const failure = new Error("Live reconcile failed");
    const registration = {
      kind,
      label: "Agent",
      description: "Starts an agent",
    };
    store.initialize(new Map([[kind, !enabled]]), 1);
    const feature = registerAdapterSettings(
      rpc,
      store,
      { override: false, enabled: [] },
      [registration],
      applied,
      {
        admit: () => () => {},
        reconcile(change) {
          assertEquals(store.list().get(kind), change.enabled);
          throw failure;
        },
      },
    );
    const frames: ServerFrame[] = [];
    feature.listen((frame) => frames.push(frame));

    assertStrictEquals(
      await assertRejects(() =>
        rpc.dispatch("adapters.set", { kind, enabled })
      ),
      failure,
    );
    assertEquals(store.list().get(kind), !enabled);
    assertEquals(applied.has(kind), !enabled);
    assertEquals(frames, []);
    assertEquals(await rpc.dispatch("adapters.list", {}), {
      items: [{
        ...registration,
        enabled: !enabled,
        applied: !enabled,
        locked: false,
      }],
    });
  });
}

test("failed compensation keeps applied aligned with the committed setting and reports both errors", async function () {
  const db = new OtkDb(await fixture(), [adapterSettingsMigrations], {
    busyms: 5000,
  });
  await using _close = { [Symbol.asyncDispose]: () => db.close() };
  const store = new AdapterSettingsStore(db);
  const rpc = new RpcRegistry(noHarness, db);
  const kind = "fixture";
  const applied = new Set<string>();
  const failure = new Error("Live reconcile failed");
  const registration = { kind, label: "Agent", description: "Starts an agent" };
  store.initialize(new Map([[kind, false]]), 1);
  db.connection.exec(
    `CREATE TRIGGER reject_adapter_compensation BEFORE UPDATE ON adapter_settings
    WHEN NEW.enabled = 0 BEGIN SELECT RAISE(ABORT, 'adapter compensation failed'); END`,
  );
  const feature = registerAdapterSettings(
    rpc,
    store,
    { override: false, enabled: [] },
    [registration],
    applied,
    {
      admit: () => () => {},
      reconcile() {
        return Promise.reject(failure);
      },
    },
  );
  const frames: ServerFrame[] = [];
  feature.listen((frame) => frames.push(frame));

  const error = await assertRejects(
    () => rpc.dispatch("adapters.set", { kind, enabled: true }),
    AggregateError,
  );
  assertEquals(error.errors.length, 2);
  assertStrictEquals(error.errors[0], failure);
  assert(error.errors[1] instanceof Error);
  assertEquals(error.errors[1].message, "adapter compensation failed");
  assertEquals(store.list().get(kind), true);
  assertEquals(applied.has(kind), true);
  const snapshot = {
    items: [{ ...registration, enabled: true, applied: true, locked: false }],
  };
  assertEquals(await rpc.dispatch("adapters.list", {}), snapshot);
  assertEquals(frames, [{ t: "adapters", ...snapshot }]);
});
