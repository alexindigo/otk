// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { OtkDb, pluginStorageMigrations } from "@otk/store";
import {
  availableBytes,
  COMPACT_HEADROOM_BYTES,
  compactDatabase,
  type CompactStep,
  compactTarget,
  contentDifferences,
  databaseContent,
  tableContent,
} from "../../../tools/migrations/compact-database.ts";
import {
  copyDatabase,
  tableLayouts,
} from "../../../tools/migrations/copy-rows.ts";
import {
  parseCompactionArgs,
  runMigrationCommand,
} from "../../../tools/migrations/cli.ts";
import { nativeCommand } from "../../support/native-environment.ts";
import { releasePermissions } from "../../support/release-permissions.ts";
import { tempDir, test } from "../../support/resources.ts";

const steps: CompactStep[] = [
  "exclusive",
  "copied",
  "verified",
  "kept",
  "swapped",
];

/** A database in the older format: mostly free pages, commits still in its log. */
async function olderState(file = "otk.db"): Promise<string> {
  const state = await tempDir("compact-"), staged = await tempDir("compact-");
  const db = new DatabaseSync(join(staged, "otk.db"));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA user_version=1;
    PRAGMA application_id=7;
    CREATE TABLE plugin_storage(namespace TEXT NOT NULL, key TEXT NOT NULL,
      value TEXT NOT NULL, PRIMARY KEY(namespace,key)) WITHOUT ROWID;
    CREATE TABLE plain(value); CREATE TABLE numbered(
      id INTEGER PRIMARY KEY AUTOINCREMENT, value);
    CREATE INDEX plain_value ON plain(value);`);
  const put = db.prepare("INSERT INTO plugin_storage VALUES(?,?,?)");
  db.exec("BEGIN");
  for (let i = 0; i < 1000; i++) {
    put.run(i % 10 ? "dead" : "live", String(i), "x".repeat(3900));
  }
  db.exec("COMMIT; DELETE FROM plugin_storage WHERE namespace='dead'");
  const values = [null, 1, 1.5, "é\0", new Uint8Array([0, 255]), 2n ** 62n];
  for (const value of values) {
    db.prepare("INSERT INTO plain VALUES(?)").run(value);
    db.prepare("INSERT INTO numbered(value) VALUES(?)").run(value);
  }
  db.exec("DELETE FROM plain WHERE value=1; DELETE FROM numbered WHERE id=6");
  db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint=0");
  db.exec("INSERT INTO plain VALUES('only in the log')");
  // Copied while open: a killed service leaves its log like this.
  await Deno.mkdir(join(state, file, ".."), { recursive: true });
  for (const suffix of ["", "-wal"]) {
    await Deno.copyFile(
      join(staged, `otk.db${suffix}`),
      join(state, file + suffix),
    );
  }
  db.close();
  return state;
}

function read(path: string) {
  using db = new DatabaseSync(path, { readOnly: true });
  return {
    content: databaseContent(db),
    autoVacuum: db.prepare("PRAGMA auto_vacuum").get()!.auto_vacuum,
  };
}

function names(directory: string): string[] {
  return [...Deno.readDirSync(directory)].map((entry) => entry.name)
    .filter((name) => name !== "otk.lock").sort();
}

function inode(path: string): number | null {
  return Deno.statSync(path).ino;
}

async function output(
  run: () => Promise<number>,
): Promise<{ code: number; text: string }> {
  const lines: string[] = [], log = console.log;
  console.log = (line: string) => lines.push(line);
  try {
    return { code: await run(), text: lines.join("\n") };
  } finally {
    console.log = log;
  }
}

test("compaction arguments require a state and an explicit apply", () => {
  assertEquals(parseCompactionArgs(["compact-database", "--state", "s"]), {
    state: "s",
    database: undefined,
    apply: false,
  });
  assertEquals(
    parseCompactionArgs([
      "compact-database",
      "--database",
      "readers/x/otk.db",
      "--state",
      "s",
      "--apply",
    ]),
    { state: "s", database: "readers/x/otk.db", apply: true },
  );
  for (
    const args of [
      ["compact-database"],
      ["compact-database", "--state"],
      ["compact-database", "--state", "s", "--other", "x"],
      ["compact-database", "--state", "s", "--apply", "--apply"],
      ["other-tool", "--state", "s"],
    ]
  ) {
    assertThrows(() => parseCompactionArgs(args), Error, "compact-database");
  }
});

test("a preview changes nothing, an applied run keeps every row and says how to go back", async () => {
  const state = await olderState(), path = join(state, "otk.db");
  await Deno.chmod(path, 0o640);
  const groups = new TextDecoder().decode(
    (await new Deno.Command("id", { args: ["-G"] }).output()).stdout,
  ).trim().split(" ").map(Number);
  await Deno.chown(path, null, groups.at(-1)!);
  const original = Deno.statSync(path), before = read(path);
  assertEquals(before.autoVacuum, 0);
  assertEquals(before.content.tables.plain.rows, 6);

  const command = ["compact-database", "--state", state];
  const preview = await output(() => runMigrationCommand(command));
  assertEquals(preview.code, 0);
  assertStringIncludes(preview.text, "--apply");
  assertEquals(inode(path), original.ino);
  assertEquals(Deno.statSync(path).size, original.size);
  assertEquals(read(path), before);

  const applied = await output(() =>
    runMigrationCommand([...command, "--apply"])
  );
  assertEquals(applied.code, 0);
  assertEquals(names(state), ["otk.db", "otk.db.pre-compact"]);
  const current = Deno.statSync(path);
  assertNotEquals(current.ino, original.ino);
  assertEquals(inode(`${path}.pre-compact`), original.ino);
  assert(current.size < original.size / 4, `${current.size}`);
  assertEquals(
    [current.mode! & 0o7777, current.uid, current.gid],
    [0o640, original.uid, original.gid],
  );
  assertEquals(read(path), { content: before.content, autoVacuum: 2 });
  assertEquals(read(`${path}.pre-compact`), before);

  const db = new OtkDb(state, [], { busyms: 0, backgroundCheckpoint: false });
  db.write(() => db.connection.exec("INSERT INTO plain VALUES('later')"));
  // Left as a killed service would leave it, with a log beside the file.
  const later = await tempDir("compact-");
  for (const name of names(state)) {
    await Deno.copyFile(join(state, name), join(later, name));
  }
  db.close();
  assert(names(later).includes("otk.db-wal"));
  // A start cut off before the log exists leaves a journal instead.
  Deno.writeTextFileSync(join(later, "otk.db-journal"), "stray");
  const back = applied.text.split("\n").find((line) => line.includes(" mv "));
  assert(back, applied.text);
  const undone = await new Deno.Command("sh", {
    args: ["-ec", back.replaceAll(state, later)],
  }).output();
  assertEquals(undone.code, 0);
  assertEquals(names(later), ["otk.db"]);
  assertEquals(read(join(later, "otk.db")), before);
});

test("a second run refuses to touch a kept original", async () => {
  const state = await olderState(), path = join(state, "otk.db");
  await compactDatabase({ state, apply: true });
  const kept = inode(`${path}.pre-compact`), current = inode(path);
  for (const apply of [false, true]) {
    await assertRejects(
      () => compactDatabase({ state, apply }),
      Error,
      "kept the original",
    );
  }
  assertEquals([inode(`${path}.pre-compact`), inode(path)], [kept, current]);
});

test("a database in the new format can be compacted again", async () => {
  const state = await olderState(), path = join(state, "otk.db");
  await compactDatabase({ state, apply: true });
  await Deno.remove(`${path}.pre-compact`);
  {
    using db = new DatabaseSync(path);
    db.exec("DELETE FROM plugin_storage WHERE key<'5'");
  }
  const original = Deno.readFileSync(path), before = read(path);
  assertEquals(before.autoVacuum, 2);
  const report = await compactDatabase({ state, apply: true });
  assert(report.freePages > 0 && report.bytesAfter! < original.length);
  assertEquals(names(state), ["otk.db", "otk.db.pre-compact"]);
  assertEquals(read(path), before);
  assertEquals(Deno.readFileSync(`${path}.pre-compact`), original);
});

test("a reader area is compacted by its path inside the state", async () => {
  const file = "readers/fixture/otk.db", state = await olderState(file);
  const before = read(join(state, file)).content;
  const report = await compactDatabase({ state, database: file, apply: true });
  assertEquals(
    report.kept,
    `${await Deno.realPath(state)}/${file}.pre-compact`,
  );
  assertEquals(read(join(state, file)), { content: before, autoVacuum: 2 });
});

test("only regular databases inside the state are accepted", async () => {
  const state = await olderState(), outside = await olderState();
  await Deno.symlink(join(outside, "otk.db"), join(state, "link.db"));
  await Deno.symlink(outside, join(state, "area"));
  await Deno.writeTextFile(join(state, "notes.txt"), "");
  for (
    const database of [
      join(outside, "otk.db"),
      "link.db",
      "area/otk.db",
      "notes.txt",
      "missing.db",
    ]
  ) assertThrows(() => compactTarget(state, database), Error);
});

test("a database in use is refused, with and without the state lock", async () => {
  const state = await olderState(), path = join(state, "otk.db");
  const before = read(path);
  {
    using lock = await Deno.open(join(state, "otk.lock"), {
      create: true,
      write: true,
    });
    await lock.lock(true);
    await assertRejects(
      () => compactDatabase({ state, apply: true }),
      Error,
      "Stop OTK first",
    );
  }
  // Releases before the lock hold only their connection.
  const running = new OtkDb(state, [], {
    busyms: 0,
    backgroundCheckpoint: false,
  });
  try {
    await assertRejects(
      () => compactDatabase({ state, apply: true }),
      Error,
      "locked",
    );
    running.probe();
  } finally {
    running.close();
  }
  assertEquals(names(state), ["otk.db"]);
  assertEquals(read(path).content.tables.plain, before.content.tables.plain);
});

test("too little disk space is refused before anything changes", async () => {
  const state = await olderState(), path = join(state, "otk.db");
  const needed = Deno.statSync(path).size +
    Deno.statSync(`${path}-wal`).size + COMPACT_HEADROOM_BYTES;
  const log = Deno.readFileSync(`${path}-wal`);
  await assertRejects(
    () => compactDatabase({ state, apply: true, freeBytes: () => needed - 1 }),
    Error,
    "Not enough free disk space",
  );
  assertEquals(Deno.readFileSync(`${path}-wal`), log);
  const report = await compactDatabase({
    state,
    apply: true,
    freeBytes: () => needed,
  });
  assertEquals(report.requiredBytes, needed);
});

test("a run killed at any step leaves a complete database and can be repeated", async () => {
  const script = fromFileUrl(
    new URL("../../fixtures/unit/compact-interrupted.ts", import.meta.url),
  );
  for (const step of steps) {
    const state = await olderState(), path = join(state, "otk.db");
    const before = read(path).content;
    const killed = await nativeCommand(Deno.execPath(), {
      args: ["run", ...await releasePermissions(), script, state, step],
    }).output();
    assertEquals(killed.signal, "SIGKILL", step);
    assertEquals(read(path).content, before, step);
    if (step === "swapped") {
      assertEquals(read(path).autoVacuum, 2);
      assertEquals(read(`${path}.pre-compact`).content, before);
      continue;
    }
    const report = await compactDatabase({ state, apply: true });
    assertEquals(report.applied, true);
    assertEquals(names(state), ["otk.db", "otk.db.pre-compact"], step);
    assertEquals(read(path), { content: before, autoVacuum: 2 }, step);
    assertEquals(read(`${path}.pre-compact`).content, before, step);
  }
});

test("a run killed while it wrote to the original can be repeated", async () => {
  const state = await tempDir("compact-"), staged = await tempDir("compact-");
  const path = join(state, "otk.db"), source = join(staged, "otk.db");
  const db = new DatabaseSync(source);
  db.exec("CREATE TABLE t(a); INSERT INTO t VALUES(zeroblob(400000)),(1)");
  const before = read(source).content;
  // Spills changed pages into the file before the commit.
  db.exec("PRAGMA cache_size=1; BEGIN; UPDATE t SET a=randomblob(400000)");
  for (const suffix of ["", "-journal"]) {
    await Deno.copyFile(source + suffix, path + suffix);
  }
  db.close();
  const original = Deno.readFileSync(path);
  await assertRejects(
    () => compactDatabase({ state, apply: false }),
    Error,
    "Run with --apply",
  );
  assertEquals(Deno.readFileSync(path), original);
  await compactDatabase({ state, apply: true });
  assertEquals(read(path), { content: before, autoVacuum: 2 });
  assertEquals(names(state), ["otk.db", "otk.db.pre-compact"]);
});

test("a log or journal beside the database stops the swap with the original in place", async () => {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    for (const step of ["exclusive", "verified", "kept", "swapped"] as const) {
      const state = await olderState(), path = join(state, "otk.db");
      const original = inode(path), before = read(path).content;
      const stray = path + suffix, at = `${suffix} at ${step}`;
      let swapped = false;
      await assertRejects(
        () =>
          compactDatabase({
            state,
            apply: true,
            reached(current) {
              if (current === step) Deno.writeTextFileSync(stray, "stray");
              if (current === "swapped") swapped = true;
            },
          }),
        Error,
        stray,
        at,
      );
      assertEquals(swapped, step === "swapped", at);
      assertEquals(names(state), ["otk.db", `otk.db${suffix}`], at);
      assertEquals(inode(path), original, at);
      assertEquals(Deno.readTextFileSync(stray), "stray", at);
      await Deno.remove(stray);
      assertEquals(read(path).content, before, at);
    }
  }
});

test("a log beside the finished copy stops the swap", async () => {
  const state = await olderState(), path = join(state, "otk.db");
  const original = inode(path);
  await assertRejects(
    () =>
      compactDatabase({
        state,
        apply: true,
        reached(step) {
          if (step === "verified") {
            Deno.writeTextFileSync(`${path}.compacting-wal`, "stray");
          }
        },
      }),
    Error,
    "otk.db.compacting-wal",
  );
  assertEquals(names(state), ["otk.db"]);
  assertEquals(inode(path), original);
});

test("a copy with the right counts but other content is rejected", async () => {
  const state = await olderState(), path = join(state, "otk.db");
  const original = inode(path), before = read(path);
  await assertRejects(
    () =>
      compactDatabase({
        state,
        apply: true,
        reached(step) {
          if (step !== "copied") return;
          using db = new DatabaseSync(`${path}.compacting`);
          db.exec("UPDATE plain SET value=2.5 WHERE value=1.5");
        },
      }),
    Error,
    "plain: different content",
  );
  assertEquals(names(state), ["otk.db"]);
  assertEquals(inode(path), original);
  assertEquals(read(path), before);
});

test("content checks see types, order, borders between values and missing rows", () => {
  function content(sql: string) {
    using db = new DatabaseSync(":memory:");
    db.exec(`CREATE TABLE t(a,b); ${sql}`);
    return tableContent(db, tableLayouts(db)[0]);
  }
  const variants = [
    "INSERT INTO t VALUES('ab','c'),(1,2)",
    "INSERT INTO t VALUES('a','bc'),(1,2)",
    "INSERT INTO t VALUES('ab','c'),(1.0,2)",
    "INSERT INTO t VALUES('ab','c'),('1',2)",
    "INSERT INTO t VALUES(x'6162','c'),(1,2)",
    "INSERT INTO t VALUES(1,2),('ab','c')",
    "INSERT INTO t VALUES('ab','c'),(1,NULL)",
    "INSERT INTO t VALUES('ab','c'),(1,'null')",
    "INSERT INTO t VALUES('ab','c'),(1,'')",
    "INSERT INTO t VALUES('atextb','c')",
    "INSERT INTO t VALUES('a','btextc')",
    "INSERT INTO t VALUES('ab','c'),(1,x'')",
    "INSERT INTO t(rowid,a,b) VALUES(1,'ab','c'),(3,1,2)",
    // Both read as the same string.
    "INSERT INTO t VALUES('ab','c'),(1,CAST(x'ff' AS TEXT))",
    "INSERT INTO t VALUES('ab','c'),(1,CAST(x'fe' AS TEXT))",
  ];
  assertEquals(
    new Set(variants.map((sql) => content(sql).checksum)).size,
    variants.length,
  );
  assertEquals(content(variants[0]), content(variants[0]));

  const base = {
    settings: { user_version: 1 },
    schema: "a",
    tables: { t: { rows: 1, checksum: "a" } },
  };
  assertEquals(contentDifferences(base, structuredClone(base)), []);
  assertEquals(
    contentDifferences(base, {
      settings: { user_version: 2 },
      schema: "b",
      tables: { u: { rows: 1, checksum: "a" } },
    }),
    [
      "user_version",
      "schema",
      "t: 1 -> undefined rows",
      "u: undefined -> 1 rows",
    ],
  );
});

/** Every value by its bytes, read without the code under test. */
function stored(path: string) {
  using db = new DatabaseSync(path, { readOnly: true });
  return Object.fromEntries(
    db.prepare(
      "SELECT name,wr FROM pragma_table_list WHERE schema='main' AND type='table' AND name<>'sqlite_schema' ORDER BY name",
    ).all().map(({ name, wr }) => {
      const cells = db.prepare(`PRAGMA table_info("${name}")`).all()
        .map((column) => `"${String(column.name).replaceAll('"', '""')}"`)
        .flatMap((cell) => [
          `typeof(${cell})`,
          `hex(CAST(${cell} AS BLOB))`,
          `quote(${cell})`,
        ]);
      return [
        name,
        db.prepare(
          `SELECT ${
            wr ? "" : "_rowid_,"
          }concat_ws('|',${cells}) AS v FROM "${name}" ORDER BY 1`,
        ).all(),
      ];
    }),
  );
}

