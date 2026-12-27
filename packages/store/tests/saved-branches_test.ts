// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertExists, assertThrows } from "@std/assert";
import * as store from "../mod.ts";

for (const first of ["outbox", "browser"] as const) {
  Deno.test(`exact revert has one saved copy when ${first} publishes first`, async () => {
    const path = Deno.makeTempDirSync({ prefix: "exact-saved-branch-" });
    const db = new store.OtkDb(path, [store.savedBranchesMigrations], {
      busyms: 0,
    });
    try {
      const saved = new store.SavedBranches(db);
      const scope = { principal: "alice", profile: "profile" };
      const session = "opcv2-session", boundary = "m1";
      const witness = {
        boundary,
        stage: "stage-1",
        epoch: "epoch",
        ids: [boundary],
        revisions: { m1: 1 },
      };
      const begin = function (id: string, stage = witness.stage) {
        saved.begin(scope, {
          id,
          session,
          boundary,
          created: 10,
          pending: true,
          witness: JSON.stringify({ ...witness, stage }),
        });
      };
      const payload = new Uint8Array([5, 6]);
      begin("outbox");
      saved.append(scope, "outbox", 0, "session", 0, new Uint8Array([1]), true);
      begin("browser");
      saved.append(
        scope,
        "browser",
        0,
        "draft",
        0,
        payload.subarray(0, 1),
        false,
      );
      saved.append(scope, "browser", 0, "draft", 1, payload.subarray(1), true);
      if (first === "browser") {
        saved.append(
          scope,
          "browser",
          1,
          "session",
          0,
          new Uint8Array([1]),
          true,
        );
        assertEquals(saved.finishCapture(scope, "browser", 2, 1).id, first);
        assertEquals(saved.finishCapture(scope, "outbox", 1, 0).id, first);
      } else {
        assertEquals(saved.finishCapture(scope, "outbox", 1, 0).id, first);
        saved.settle(scope, "outbox", 20);
        assertEquals(saved.finishCapture(scope, "browser", 1, 1).id, first);
      }
      assertEquals(saved.list(scope, session, 10).map((row) => row.id), [
        first,
      ]);
      assertEquals(saved.exactCopy(scope, session, witness)?.id, first);
      assertEquals(
        saved.exactCopy({ ...scope, profile: "other" }, session, witness),
        undefined,
      );
      assertEquals(
        saved.exactCopy(scope, session, { ...witness, stage: "new" }),
        undefined,
      );
      const ordinal = first === "browser" ? 0 : 1;
      assertEquals(
        saved.chunk(scope, first, ordinal, 0)?.payload,
        payload.subarray(0, 1),
      );
      assertEquals(
        saved.chunk(scope, first, ordinal, 1)?.payload,
        payload.subarray(1),
      );
      assertEquals(saved.retire(scope, first, true), true);
      while (saved.reclaim(scope, first)) { /* bounded store reclamation */ }
      assertEquals(saved.retire(scope, first, true), false);
      assertEquals(saved.list(scope, session, 10), []);
      begin("late");
      saved.append(scope, "late", 0, "draft", 0, payload, true);
      assertThrows(
        () => saved.finishCapture(scope, "late", 1, 1),
        Error,
        "deleted",
      );
      assertEquals(saved.list(scope, session, 10), []);
      begin("restaged", "stage-2");
      saved.append(scope, "restaged", 0, "session", 0, payload, true);
      assertEquals(saved.finishCapture(scope, "restaged", 1, 0).id, "restaged");
    } finally {
      await db.close();
      Deno.removeSync(path, { recursive: true });
    }
  });
}

