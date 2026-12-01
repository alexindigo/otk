// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OtkDb, SessionOwners, sessionOwnersMigrations } from "../mod.ts";
import {
  CatalogSnapshots,
  catalogSnapshotsMigrations,
} from "../features/catalog-snapshots.ts";

Deno.test("catalog snapshot upgrade preserves existing rows and scopes last-good values", () => {
  const path = Deno.makeTempDirSync();
  const options = { busyms: 1000 };
  const open = (...migrations: ConstructorParameters<typeof OtkDb>[1]) => {
    const db = new OtkDb(path, migrations, options);
    return { db, [Symbol.dispose]: () => db.close() };
  };
  try {
    let rows;
    {
      using old = open(sessionOwnersMigrations);
      old.db.connection.exec(
        "INSERT INTO session_owners (session_id, instance_id, first_seen) VALUES ('session', 'host', 123)",
      );
      rows = old.db.connection.prepare("SELECT * FROM session_owners").all();
    }
    {
      using owner = open(sessionOwnersMigrations, catalogSnapshotsMigrations);
      const db = owner.db;
      assertEquals(
        db.connection.prepare("SELECT * FROM session_owners").all(),
        rows,
      );
      const store = new CatalogSnapshots(db);
      assertEquals(store.read("host", "/p", "models"), undefined);
      store.save("host", "/p", "models", "first complete");
      store.save("container", "/p", "models", "other instance");
      store.save("host", "/other", "models", "other directory");
      store.save("host", "/p", "models", "last complete");
    }
    using owner = open(catalogSnapshotsMigrations);
    const db = owner.db;
    const store = new CatalogSnapshots(db);
    assertEquals(store.read("host", "/p", "models"), "last complete");
    assertEquals(store.read("host", "/p", "agents"), undefined);
    assertEquals(store.read("container", "/p", "models"), "other instance");
    assertEquals(store.read("host", "/other", "models"), "other directory");
    assertEquals(
      db.connection.prepare("SELECT * FROM session_owners").all(),
      rows,
    );
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("session owner placement upgrade preserves old claims and records provenance once", () => {
  const path = Deno.makeTempDirSync();
  const options = { busyms: 1000 };
  const before = {
    ...sessionOwnersMigrations,
    migrations: sessionOwnersMigrations.migrations.slice(0, 1),
  };
  try {
    const old = new OtkDb(path, [before], options);
    try {
      new SessionOwners(old).claim("host", ["existing"], 123);
    } finally {
      old.close();
    }
    const upgraded = new OtkDb(path, [sessionOwnersMigrations], options);
    try {
      const owners = new SessionOwners(upgraded);
      assertEquals(owners.get("existing"), "host");
      assertEquals(owners.placement("existing"), undefined);
      owners.claim("host", ["created"], 124);
      owners.recordPlacement("created", "other", {
        kind: "container-custom",
        source: "Wrong owner",
      });
      assertEquals(owners.placement("created"), undefined);
      owners.recordPlacement("created", "host", {
        kind: "host-custom",
        source: "Set in this project",
      });
      owners.recordPlacement("created", "host", {
        kind: "host-default",
        source: "Built-in default",
      });
    } finally {
      upgraded.close();
    }
    const reopened = new OtkDb(path, [sessionOwnersMigrations], options);
    try {
      const owners = new SessionOwners(reopened);
      assertEquals(owners.placement("created"), {
        kind: "host-custom",
        source: "Set in this project",
      });
      assertEquals(owners.placement("existing"), undefined);
    } finally {
      reopened.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});
