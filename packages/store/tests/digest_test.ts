// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  DigestDb,
  digestMigrations,
  DigestStore,
  digestWorkerDbOptions,
  OtkDb,
} from "@otk/store";
import { tempDir, test } from "../../../tests/support/resources.ts";

test("retained startup page reads only matching visible rows without native inventory", async () => {
  const root = await tempDir("retained-page-");
  const db = new DigestDb(root, [digestMigrations], { busyms: 100 });
  try {
    db.connection.exec(`INSERT INTO digest_sessions
       (id,provider,parent_id,directory,project_id,title,time_created,time_updated,archived,state,deleted_at,deleted_how)
       VALUES ('one','test',NULL,'/p','p','Shared One',1,2,0,'ready',NULL,NULL),
              ('two','test',NULL,'/p','p','Shared Two',1,2,0,'ready',NULL,NULL),
              ('child','test','one','/other','p','Child',1,3,0,'ready',NULL,NULL),
              ('dead','test',NULL,'/p','p','Shared Deleted',1,9,0,'ready',9,'otk'),
              ('archive','test',NULL,'/p','p','Shared Archive',1,8,1,'ready',NULL,NULL),
              ('foreign','other',NULL,'/p','p','Shared Foreign',1,8,0,'ready',NULL,NULL)`);
    assertEquals(
      new DigestStore(db).retainedPage("test", {
        directory: "/p",
        parentID: null,
        query: "shared",
        limit: 1,
      }).map(({ id }) => id),
      ["two"],
    );
    assertEquals(
      new DigestStore(db).retainedPage("test", {
        directory: "/p",
        parentID: "one",
      }).map(({ id }) => id),
      ["child"],
    );
  } finally {
    await db.close();
  }
});

test("digest storage is separate, private, metadata-only and independently durable", async () => {
  const root = await tempDir("digest-");
  const user = new OtkDb(root, [], { busyms: 5000 });
  user.connection.exec(
    "CREATE TABLE user_data(value TEXT); INSERT INTO user_data VALUES('keep')",
  );
  const db = new DigestDb(root, [digestMigrations], { busyms: 100 });
  const store = new DigestStore(db);
  const columns = db.connection.prepare("PRAGMA table_info(digest_sessions)")
    .all().map((row) => row.name);
  assert(
    !columns.some((name) =>
      /(^|_)(body|text|parts|payload|json)($|_)/.test(String(name))
    ),
  );
  assertEquals(
    db.connection.prepare("PRAGMA busy_timeout").get()!.timeout,
    100,
  );
  assertEquals(
    db.connection.prepare("PRAGMA foreign_keys").get()!.foreign_keys,
    1,
  );
  assertEquals(Deno.statSync(join(root, "digest.db")).mode! & 0o777, 0o600);
  const session = {
    timing_meta: null,
    result_meta: null,
    last_result_meta: null,
    last_call_id: null,
    id: "tstv1-one",
    provider: "test-v1",
    parent_id: null,
    directory: "/p",
    project_id: "p",
    title: "One",
    time_created: 1,
    time_updated: 2,
    archived: 0,
    message_count: null,
    call_count: null,
    cost: null,
    input: null,
    output: null,
    reasoning: null,
    cache_read: null,
    cache_write: null,
    time_start: null,
    time_end: null,
    context_peak: null,
    last_agent: null,
    last_provider: null,
    last_model: null,
    context_input: null,
    context_output: null,
    context_reasoning: null,
    context_cache_read: null,
    context_cache_write: null,
    state: "digesting" as const,
    revision: 0,
    digested_at: null,
    native_updated_at: null,
    deleted_at: null,
    deleted_how: null,
  };
  store.commit({
    sessions: [session],
    turns: { upsert: [], remove: [] },
    bookkeeping: [],
  });
  assertThrows(
    () =>
      store.transaction(() => {
        store.markDeleted([session.id], 123, "provider");
        throw new Error("rollback");
      }),
    Error,
    "rollback",
  );
  assertEquals(store.summary([session.id]), [session]);
  assertThrows(() =>
    store.commit({
      sessions: [{ ...session, input: -1 }],
      turns: { upsert: [], remove: [] },
      bookkeeping: [],
    })
  );
  store.markDeleted([session.id], 123, "provider");
  await db.close();
  const reopened = new DigestDb(root, [digestMigrations], { busyms: 100 });
  const durable = new DigestStore(reopened);
  assertEquals(durable.catalog("test-v1", "", 10)[0].deleted_at, 123);
  durable.resurrect([session.id]);
  assertEquals(durable.summary([session.id])[0].deleted_at, null);
  const other = { ...session, id: "tstv1-two" };
  const turn = {
    session_id: session.id,
    turn_id: "shared-turn",
    call_count: 1,
    cost: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cache_read: 0,
    cache_write: 0,
    time_start: null,
    time_end: null,
    context_peak: 0,
    revision: 1,
  };
  durable.commit({
    sessions: [other],
    turns: { upsert: [turn, { ...turn, session_id: other.id }], remove: [] },
    bookkeeping: [],
  });
  const first = durable.turns([session.id, other.id], "", 1);
  const second = durable.turns(
    [session.id, other.id],
    JSON.stringify([first[0].turn_id, first[0].session_id]),
    1,
  );
  assertEquals([first[0].session_id, second[0]?.session_id], [
    session.id,
    other.id,
  ]);
  assertEquals(
    user.connection.prepare("SELECT value FROM user_data").get()!.value,
    "keep",
  );
  await reopened.close();
  await user.close();
});

test("DigestDb supports worker background WAL checkpointing and sets journal_size_limit", async () => {
  assertEquals(digestWorkerDbOptions({ busyms: 0 }).backgroundCheckpoint, true);
  assertEquals(
    digestWorkerDbOptions({ busyms: 0, backgroundCheckpoint: false })
      .backgroundCheckpoint,
    false,
  );
  const root = await tempDir("digest-checkpoint-");
  const db = new DigestDb(
    root,
    [digestMigrations],
    digestWorkerDbOptions({ busyms: 100 }),
  );
  try {
    assert(db.checkpointer !== undefined, "DigestDb should spawn checkpointer");
    const limit = db.connection.prepare("PRAGMA journal_size_limit").get() as
      | Record<string, unknown>
      | undefined;
    assertEquals(Number(limit?.journal_size_limit), 64 * 1024 * 1024);
  } finally {
    await db.close();
  }
});
