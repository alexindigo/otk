// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { OtkDb, programsMigrations, ProgramStore } from "@otk/store";

Deno.test("programs migration preserves current policy and lets profiles copy pending paths once", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const options = { busyms: 5000 };
    const previous = new OtkDb(dir, [{
      ...programsMigrations,
      migrations: programsMigrations.migrations.slice(0, 4),
    }], options);
    const prior = new ProgramStore(previous);
    const scope = {
      kind: "program",
      id: prior.create("local", "Builds"),
    } as const;
    prior.policies.setExecution(scope, {
      mode: "container",
      template: "personal",
    });
    await previous.close();
    const db = new OtkDb(dir, [programsMigrations], options);
    await using _closed = { [Symbol.asyncDispose]: () => db.close() };
    const store = new ProgramStore(db);
    assertEquals(store.policies.execution(scope), {
      mode: "container",
      template: "personal",
    });
    const values = [{ field: "mounts", path: "~/Builds", op: "add" }] as const;
    store.paths.replace({ scope }, values);
    store.rename("local", scope.id, "Renamed Builds");
    assertEquals(store.paths.list({ scope }), [...values]);
    assertEquals(store.paths.isMaterialized("old"), false);
    store.paths.materialize(scope, "old", store.paths.list({ scope }));
    assertEquals(store.paths.isMaterialized("old"), true);
    assertEquals(store.paths.list({ scope }), []);
    store.paths.materialize(
      scope,
      "new",
      store.paths.list({ instance: "old" }),
    );
    assertEquals(store.paths.isMaterialized("new"), true);
    store.paths.materialize(scope, "empty", []);
    assertEquals(store.paths.isMaterialized("empty"), true);
    assertEquals(store.paths.list({ instance: "empty" }), []);
    store.paths.replace({ instance: "old" }, []);
    assertEquals(store.paths.list({ instance: "new" }), [...values]);
    store.paths.replace({ scope }, values);
    store.remove("local", scope.id);
    assertEquals(store.paths.list({ scope }), []);
    assertEquals(store.paths.list({ instance: "new" }), [...values]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
import { test } from "../../../tests/support/resources.ts";
import { fixture } from "./support.ts";

test("D129 migration preserves program IDs and makes legacy Other derive", async () => {
  const dir = await fixture();
  const open = (legacy = false) =>
    new OtkDb(dir, [{
      ...programsMigrations,
      migrations: legacy
        ? programsMigrations.migrations.slice(0, 3)
        : programsMigrations.migrations,
    }], { busyms: 5000 });
  let db = open(true);
  try {
    const store = new ProgramStore(db);
    const manual = store.create("u", "Manual");
    const owner = store.ensureAuto("u", "owner");
    const dismissed = store.ensureAuto("u", "dismissed");
    const otherUser = store.create("v", "Other user's program");
    const insert = db.connection.prepare(
      "INSERT INTO program_members(user,project,program) VALUES (?,?,?)",
    );
    insert.run("u", "a", manual);
    insert.run("u", "b", owner);
    insert.run("u", "c", null);
    insert.run("v", "c", otherUser);
    store.dismiss("u", dismissed);
    store.setAuto("u", true);
    const list = store.list("u");
    await db.close();
    db = open();
    const upgraded = new ProgramStore(db);
    assertEquals(upgraded.members("u"), new Map([["a", manual], ["b", owner]]));
    assertEquals(upgraded.members("v"), new Map([["c", otherUser]]));
    assertEquals(upgraded.list("u"), list);
    assertEquals(upgraded.auto("u"), true);
    assertThrows(() =>
      db.connection.prepare(
        "INSERT INTO program_members(user,project,program) VALUES (?,?,?)",
      ).run("u", "c", null)
    );
  } finally {
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

test("programs v2 upgrades enabled, disabled and Other settings without changing their templates", async () => {
  const dir = await fixture();
  const open = (legacy = false) =>
    new OtkDb(dir, [
      legacy
        ? {
          ...programsMigrations,
          migrations: programsMigrations.migrations.slice(0, 2),
        }
        : programsMigrations,
    ], { busyms: 5000 });
  let db = open(true);
  try {
    const store = new ProgramStore(db);
    const program = store.create("u", "Work");
    const off = store.ensureAuto("v", "org");
    const insert = db.connection.prepare(
      "INSERT INTO program_containers VALUES (?,?,?)",
    );
    insert.run("other", 1, "legacy-other");
    insert.run(program, 1, "work");
    insert.run(off, 0, "last-selected");
    await db.close();
    db = open();
    assertEquals(
      db.connection.prepare(
        "SELECT scope_kind,scope_id,mode,template FROM execution_policy ORDER BY scope_kind,mode",
      ).all().map((row) => ({ ...row })),
      [
        {
          scope_kind: "other",
          scope_id: "other",
          mode: "container",
          template: "legacy-other",
        },
        {
          scope_kind: "program",
          scope_id: program,
          mode: "container",
          template: "work",
        },
        {
          scope_kind: "program",
          scope_id: off,
          mode: "host",
          template: "last-selected",
        },
      ],
    );
    assertEquals(new ProgramStore(db).list("u").map(({ id }) => id), [program]);
    await db.close();
    db = open();
    assertEquals(
      db.connection.prepare("SELECT count(*) AS n FROM execution_policy").get()
        ?.n,
      3,
    );
  } finally {
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

test("programs persist dense ranks, choices and dismissed owners by user", async () => {
  const dir = await fixture();
  const open = () => new OtkDb(dir, [programsMigrations], { busyms: 5000 });
  let db = open();
  try {
    const store = new ProgramStore(db);
    assertEquals(store.auto("u"), false);
    const a = store.create("u", "  Work  ");
    const b = store.ensureAuto("u", "org");
    assertEquals(store.ensureAuto("u", "org"), b);
    const c = store.create("u", "Personal");
    store.move("u", c, { before: a });
    store.move("u", a, { after: b });
    store.rename("u", b, "  GitHub  ");
    for (const name of ["  ", "x".repeat(81), "a\0b"]) {
      assertThrows(() => store.rename("u", b, name), Error, "name");
    }
    assertThrows(() => store.move("u", b, { after: b }), Error, "itself");
    assertThrows(() => store.assign("other", "p", b), Error, "Unknown program");
    assertEquals(store.list("u").map((p) => [p.id, p.rank, p.name]), [
      [c, 0, "Personal"],
      [b, 1, "GitHub"],
      [a, 2, "Work"],
    ]);
    store.assign("u", "p", a);
    store.assign("u", "q", c);
    store.unassign("u", "q");
    store.assign("u", "r", b);
    store.remove("u", a);
    store.dismiss("u", b);
    store.setAuto("u", true);
    assertEquals(store.ensureAuto("u", "org"), b);
    assertEquals(store.members("u"), new Map());
    const saved = store.list("u");
    assertEquals(saved.map((p) => [p.id, p.rank, p.dismissed]), [
      [c, 0, false],
      [b, 1, true],
    ]);
    await db.close();
    db = open();
    const reopened = new ProgramStore(db);
    assertEquals(reopened.list("u"), saved);
    assertEquals(reopened.members("u"), new Map());
    assertEquals(reopened.auto("u"), true);
    assertEquals(reopened.auto("other"), false);
    assertEquals(reopened.list("other"), []);
  } finally {
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

test("program store composes notifications and rolls back the whole write", async () => {
  const dir = await fixture();
  const db = new OtkDb(dir, [programsMigrations], { busyms: 5000 });
  try {
    const store = new ProgramStore(db);
    const changes: string[] = [];
    store.listen(({ user }) => changes.push(user));
    assertThrows(
      () =>
        db.write((tx) => {
          const id = store.create("u", "Rollback", tx);
          store.assign("u", "p", id, tx);
          throw new Error("abort");
        }),
      Error,
      "abort",
    );
    assertEquals(store.list("u"), []);
    assertEquals(changes, []);
    const id = db.write((tx) => {
      const id = store.create("u", "Together", tx);
      store.assign("u", "p", id, tx);
      store.setAuto("u", true, tx);
      assertEquals(changes, []);
      return id;
    });
    store.assign("u", "p", id);
    store.rename("u", id, "Together");
    store.setAuto("u", true);
    assertEquals(changes, ["u"]);
  } finally {
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
