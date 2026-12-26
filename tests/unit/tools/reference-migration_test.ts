// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { OtkDb, seenMigrations } from "@otk/store";
import { openApplicationStore } from "../../../core/application-store.ts";
import { parseMigrationArgs } from "../../../tools/migrations/cli.ts";
import { nativeCommand } from "../../support/native-environment.ts";
import { tempDir, test } from "../../support/resources.ts";
import scenario from "../../fixtures/reference-migration.json" with {
  type: "json",
};

async function run(state: string, tool: string, ...args: string[]) {
  const output = await nativeCommand(Deno.execPath(), {
    args: [
      "run",
      "-A",
      fromFileUrl(new URL("../../../main.ts", import.meta.url)),
      "migrate",
      tool,
      "--state",
      state,
      ...args,
    ],
    env: {
      HOME: state,
      TMPDIR: Deno.env.get("TMPDIR")!,
      DENO_DIR: Deno.env.get("DENO_DIR") ?? join(
        Deno.env.get("XDG_CACHE_HOME") ?? join(Deno.env.get("HOME")!, ".cache"),
        "deno",
      ),
      OTK_CONFIG: join(state, "intentionally-missing.toml"),
    },
  }).output();
  const decoder = new TextDecoder();
  return {
    code: output.code,
    stdout: decoder.decode(output.stdout),
    stderr: decoder.decode(output.stderr),
  };
}

function seen(state: string): string[] {
  using db = new DatabaseSync(join(state, "otk.db"), { readOnly: true });
  return db.prepare("SELECT session FROM session_seen ORDER BY session").all()
    .map(function id(row) {
      return String(row.session);
    });
}

function readReferences(state: string) {
  using db = new DatabaseSync(join(state, "otk.db"), { readOnly: true });
  const expressions = [
    "SELECT session AS id FROM task_sessions",
    "SELECT session AS id FROM session_finishes",
    "SELECT session AS id FROM permission_auto",
    "SELECT scope_session AS id FROM request_receipts",
    "SELECT json_extract(receipt_json,'$.id') AS id FROM request_receipts",
    "SELECT json_extract(value,'$.projectLocations[0].sessionID') AS id FROM prefs WHERE key='shellLayout'",
  ];
  return expressions.map(function read(sql) {
    return db.prepare(sql).get()!.id;
  });
}

test("migration arguments require explicit files and an explicit apply", () => {
  assertEquals(parseMigrationArgs([scenario.legacy, "--state", "fixture"]), {
    tool: scenario.legacy,
    state: "fixture",
    native: undefined,
    apply: false,
  });
  assertEquals(
    parseMigrationArgs([
      scenario.transition,
      "--state",
      "fixture",
      scenario.nativeOption,
      "native.db",
      "--apply",
    ]),
    {
      tool: scenario.transition,
      state: "fixture",
      native: "native.db",
      apply: true,
    },
  );
  for (
    const args of [
      [scenario.legacy],
      [scenario.legacy, "--state", "fixture", "--apply", "--apply"],
      [scenario.transition, "--state", "fixture"],
    ]
  ) assertThrows(() => parseMigrationArgs(args), Error, "Usage: otk migrate");
});

test("the migration command refuses a held state lock without touching data", async () => {
  const state = await tempDir("migration-held-");
  using lock = await Deno.open(join(state, "otk.lock"), {
    createNew: true,
    write: true,
  });
  await lock.lock(true);
  const result = await run(state, scenario.legacy, "--apply");
  assertEquals(result.code, 1);
  assertStringIncludes(result.stderr, "Stop OTK first");
  assertEquals(
    await Array.fromAsync(Deno.readDir(state)).then(function names(entries) {
      return entries.map((entry) => entry.name).sort();
    }),
    ["otk.lock"],
  );
});

test("the legacy migration previews on a copy and explicitly applies the same transition", async () => {
  const preview = await tempDir("migration-preview-");
  const apply = await tempDir("migration-apply-");
  const db = new OtkDb(preview, [seenMigrations], { busyms: 0 });
  try {
    db.connection.prepare(
      "INSERT INTO session_seen(user,session,time) VALUES('local',?,1)",
    )
      .run(scenario.nativeID);
  } finally {
    await db.close();
  }
  const original = await Deno.readFile(join(preview, "otk.db"));
  await Deno.copyFile(join(preview, "otk.db"), join(apply, "otk.db"));

  const dryRun = await run(preview, scenario.legacy);
  assertEquals(dryRun.code, 0, dryRun.stderr);
  assertStringIncludes(dryRun.stdout, '"rewritten":1');
  assertEquals(await Deno.readFile(join(preview, "otk.db")), original);
  assertEquals(seen(preview), [scenario.nativeID]);

  const applied = await run(apply, scenario.legacy, "--apply");
  assertEquals(applied.code, 0, applied.stderr);
  assertStringIncludes(applied.stdout, '"rewritten":1');
  assertEquals(seen(apply), [scenario.sourceID]);
  const backups = await Array.fromAsync(Deno.readDir(join(apply, "backups")));
  assertEquals(backups.length, 1);
  const backup = join(apply, "backups", backups[0].name);
  assertStringIncludes(applied.stdout, backup);
  assertEquals(await Deno.readFile(join(backup, "otk.db")), original);
});

