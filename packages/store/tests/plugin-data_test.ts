// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { OtkDb, type StoreWrite } from "../db.ts";
import {
  type PluginDataScope,
  pluginStorageMigrations,
  PluginStore,
} from "../features/plugin-storage.ts";

const global: PluginDataScope = { kind: "global" };
const project: PluginDataScope = {
  kind: "project",
  projectKey: "/a:%/project",
};
const task: PluginDataScope = { kind: "task", taskID: "task:a/%" };
test("task data is isolated, encoded, durable and unaffected by session deletion", async () => {
  await using f = await fixture();
  f.db.write((tx) => {
    const namespace = "otk-plugin:user:example";
    for (
      const scope of [
        global,
        project,
        task,
        { kind: "task", taskID: "other" } as const,
      ]
    ) {
      f.store.setDataInTx(
        namespace,
        scope,
        "same",
        JSON.stringify(scope),
        0,
        tx,
      );
    }
    f.store.setSessionRecordInTx(namespace, "task:a/%", "{}", 0, tx);
    f.store.deleteSessionInTx("task:a/%", tx);
    assertEquals(f.store.getDataInTx(namespace, task, "same", tx), {
      value: task,
      revision: 1,
    });
    assert(f.store.getInTx(namespace, "data:task:task%3Aa%2F%25:same", tx));
    assertEquals(f.store.listDataInTx(namespace, task, "", 10, tx).length, 1);
    for (const taskID of ["", "x".repeat(513), "bad\0id", "\uD800"]) {
      assertThrows(
        () =>
          f.store.getDataInTx(namespace, { kind: "task", taskID }, "same", tx),
        TypeError,
      );
    }
  });
});
async function fixture() {
  const db = new OtkDb(
    await tempDir("plugin-data-"),
    [pluginStorageMigrations],
    { busyms: 1000, backgroundCheckpoint: false },
  );
  return {
    db,
    store: new PluginStore(db),
    async [Symbol.asyncDispose]() {
      await db.close();
    },
  };
}
test("plugin data is source/project scoped, session deletion isolated, and durable", async () => {
  const root = await tempDir("plugin-data-persist-");
  let db = new OtkDb(root, [pluginStorageMigrations], {
    busyms: 1000,
    backgroundCheckpoint: false,
  });
  const namespace = "otk-plugin:builtin:example";
  try {
    const store = new PluginStore(db);
    db.write((tx) => {
      assertEquals(store.getDataInTx(namespace, global, "same", tx), null);
      assertEquals(
        store.setDataInTx(namespace, global, "same", '"global"', 0, tx),
        { ok: true, revision: 1 },
      );
      store.setDataInTx(namespace, project, "same", '"project"', 0, tx);
      store.setDataInTx(
        "otk-plugin:user:example",
        global,
        "same",
        '"user"',
        0,
        tx,
      );
      store.setDataInTx(
        namespace,
        { kind: "project", projectKey: "/a" },
        "same",
        '"other"',
        0,
        tx,
      );
      store.setSessionRecordInTx(namespace, "s", "{}", 0, tx);
      store.deleteSessionInTx("s", tx);
      assertEquals(store.getInTx(namespace, "session:s:record", tx), undefined);
      assertEquals(
        store.getDataInTx(namespace, global, "same", tx)?.value,
        "global",
      );
      assertEquals(
        store.getDataInTx(namespace, project, "same", tx)?.value,
        "project",
      );
      assertEquals(
        store.getDataInTx("otk-plugin:user:example", global, "same", tx)?.value,
        "user",
      );
      assertEquals(
        store.getInTx(
          namespace,
          "data:project:%2Fa%3A%25%2Fproject:same",
          tx,
        ) !== undefined,
        true,
      );
    });
    await db.close();
    db = new OtkDb(root, [pluginStorageMigrations], {
      busyms: 1000,
      backgroundCheckpoint: false,
    });
    db.write((tx) =>
      assertEquals(
        new PluginStore(db).getDataInTx(namespace, global, "same", tx),
        { value: "global", revision: 1 },
      )
    );
  } finally {
    await db.close();
  }
});
test("plugin data CAS deletes and recreates from revision zero", async () => {
  await using f = await fixture();
  f.db.write((tx) => {
    const set = (value: string, rev?: number) =>
      f.store.setDataInTx("n", global, "k", value, rev, tx);
    const del = (rev?: number) =>
      f.store.deleteDataInTx("n", global, "k", rev, tx);
    assertEquals(del(0), { ok: true, deleted: false });
    assertEquals(set("1", 1), { ok: false, code: "conflict" });
    assertEquals(set("1", 0), { ok: true, revision: 1 });
    assertEquals(set("2", 0), { ok: false, code: "conflict" });
    assertEquals(set("2", 1), { ok: true, revision: 2 });
    assertEquals(del(1), { ok: false, code: "conflict" });
    assertEquals(del(2), { ok: true, deleted: true });
    assertEquals(set("3", 2), { ok: false, code: "conflict" });
    assertEquals(set("3", 0), { ok: true, revision: 1 });
  });
});
test("plugin data validates JSON byte size, keys, scopes, revisions and bounded literal prefix lists", async () => {
  await using f = await fixture();
  f.db.write((tx) => {
    for (const key of ["", "x".repeat(201), "bad\0key"]) {
      assertThrows(() =>
        f.store.setDataInTx("n", global, key, "null", undefined, tx)
      );
    }
    for (const projectKey of ["", "x".repeat(513), "bad\0key"]) {
      assertThrows(() =>
        f.store.getDataInTx("n", { kind: "project", projectKey }, "k", tx)
      );
    }
    for (const rev of [-1, 0.1, NaN, Infinity]) {
      assertThrows(() =>
        f.store.setDataInTx("n", global, "k", "null", rev, tx)
      );
    }
    for (
      const value of [
        "not json",
        JSON.stringify("x".repeat(65535)),
        JSON.stringify("\u00e9".repeat(32768)),
      ]
    ) {
      assertThrows(() =>
        f.store.setDataInTx("n", global, "k", value, undefined, tx)
      );
    }
    assertEquals(
      f.store.setDataInTx(
        "n",
        global,
        "k",
        JSON.stringify("x".repeat(65534)),
        0,
        tx,
      ),
      { ok: true, revision: 1 },
    );
    for (let i = 0; i < 502; i++) {
      f.store.setDataInTx(
        "n",
        global,
        `literal%_/${String(i).padStart(3, "0")}`,
        String(i),
        0,
        tx,
      );
    }
    f.store.setDataInTx("n", project, "literal%_/other", "0", 0, tx);
    assertEquals(
      f.store.listDataInTx("n", global, "literal%_/", undefined, tx).length,
      100,
    );
    const rows = f.store.listDataInTx("n", global, "literal%_/", 500, tx);
    assertEquals(rows.length, 500);
    assertEquals(rows[0], { key: "literal%_/000", value: 0, revision: 1 });
    assertEquals(rows.at(-1)?.key, "literal%_/499");
    for (const limit of [0, -1, 501, 1.1]) {
      assertThrows(() => f.store.listDataInTx("n", global, "", limit, tx));
    }
    assertThrows(() =>
      f.store.getDataInTx("n", { kind: "other" } as never, "k", tx)
    );
  });
  assertThrows(() => f.store.getDataInTx("n", global, "k", {} as StoreWrite));
});
test("plugin data batches validate every payload and CAS before any mutation", async () => {
  await using f = await fixture();
  f.db.write((tx) => {
    f.store.setDataInTx("n", global, "old", "1", 0, tx);
    assertEquals(
      f.store.batchDataInTx("n", global, [
        { op: "set", key: "new", value: 2, expectedRevision: 0 },
        { op: "delete", key: "old", expectedRevision: 0 },
      ], tx),
      { ok: false, code: "conflict", key: "old" },
    );
    assertEquals(f.store.getDataInTx("n", global, "new", tx), null);
    assertThrows(() =>
      f.store.batchDataInTx("n", global, [
        { op: "set", key: "new", value: 2 },
        { op: "set", key: "bad", value: undefined },
      ], tx)
    );
    assertEquals(f.store.getDataInTx("n", global, "new", tx), null);
    assertThrows(
      () =>
        f.store.batchDataInTx("n", global, [{ op: "delete", key: "old" }, {
          op: "set",
          key: "old",
          value: 3,
        }], tx),
      TypeError,
      "Duplicate key",
    );
    assertThrows(() => f.store.batchDataInTx("n", global, [], tx));
    assertThrows(() =>
      f.store.batchDataInTx(
        "n",
        global,
        Array.from(
          { length: 65 },
          (_, i) => ({ op: "delete", key: String(i) }),
        ),
        tx,
      )
    );
    assertEquals(
      f.store.batchDataInTx("n", global, [
        { op: "set", key: "new", value: { good: true }, expectedRevision: 0 },
        { op: "delete", key: "old", expectedRevision: 1 },
        { op: "delete", key: "absent", expectedRevision: 0 },
      ], tx),
      {
        ok: true,
        results: [
          { key: "new", op: "set", revision: 1 },
          { key: "old", op: "delete", deleted: true },
          { key: "absent", op: "delete", deleted: false },
        ],
      },
    );
  });
  assertThrows(() =>
    f.db.write((tx) => {
      f.store.batchDataInTx("n", global, [{
        op: "set",
        key: "new",
        value: "rollback",
      }], tx);
      throw new Error("rollback");
    })
  );
  f.db.write((tx) => {
    assertEquals(f.store.getDataInTx("n", global, "new", tx), {
      value: { good: true },
      revision: 1,
    });
    assert(
      f.store.batchDataInTx(
        "n",
        global,
        Array.from(
          { length: 64 },
          (_, i) => ({ op: "delete", key: String(i) }),
        ),
        tx,
      ).ok,
    );
  });
});

