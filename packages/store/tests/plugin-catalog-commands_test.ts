// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { OtkDb } from "../db.ts";
import {
  CatalogSnapshots,
  catalogSnapshotsMigrations,
} from "../features/catalog-snapshots.ts";
import { pluginCatalogWriteRegistry } from "../features/plugin-catalog-commands.ts";
import {
  pluginStorageMigrations,
  pluginStorageNamespace,
  PluginStore,
} from "../features/plugin-storage.ts";

async function pluginCatalogFixture() {
  const root = await tempDir("plugin-catalog-commands-");
  const db = new OtkDb(root, [
    pluginStorageMigrations,
    catalogSnapshotsMigrations,
  ], {
    busyms: 1000,
  });
  const plugins = new PluginStore(db);
  const snapshots = new CatalogSnapshots(db);
  return {
    db,
    plugins,
    snapshots,
    commands: pluginCatalogWriteRegistry(plugins, snapshots),
    [Symbol.dispose]: () => db.close(),
  };
}

test("detached plugin writes and ordered batches stay inside the captured namespace", async function namespacedPluginWrites() {
  using fixture = await pluginCatalogFixture();
  const { db, plugins, commands } = fixture;
  const legacy = { id: "host", pluginNamespace: "plugin' legacy" };
  const current = { id: "host" };
  const namespace = pluginStorageNamespace(legacy);
  assertEquals(namespace, "plugin' legacy");
  assertEquals(pluginStorageNamespace(current), "instance:host");
  const a = plugins.scopeInstance(legacy);
  const b = plugins.scopeInstance(current);
  b.set("same", "foreign");
  db.write((tx) =>
    commands["pluginStorage.put"](
      { namespace, key: "same", value: "legacy" },
      tx,
    )
  );
  assertEquals(a.get("same"), "legacy");

  db.write((tx) =>
    commands["pluginStorage.batch"](
      structuredClone(
        {
          namespace,
          operations: [
            { kind: "put", key: "same", value: "replaced" },
            { kind: "remove", key: "same" },
            { kind: "put", key: "same", value: "last" },
            { kind: "put", key: "index", value: "same" },
          ],
        } as const,
      ),
      tx,
    )
  );
  assertEquals(a.scan({ prefix: "", limit: 10 }), [
    { key: "index", value: "same" },
    { key: "same", value: "last" },
  ]);
  db.write((tx) =>
    commands["pluginStorage.remove"]({ namespace, key: "same" }, tx)
  );
  assertEquals(a.get("same"), undefined);
  assertEquals(b.get("same"), "foreign");

  const error = "Plugin namespace must not be empty";
  assertThrows(
    () => plugins.scopeInstance({ ...legacy, pluginNamespace: "" }),
    TypeError,
    error,
  );
  assertThrows(
    () =>
      db.write((tx) =>
        commands["pluginStorage.put"]({
          namespace: "",
          key: "same",
          value: "bad",
        }, tx)
      ),
    TypeError,
    error,
  );
  assertThrows(
    () =>
      db.write((tx) =>
        commands["pluginStorage.remove"]({ namespace: "", key: "same" }, tx)
      ),
    TypeError,
    error,
  );
  assertThrows(
    () =>
      db.write((tx) =>
        commands["pluginStorage.batch"]({ namespace: "", operations: [] }, tx)
      ),
    TypeError,
    error,
  );
  assertEquals(
    db.connection.prepare(
      "SELECT count(*) AS n FROM plugin_storage WHERE namespace=''",
    ).get()?.n,
    0,
  );
});

test("a failed plugin batch rolls back its earlier writes and joined effects", async function groupedPluginRollback() {
  using fixture = await pluginCatalogFixture();
  const { db, plugins, snapshots, commands } = fixture;
  const namespace = "instance:one";
  const plugin = plugins.scope(namespace);
  plugin.set("old", "before");
  db.connection.exec(
    `CREATE TEMP TRIGGER reject_plugin_put BEFORE INSERT ON plugin_storage
    WHEN NEW.key = 'fail' BEGIN SELECT RAISE(ABORT, 'plugin write rejected'); END;`,
  );
  assertThrows(
    () =>
      db.write((tx) => {
        const scoped = plugins.scope(namespace, tx);
        scoped.transaction(() => scoped.set("joined", "also rolled back"));
        commands["catalogSnapshots.save"]({
          instance: "one",
          directory: "/work",
          kind: "agents",
          payload: "[]",
        }, tx);
        commands["pluginStorage.batch"]({
          namespace,
          operations: [
            { kind: "remove", key: "old" },
            { kind: "put", key: "new", value: "written then rolled back" },
            { kind: "put", key: "fail", value: "never stored" },
          ],
        }, tx);
      }),
    Error,
    "plugin write rejected",
  );
  assertEquals(plugin.scan({ prefix: "", limit: 10 }), [{
    key: "old",
    value: "before",
  }]);
  assertEquals(snapshots.read("one", "/work", "agents"), undefined);
});

test("named catalog saves replace only the exact complete snapshot and do not update identical bytes", async function exactCatalogSave() {
  using fixture = await pluginCatalogFixture();
  const { db, snapshots, commands } = fixture;
  const saved = {
    instance: "host",
    directory: "/work",
    kind: "models",
    payload: "first",
  } as const;
  snapshots.save("guest", "/work", "models", "other instance");
  snapshots.save("host", "/work/sub", "models", "other directory");
  snapshots.save("host", "/work", "agents", "other kind");
  db.write((tx) => commands["catalogSnapshots.save"](saved, tx));
  assertEquals(snapshots.read("host", "/work", "models"), "first");
  const replacement = { ...saved, payload: "last" };
  db.write((tx) => commands["catalogSnapshots.save"](replacement, tx));
  db.connection.exec(
    `CREATE TEMP TRIGGER reject_catalog_update BEFORE UPDATE ON catalog_snapshots
    BEGIN SELECT RAISE(ABORT, 'identical catalog must not update'); END;`,
  );
  db.write((tx) => commands["catalogSnapshots.save"](replacement, tx));
  assertEquals(snapshots.read("host", "/work", "models"), "last");
  assertEquals(snapshots.read("guest", "/work", "models"), "other instance");
  assertEquals(
    snapshots.read("host", "/work/sub", "models"),
    "other directory",
  );
  assertEquals(snapshots.read("host", "/work", "agents"), "other kind");
});