test("the migration backs up a stopped WAL and uses its committed rows", async () => {
  const writer = await tempDir("migration-writer-");
  const state = await tempDir("migration-with-wal-");
  const names = ["otk.db", "otk.db-wal", "otk.db-shm"];
  const store = openApplicationStore(writer, { busyms: 0 });
  try {
    store.connection.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    store.connection.prepare(
      "INSERT INTO session_seen(user,session,time) VALUES('local',?,1)",
    )
      .run(scenario.nativeID);
    // Export the stopped writer's on-disk image with the committed WAL still present.
    for (const file of names) {
      await Deno.copyFile(join(writer, file), join(state, file));
    }
  } finally {
    await store.close();
  }
  const original = await Promise.all(
    names.map((file) => Deno.readFile(join(state, file))),
  );
  const applied = await run(state, scenario.legacy, "--apply");
  assertEquals(applied.code, 0, applied.stderr);
  assertEquals(seen(state), [scenario.sourceID]);
  const [backup] = await Array.fromAsync(Deno.readDir(join(state, "backups")));
  for (const [index, file] of names.entries()) {
    assertEquals(
      await Deno.readFile(join(state, "backups", backup.name, file)),
      original[index],
    );
  }
});

test("V2 proven reference upgrade previews a matched native witness and leaves unproven IDs", async () => {
  const root = await tempDir("migration-proof-");
  const state = join(root, "state");
  const path = join(root, "native.db");
  {
    using native = new DatabaseSync(path);
    native.exec(`CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT);
      INSERT INTO project VALUES ('p','/fixture/project');
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, project_id TEXT, directory TEXT,
        parent_id TEXT, time_created INTEGER, time_updated INTEGER);
      CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER);`);
    native.prepare(
      "INSERT INTO session_v2 VALUES (?,'p','/fixture/project',NULL,1,1)",
    )
      .run(scenario.nativeID);
    native.prepare("INSERT INTO session VALUES (?,'/fixture/project',1)")
      .run(scenario.nativeID);
  }
  const store = openApplicationStore(state, { busyms: 0 });
  try {
    const seed = store.connection.prepare(
      "INSERT INTO session_seen(user, session, time) VALUES('local', ?, 1)",
    );
    seed.run(scenario.sourceID);
    seed.run(scenario.unprovenID);
    const id = scenario.sourceID;
    store.connection.exec(
      "INSERT INTO tasks VALUES('task','/repo','Keep order',7)",
    );
    store.connection.prepare("INSERT INTO task_sessions VALUES('task',?,3)")
      .run(id);
    store.connection.prepare(
      "INSERT INTO session_finishes(session,time) VALUES(?,15)",
    ).run(id);
    store.connection.prepare("INSERT INTO permission_auto VALUES(?)").run(id);
    store.connection.prepare(`INSERT INTO request_receipts(
      principal,client_id,intent_key,window_id,method,fingerprint,execution,state,
      seq,accepted_at,updated_at,retention_until,dispatched_at,scope_session,
      scope_resource,receipt_kind,receipt_json
    ) VALUES('alice','client','intent','window','method','fingerprint','native',
      'reconciling',1,2,3,4,5,?,?,'session-created',?)`)
      .run(id, id, JSON.stringify({ id, title: id }));
    store.connection.prepare("INSERT INTO prefs VALUES ('shellLayout',?,19)")
      .run(
        JSON.stringify({
          projectLocations: [{ sidecarId: "local", sessionID: id }],
        }),
      );
  } finally {
    await store.close();
  }
  const nativeBytes = await Deno.readFile(path);
  const preview = await run(
    state,
    scenario.transition,
    scenario.nativeOption,
    path,
  );
  assertEquals(preview.code, 0, preview.stderr);
  assertStringIncludes(preview.stdout, '"proven":1,"unproven":1,"rewritten":1');
  assertStringIncludes(preview.stdout, '"projectRoots":["/fixture/project"]');
  assertEquals(seen(state), [scenario.sourceID, scenario.unprovenID].sort());
  assertEquals(readReferences(state), Array(6).fill(scenario.sourceID));
  const applied = await run(
    state,
    scenario.transition,
    scenario.nativeOption,
    path,
    "--apply",
  );
  assertEquals(applied.code, 0, applied.stderr);
  assertEquals(seen(state), [scenario.targetID, scenario.unprovenID].sort());
  assertEquals(readReferences(state), Array(6).fill(scenario.targetID));
  const repeated = await run(
    state,
    scenario.transition,
    scenario.nativeOption,
    path,
    "--apply",
  );
  assertEquals(repeated.code, 0, repeated.stderr);
  assertStringIncludes(repeated.stdout, '"rewritten":0');
  assertEquals(await Deno.readFile(path), nativeBytes);

  const collision = join(root, "collision");
  const conflicting = openApplicationStore(collision, { busyms: 0 });
  try {
    const insert = conflicting.connection.prepare(
      "INSERT INTO session_seen(user, session, time) VALUES('local', ?, 1)",
    );
    insert.run(scenario.sourceID);
    insert.run(scenario.targetID);
  } finally {
    await conflicting.close();
  }
  const rejected = await run(
    collision,
    scenario.transition,
    scenario.nativeOption,
    path,
    "--apply",
  );
  assertEquals(rejected.code, 1);
  assertStringIncludes(rejected.stdout, '"rewritten":0,"collisionsRejected":1');
  assertEquals(seen(collision), [scenario.sourceID, scenario.targetID].sort());
});
