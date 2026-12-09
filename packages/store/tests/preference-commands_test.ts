// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import { OtkDb } from "../db.ts";
import {
  Frecency,
  FRECENCY_RETENTION,
  type FrecencyChange,
  frecencyMigrations,
} from "../features/frecency.ts";
import { preferenceWriteRegistry } from "../features/preference-commands.ts";
import { Prefs, prefsMigrations } from "../features/prefs.ts";

Deno.test("named preference writes use worker validation and publish detached snapshots only after commit", function preferenceWrite() {
  const root = Deno.makeTempDirSync();
  const db = new OtkDb(root, [prefsMigrations, frecencyMigrations], {
    busyms: 0,
  });
  const invalid = new Error("invalid worker preference");
  const prefs = new Prefs(db, {
    defaults: { nested: { label: "initial" } },
    validate: (key, value): key is "nested" =>
      key === "nested" &&
      !!value && typeof value === "object" && "label" in value &&
      typeof value.label === "string",
    invalid: () => invalid,
  });
  const files = new Frecency(db, { maxLength: 30, invalid: () => invalid });
  const commands = preferenceWriteRegistry(prefs, files);
  const changes: ReturnType<typeof prefs.get>[] = [];
  prefs.listen((snapshot) => changes.push(snapshot));
  const change = { key: "nested", value: { label: "saved" } };
  try {
    assertStrictEquals(
      assertThrows(() =>
        db.write((tx) => {
          commands["prefs.set"](change, tx);
          assertEquals(prefs.get(), { nested: { label: "saved" } });
          assertEquals(changes, []);
          commands["prefs.set"]({ ...change, value: false }, tx);
        })
      ),
      invalid,
    );
    assertEquals(prefs.get(), { nested: { label: "initial" } });
    assertEquals(changes, []);

    const result = db.write((tx) => commands["prefs.set"](change, tx));
    change.value.label = "caller edit";
    result.nested.label = "result edit";
    assertEquals(changes, [{ nested: { label: "saved" } }]);
    assertEquals(prefs.get(), changes[0]);
    assertEquals(prefs.set("nested", { label: "legacy" }), changes[1]);
    assertEquals(changes[1], { nested: { label: "legacy" } });
  } finally {
    db.close();
    Deno.removeSync(root, { recursive: true });
  }
});

Deno.test("named frecency bump returns the committed upsert and global eviction observer payloads", function frecencyWrite() {
  const root = Deno.makeTempDirSync();
  const db = new OtkDb(root, [prefsMigrations, frecencyMigrations], {
    busyms: 0,
  });
  const invalid = new Error("invalid worker path");
  const prefs = new Prefs(db, {
    defaults: { enabled: false },
    validate: (key, value): key is "enabled" =>
      key === "enabled" && typeof value === "boolean",
    invalid: () => invalid,
  });
  const files = new Frecency(db, { maxLength: 30, invalid: () => invalid });
  const commands = preferenceWriteRegistry(prefs, files);
  const changes: FrecencyChange[] = [];
  files.listen((snapshot) => changes.push(snapshot));
  const input = { directory: "/new/../new", path: "sub/../selected" };
  try {
    const seed = db.connection.prepare(
      "INSERT INTO frecency(directory,path,score,last) VALUES(?,?,?,?)",
    );
    db.write(() => {
      for (let i = 0; i < FRECENCY_RETENTION; i++) {
        seed.run("/old", `/old/${i}`, 1, i);
      }
    });
    assertStrictEquals(
      assertThrows(() =>
        db.write((tx) => {
          commands["frecency.bump"](input, tx);
          assertEquals(files.list("/old").length, FRECENCY_RETENTION - 1);
          assertEquals(changes, []);
          commands["frecency.bump"]({ ...input, path: "invalid\0path" }, tx);
        })
      ),
      invalid,
    );
    assertEquals(files.list("/old").length, FRECENCY_RETENTION);
    assertEquals(files.list("/new"), []);
    assertEquals(changes, []);

    const result = db.write((tx) => commands["frecency.bump"](input, tx));
    assertEquals(result.changes, changes);
    assertEquals(changes, [{
      directory: "/new",
      upsert: [{ path: "/new/selected", score: 1, last: result.time }],
      remove: [],
    }, { directory: "/old", upsert: [], remove: ["/old/0"] }]);
    result.changes[0].upsert[0].score = 0;
    assertEquals(changes[0].upsert[0].score, 1);
    const time = files.bump("/new", "selected");
    const entry = { path: "/new/selected", score: 2, last: time };
    assertEquals(files.list("/new"), [entry]);
    assertEquals(changes[2], {
      directory: "/new",
      upsert: [entry],
      remove: [],
    });

    // With a regressed wall clock, the newly inserted row can itself be pruned.
    db.write(() => {
      db.connection.prepare("UPDATE frecency SET last=?").run(
        Number.MAX_SAFE_INTEGER,
      );
    });
    const pruned = db.write((tx) =>
      commands["frecency.bump"]({
        directory: "/old",
        path: "clock-behind",
      }, tx)
    );
    assertEquals(pruned.changes, [{
      directory: "/old",
      upsert: [],
      remove: ["/old/clock-behind"],
    }]);
    assertEquals(changes.slice(3), pruned.changes);
  } finally {
    db.close();
    Deno.removeSync(root, { recursive: true });
  }
});
