// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../../../tests/support/resources.ts";
import { assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { OtkDb, Prefs } from "@otk/store";
import { defaults, fixture, migrations, prefsOptions } from "./support.ts";
test("otk.db migrates transactionally, uses WAL and preserves prefs on reopen", async () => {
  const root = await fixture();
  const db = new OtkDb(root, migrations, { busyms: 5000 }),
    prefs = new Prefs(db, prefsOptions);
  assertEquals(
    db.connection.prepare("PRAGMA journal_mode").get()!.journal_mode,
    "wal",
  );
  assertEquals(
    db.connection.prepare(
      "SELECT feature,version FROM otk_migrations ORDER BY feature",
    ).all(),
    [{ feature: "frecency", version: 1 }, { feature: "prefs", version: 1 }],
  );
  assertEquals(prefs.get(), defaults);
  const changes: unknown[] = [],
    stop = prefs.listen((prefs) => changes.push(prefs));
  prefs.set("thinking", "show");
  prefs.set("timestamps", true);
  assertThrows(() => prefs.set("timestamps", 1));
  stop();
  assertEquals(changes.length, 2);
  await db.close();
  const reopened = new OtkDb(root, migrations, { busyms: 5000 });
  assertEquals(new Prefs(reopened, prefsOptions).get(), {
    ...defaults,
    thinking: "show",
    timestamps: true,
  });
  await reopened.close();
  const future = new DatabaseSync(join(root, "otk.db"));
  future.exec("INSERT INTO otk_migrations VALUES('prefs',2)");
  await future.close();
  assertThrows(
    () => new OtkDb(root, migrations, { busyms: 5000 }),
    Error,
    "Unsupported otk.db feature prefs version 2",
  );
  const untouched = new DatabaseSync(join(root, "otk.db"), { readOnly: true });
  assertEquals(
    untouched.prepare("SELECT COUNT(*) AS n FROM prefs").get()!.n,
    2,
  );
  await untouched.close();
});

test("prefs use injected schema for reads, writes and notifications without mutating defaults", async () => {
  const root = await fixture(),
    db = new OtkDb(root, migrations, { busyms: 5000 });
  const prefs = new Prefs(db, prefsOptions), changes: unknown[] = [];
  try {
    const insert = db.connection.prepare("INSERT INTO prefs VALUES(?,?,0)");
    insert.run("thinking", '"invalid"');
    insert.run("unknown", "true");
    insert.run("timestamps", "true");
    assertEquals(prefs.get(), { ...defaults, timestamps: true });
    const stop = prefs.listen((value) => changes.push(value));
    assertThrows(
      () => prefs.set("unknown", true),
      Error,
      "Invalid preference key or value",
    );
    assertThrows(() => prefs.set("thinking", false));
    assertEquals(changes, []);
    assertEquals(
      db.connection.prepare("SELECT value FROM prefs WHERE key='thinking'")
        .get()!.value,
      '"invalid"',
    );
    prefs.set("thinking", "show");
    assertEquals(changes, [{ thinking: "show", timestamps: true }]);
    stop();
    prefs.set("timestamps", false);
    assertEquals(changes.length, 1);
    assertEquals(defaults, { thinking: "hide", timestamps: false });
    const snapshot = prefs.get();
    snapshot.thinking = "hide";
    assertEquals(prefs.get().thinking, "show");
    db.connection.prepare("UPDATE prefs SET value=? WHERE key='thinking'").run(
      "not-json",
    );
    assertThrows(() => prefs.get(), SyntaxError);
  } finally {
    await db.close();
  }
});

test("readLayoutContinuity round-trips persisted layout continuity via writeLayoutContinuity", async () => {
  const root = await fixture(),
    db = new OtkDb(root, migrations, { busyms: 5000 });
  const prefs = new Prefs(db, prefsOptions);
  try {
    assertEquals(prefs.readLayoutContinuity(), undefined);
    const continuity = {
      workspaces: { w1: { open: ["ses_1"], active: "ses_1" } },
    };
    db.write((tx) => prefs.writeLayoutContinuity(continuity, tx));
    assertEquals(prefs.readLayoutContinuity(), continuity);
  } finally {
    await db.close();
  }
});
