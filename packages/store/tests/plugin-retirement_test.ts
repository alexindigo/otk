// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { OtkDb } from "../db.ts";
import {
  pluginRetirementMigrations,
  PluginRetirements,
} from "../features/plugin-retirement.ts";
import {
  instanceNamespace,
  pluginStorageMigrations,
  PluginStore,
} from "../features/plugin-storage.ts";

const migrations = [pluginStorageMigrations, pluginRetirementMigrations];

function count(db: OtkDb, namespace: string): number {
  return Number(
    db.connection.prepare(
      "SELECT count(*) AS n FROM plugin_storage WHERE namespace=?",
    ).get(namespace)!.n,
  );
}

test("a retired namespace drains in bounded batches across a restart and stays retired", async () => {
  const root = await tempDir("plugin-retirement-");
  let db = new OtkDb(root, migrations, { busyms: 1000 });
  try {
    const store = new PluginStore(db);
    // Neighbours in key order, and keys SQLite orders unlike JavaScript.
    for (const name of ["old", "old2", "ol", "instance:old"]) {
      for (const key of ["a", "b/1", "b/2", "\uffff", "\u{10000}", "é", ""]) {
        store.scope(name).set(key, name);
      }
    }
    let owner = new PluginRetirements(db);
    assertEquals(owner.completed("old"), false);
    assertEquals(owner.removeBatch("old", 3), { removed: 3, completed: false });
    assertEquals(count(db, "old"), 4);
    assertEquals(
      store.scope("old").scan({ prefix: "", limit: 10 }).map(({ key }) => key),
      ["b/2", "é", "\uffff", "\u{10000}"],
      "The first keys go first",
    );
    db.close();
    db = new OtkDb(root, migrations, { busyms: 1000 });
    owner = new PluginRetirements(db);
    assertEquals(owner.removeBatch("old", 3), { removed: 3, completed: false });
    assertEquals(owner.completed("old"), false);
    assertEquals(owner.removeBatch("old", 3), { removed: 1, completed: true });
    assertEquals(owner.completed("old"), true);
    for (const name of ["old2", "ol", "instance:old"]) {
      assertEquals(count(db, name), 7, name);
      assertEquals(owner.completed(name), false, name);
    }
    // Never runs again, even if something appears under that name later.
    new PluginStore(db).scope("old").set("later", "kept");
    assertEquals(owner.removeBatch("old", 3), { removed: 0, completed: true });
    assertEquals(count(db, "old"), 1);
  } finally {
    db.close();
  }
});

test("a full last batch and an empty namespace both complete without removing more", async () => {
  const root = await tempDir("plugin-retirement-edge-");
  const db = new OtkDb(root, migrations, { busyms: 1000 });
  try {
    const owner = new PluginRetirements(db);
    new PluginStore(db).scope("full").set("a", "");
    new PluginStore(db).scope("full").set("b", "");
    assertEquals(owner.removeBatch("full", 2), {
      removed: 2,
      completed: false,
    });
    assertEquals(owner.removeBatch("full", 2), { removed: 0, completed: true });
    assertEquals(owner.removeBatch("none", 2), { removed: 0, completed: true });
    for (const limit of [0, -1, 1.5, NaN]) {
      assertThrows(() => owner.removeBatch("other", limit), TypeError);
    }
  } finally {
    db.close();
  }
});

test("an instance keeps its frozen namespace or gets one from its ID", () => {
  assertEquals(instanceNamespace({ id: "p-1" }), "instance:p-1");
  assertEquals(
    instanceNamespace({ id: "host", pluginNamespace: "frozen" }),
    "frozen",
  );
});