test("the copy keeps every stored value, row number, counter and setting", async () => {
  for (const encoding of ["UTF-8", "UTF-16le"]) {
    const root = await tempDir("compact-");
    const path = join(root, "a.db"), copy = join(root, "b.db");
    {
      using db = new DatabaseSync(path, { enableForeignKeyConstraints: false });
      db.exec(`PRAGMA page_size=8192; PRAGMA encoding='${encoding}';
        PRAGMA user_version=41; PRAGMA application_id=-7;
        CREATE TABLE odd("rowid", "c1", "a ""b", real REAL, n INTEGER);
        CREATE TABLE child(id INTEGER PRIMARY KEY, parent REFERENCES late(id));
        CREATE TABLE late(id INTEGER PRIMARY KEY AUTOINCREMENT);
        CREATE TABLE pairs(x, "c1" TEXT, PRIMARY KEY("c1",x)) WITHOUT ROWID;
        INSERT INTO odd(_rowid_,"rowid","c1") VALUES
          (-5,NULL,''),(7,x'',x'00ff'),(9,1.0,-0.0),(11,9e999,1e-300),
          (12,9223372036854775807,-9223372036854775808),
          (40,CAST(x'ff41fe41' AS TEXT),'a'||char(0)||'b');
        INSERT INTO odd("a ""b",real,n) VALUES('5',3,'x'),(5,'y',2.5);
        INSERT INTO child VALUES(3,99); INSERT INTO late VALUES(8),(20);
        DELETE FROM late WHERE id=20; INSERT INTO pairs VALUES(2,'a'),(1,'b'),(1,'a')`);
    }
    {
      using source = new DatabaseSync(path, { readOnly: true });
      copyDatabase(source, copy);
    }
    assertEquals(stored(copy), stored(path), encoding);
    assertEquals(stored(copy).odd.length, 8);
    const before = read(path).content;
    assertEquals(contentDifferences(before, read(copy).content), []);
    assertEquals(before.settings, {
      user_version: 41,
      application_id: -7,
      encoding,
      page_size: 8192,
    });
  }
});