test("plugin data rejects unpaired surrogates before SQLite or scope encoding can normalize identifiers", async () => {
  await using f = await fixture();
  f.db.write((tx) => {
    function check(scope: PluginDataScope, key: string): void {
      const operations = [
        () => f.store.getDataInTx("n", scope, key, tx),
        () => f.store.setDataInTx("n", scope, key, "1", undefined, tx),
        () => f.store.deleteDataInTx("n", scope, key, undefined, tx),
        () => f.store.listDataInTx("n", scope, key, undefined, tx),
        () =>
          f.store.batchDataInTx("n", scope, [
            { op: "set", key: "unwritten", value: 1 },
            { op: "set", key, value: 2 },
          ], tx),
        () => f.store.batchDataInTx("n", scope, [{ op: "delete", key }], tx),
      ];
      for (const operation of operations) assertThrows(operation, TypeError);
    }
    for (const scope of [global, project]) {
      f.store.setDataInTx("n", scope, "\uFFFD", '"sentinel"', 0, tx);
      for (
        const malformed of ["\uD800", "\uDC00", "x\uD800x", "\uDC00\uD800"]
      ) {
        check(scope, malformed);
        check({ kind: "project", projectKey: malformed }, "valid");
      }
      assertEquals(f.store.getDataInTx("n", scope, "\uFFFD", tx), {
        value: "sentinel",
        revision: 1,
      });
      assertEquals(f.store.getDataInTx("n", scope, "unwritten", tx), null);
    }
    const wellFormed: PluginDataScope = {
      kind: "project",
      projectKey: "\uD83D\uDE80",
    };
    assertEquals(
      f.store.setDataInTx(
        "n",
        wellFormed,
        "\uD83D\uDE80",
        JSON.stringify("\uD800"),
        0,
        tx,
      ),
      { ok: true, revision: 1 },
    );
    assertEquals(f.store.getDataInTx("n", wellFormed, "\uD83D\uDE80", tx), {
      value: "\uD800",
      revision: 1,
    });
    assertEquals(f.store.listDataInTx("n", wellFormed, "\uD83D\uDE80", 1, tx), [
      { key: "\uD83D\uDE80", value: "\uD800", revision: 1 },
    ]);
  });
});
