// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { OtkDb, SessionOwners, sessionOwnersMigrations } from "../mod.ts";
import {
  CatalogSnapshots,
  catalogSnapshotsMigrations,
} from "../features/catalog-snapshots.ts";

Deno.test("catalog snapshot upgrade preserves existing rows and scopes last-good values", async () => {
  const path = Deno.makeTempDirSync();
  const options = { busyms: 1000 };
  const open = (...migrations: ConstructorParameters<typeof OtkDb>[1]) => {
    const db = new OtkDb(path, migrations, options);
    return { db, [Symbol.asyncDispose]: () => db.close() };
  };
  try {
    let rows;
    {
      await using old = open(sessionOwnersMigrations);
      old.db.connection.exec(
        "INSERT INTO session_owners (session_id, instance_id, first_seen) VALUES ('session', 'host', 123)",
      );
      rows = old.db.connection.prepare("SELECT * FROM session_owners").all();
    }
    {
      await using owner = open(
        sessionOwnersMigrations,
        catalogSnapshotsMigrations,
      );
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
    await using owner = open(catalogSnapshotsMigrations);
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

Deno.test("session owner placement upgrade preserves old claims and records provenance once", async () => {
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
      await old.close();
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
      await upgraded.close();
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
      await reopened.close();
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("model display label searches only registered snapshots by exact IDs", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [catalogSnapshotsMigrations], { busyms: 1000 });
  try {
    const store = new CatalogSnapshots(db);
    const lookup = (model = "gpt-6.2-sol") =>
      store.modelLabel(
        ["host", "container"],
        "container",
        "/work",
        "openai",
        model,
      );
    const models = (id: string, name: string, provider = "openai") =>
      JSON.stringify({ providers: [{ id: provider, models: [{ id, name }] }] });

    store.save(
      "old",
      "/work",
      "models",
      models("gpt-6.2-sol", "Not registered"),
    );
    store.save("host", "/bad-json", "models", "not-json");
    store.save(
      "host",
      "/bad-shape",
      "models",
      JSON.stringify({
        providers: ["not-an-object", {
          id: "openai",
          models: ["not-an-object"],
        }],
      }),
    );
    store.save("host", "/work", "agents", models("gpt-6.2-sol", "Not models"));
    store.save(
      "host",
      "/work",
      "models",
      models("gpt-6.2-sol", "Wrong provider", "opencode"),
    );
    store.save(
      "container",
      "/work",
      "models",
      models("gpt-6.2-sol", "gpt-6.2-sol"),
    );
    assertEquals(lookup(), undefined);

    store.save(
      "host",
      "/elsewhere",
      "models",
      models("gpt-6.2-sol", "GPT-6.2 Sol"),
    );
    assertEquals(lookup(), "GPT-6.2 Sol");
    assertEquals(lookup("gpt-6.2"), undefined);

    store.save(
      "container",
      "/elsewhere",
      "models",
      models("gpt-6.2-sol", "Owner label"),
    );
    assertEquals(lookup(), "Owner label");
    store.save(
      "container",
      "/work",
      "models",
      models("gpt-6.2-sol", "Directory label"),
    );
    assertEquals(lookup(), "Directory label");
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});