test("no trigger runs while rows are copied", async () => {
  const state = await tempDir("compact-"), path = join(state, "otk.db");
  {
    using db = new DatabaseSync(path);
    db.exec(`CREATE TABLE t(a); CREATE TABLE log(a);
      CREATE TRIGGER noted AFTER INSERT ON t BEGIN INSERT INTO log VALUES(new.a); END;
      CREATE TRIGGER fails BEFORE INSERT ON log WHEN new.a='x' BEGIN SELECT raise(ABORT,'ran'); END;
      CREATE VIEW both AS SELECT a FROM t UNION ALL SELECT a FROM log;
      CREATE TRIGGER through INSTEAD OF INSERT ON both BEGIN INSERT INTO t VALUES(new.a); END;
      INSERT INTO t VALUES(1),(2); DELETE FROM log WHERE a=1; UPDATE t SET a='x' WHERE a=1`);
  }
  const before = stored(path);
  await compactDatabase({ state, apply: true });
  assertEquals(stored(path), before);
  using db = new DatabaseSync(path);
  db.exec("INSERT INTO both VALUES(3)");
  assertEquals(
    db.prepare("SELECT a FROM log").all().map(({ a }) => a),
    [2, 3],
    "The triggers work in the new file",
  );
});

test("a database that cannot be copied exactly is refused before anything is written", async () => {
  for (
    const [sql, reason] of [
      ["CREATE VIRTUAL TABLE words USING fts5(a)", "kind of table: words"],
      ["CREATE TABLE t(a, b AS (a+1))", "columns: t"],
      ["CREATE TABLE t(a, b AS (a+1) STORED)", "columns: t"],
      [
        "CREATE TABLE t(a); CREATE INDEX i ON t(a); INSERT INTO t VALUES(1); ANALYZE",
        "kind of table: sqlite_stat1",
      ],
      ["CREATE TABLE t(rowid,_rowid_,oid)", "row numbers of t"],
    ] as const
  ) {
    const state = await olderState(), path = join(state, "otk.db");
    {
      using db = new DatabaseSync(path);
      db.exec(`${sql}; PRAGMA wal_checkpoint(TRUNCATE)`);
    }
    const original = Deno.readFileSync(path);
    for (const apply of [false, true]) {
      await assertRejects(
        () => compactDatabase({ state, apply }),
        Error,
        reason,
        sql,
      );
    }
    assert(!names(state).some((name) => name.includes("compact")), sql);
    assertEquals(Deno.readFileSync(path), original, sql);
  }
});