Deno.test("current otk.db upgrades without modifying pre-archive user state", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branches-" });
  const opts = { busyms: 0 };
  const old = [
    store.prefsMigrations,
    store.frecencyMigrations,
    store.projectsMigrations,
    store.programsMigrations,
    store.checkoutsMigrations,
    store.tasksMigrations,
    store.seenMigrations,
    store.finishesMigrations,
    store.projectTemplatesMigrations,
    store.permissionMigrations,
    store.sessionReferenceMigrations,
    store.requestsMigrations,
    store.pluginStorageMigrations,
  ];
  const prefsOptions = {
    defaults: { compact: false },
    validate: (key: unknown, value: unknown): key is "compact" =>
      key === "compact" && typeof value === "boolean",
    invalid: () => new Error("Invalid pref"),
  };
  const migration = Reflect.get(store, "savedBranchesMigrations") as
    | store.FeatureMigrations
    | undefined;
  try {
    const db = new store.OtkDb(path, old, opts);
    try {
      new store.Prefs(db, prefsOptions).set("compact", true);
      assertEquals(
        db.connection.prepare(
          "SELECT name FROM sqlite_schema WHERE name='saved_branches'",
        ).get(),
        undefined,
      );
    } finally {
      await db.close();
    }
    assertExists(migration, "Missing saved-branch feature migration");
    for (let open = 0; open < 2; open++) {
      const next = new store.OtkDb(path, [...old, migration], opts);
      try {
        assertEquals(new store.Prefs(next, prefsOptions).get().compact, true);
        assertEquals(
          next.connection.prepare("SELECT count(*) AS n FROM saved_branches")
            .get()?.n,
          0,
        );
        assertEquals(
          next.connection.prepare(
            "SELECT version FROM otk_migrations WHERE feature='saved-branches'",
          ).get()?.version,
          1,
        );
      } finally {
        await next.close();
      }
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("saved branches hide provisional bytes and retire exact scoped identities before reclamation", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branch-" });
  const scope = { principal: "alice", profile: "first" };
  const foreign = { ...scope, profile: "second" };
  const id = "one", session = "opcv2-session";
  let db = new store.OtkDb(path, [store.savedBranchesMigrations], {
    busyms: 0,
  });
  try {
    let saved = new store.SavedBranches(db);
    saved.begin(scope, {
      id,
      session,
      boundary: "msg-1",
      created: 10,
      pending: true,
      witness: "stage",
      legacy: { key: "key", digest: "digest" },
    });
    const data = new Uint8Array(65536);
    saved.append(scope, id, 0, "draft", 0, data, false);
    assertEquals(saved.chunk(scope, id, 0, 0), undefined);
    assertThrows(() => saved.finalize(scope, id, 0));
    assertThrows(() => saved.append(scope, id, 0, "draft", 65535, data, true));
    assertThrows(() =>
      saved.append(foreign, id, 0, "draft", 65536, data, true)
    );
    saved.append(scope, id, 0, "draft", 65536, data, true);
    let observed = 0;
    saved.listen((owner, branch) => {
      if (saved.get(owner, branch)) observed++;
    });
    assertThrows(() =>
      db.write((tx) => {
        saved.finalize(scope, id, 1, tx);
        throw new Error("rollback");
      })
    );
    assertEquals(observed, 0);
    saved.finalize(scope, id, 1);
    assertEquals(observed, 1);
    await db.close();
    db = new store.OtkDb(path, [store.savedBranchesMigrations], { busyms: 0 });
    saved = new store.SavedBranches(db);
    assertEquals(saved.list(scope, session, 5).map((row) => row.id), [id]);
    assertEquals(saved.list(foreign, session, 5), []);
    assertEquals(saved.chunk(scope, id, 0, 65536)?.payload, data);
    assertEquals(
      saved.chunk({ ...scope, principal: "bob" }, id, 0, 0),
      undefined,
    );
    assertEquals(saved.retire(scope, id, true), true);
    assertEquals(saved.chunk(scope, id, 0, 0), undefined);
    while (saved.reclaim(scope, id)) { /* bounded steps */ }
    assertEquals(saved.legacy(scope, "key", "digest"), {
      id,
      state: "retired",
    });
    assertThrows(() =>
      saved.begin(scope, {
        id,
        session,
        boundary: "msg-1",
        created: 10,
        pending: true,
        witness: "stage",
      })
    );
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("saved branch storage reopens 50 MiB of distinct bounded chunks", async () => {
  const path = Deno.makeTempDirSync({ prefix: "saved-branch-large-" });
  const open = () =>
    new store.OtkDb(path, [store.savedBranchesMigrations], { busyms: 0 });
  const scope = { principal: "owner", profile: "profile" };
  const id = "large";
  const count = 800;
  const size = 65536;
  let db = open();
  try {
    let saved = new store.SavedBranches(db);
    saved.begin(scope, {
      id,
      session: "opcv2-session",
      boundary: "boundary",
      created: 10,
      pending: true,
      witness: "stage",
    });
    for (let i = 0; i < count; i++) {
      const body = new Uint8Array(size).fill(i & 255);
      new DataView(body.buffer).setUint32(0, i);
      saved.append(scope, id, 0, "message", i * size, body, i === count - 1);
    }
    assertEquals(saved.finalize(scope, id, 1).bytes, 50 * 1024 * 1024);
    await db.close();
    db = open();
    saved = new store.SavedBranches(db);
    for (const i of [0, 7, 256, count - 1]) {
      const chunk = saved.chunk(scope, id, 0, i * size)!;
      assertEquals(
        new DataView(chunk.payload.buffer, chunk.payload.byteOffset).getUint32(
          0,
        ),
        i,
      );
      assertEquals(chunk.payload.at(-1), i & 255);
      assertEquals(chunk.last, i === count - 1);
    }
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});