test("free space is the available column of df", () => {
  const head = "Filesystem 1024-blocks Used Available Capacity Mounted on\n";
  assertEquals(
    availableBytes(`${head}/dev/vda2 131990064 34603008 91226112 28% /\n`),
    91226112 * 1024,
  );
  assertEquals(
    availableBytes(`${head}//nas/my share 1000 900 -5 101% /mnt/a 1 2 b\n`),
    -5 * 1024,
  );
  assertThrows(() => availableBytes(head), Error, "Unexpected df output");
});

test("a compacted store returns pages freed later", async () => {
  const state = await tempDir("compact-");
  {
    using raw = new DatabaseSync(join(state, "otk.db"));
    raw.exec("PRAGMA journal_mode=WAL; CREATE TABLE older(value)");
  }
  const options = {
    busyms: 0,
    backgroundCheckpoint: false,
    reclaim: { pages: 8, reservePages: 8, intervalMs: 1 },
  };
  async function insertAndDelete(): Promise<[number, number]> {
    const db = new OtkDb(state, [pluginStorageMigrations], options);
    const count = () =>
      Number(db.connection.prepare("PRAGMA page_count").get()!.page_count);
    try {
      db.write(() => {
        const put = db.connection.prepare(
          "INSERT INTO plugin_storage VALUES('dead',?,?)",
        );
        for (let i = 0; i < 200; i++) put.run(String(i), "x".repeat(3900));
      });
      const full = count();
      db.write(() => db.connection.exec("DELETE FROM plugin_storage"));
      for (let turn = 0; turn < 200 && count() > full - 180; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return [full, count()];
    } finally {
      db.close();
    }
  }
  const [older, unchanged] = await insertAndDelete();
  assertEquals(unchanged, older);
  await compactDatabase({ state, apply: true });
  const [full, shrunk] = await insertAndDelete();
  assert(shrunk <= full - 180, `${full} -> ${shrunk}`);
});
