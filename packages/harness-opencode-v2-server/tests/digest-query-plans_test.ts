// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";

Deno.test("V2 readiness SQL on OTK-owned tables searches one session, never the population", async () => {
  const store = new DatabaseSync(":memory:");
  try {
    for (const migration of opencodeV2DigestMigrations.migrations) {
      store.exec(await Deno.readTextFile(migration.sql));
    }
    const source = await Deno.readTextFile(
      new URL("../digest.ts", import.meta.url),
    );
    // Fixed statement shapes only; templated shapes are composed elsewhere.
    const statements = [
      ...source.matchAll(/\.prepare\(\s*"((?:[^"\\]|\\.)*)"/g),
    ].map((match) => JSON.parse(`"${match[1]}"`) as string)
      .filter((sql) => /\bopcv2_(?:transcript|pending)/.test(sql));
    assert(statements.length >= 20, `found ${statements.length}`);
    for (const sql of statements) {
      const plan = store.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
        .map((row) => String(row.detail)).join("\n");
      assert(
        !/\bSCAN\b/.test(plan.replace(/SCAN json_each[^\n]*/g, "")),
        `${sql}\n${plan}`,
      );
      // Any ordering is bounded by one session's rows.
      if (plan) assert(/session_id=\?/.test(plan), `${sql}\n${plan}`);
    }
  } finally {
    store.close();
  }
});

Deno.test("V2 reconcile reads search one native session by key, never the population", async () => {
  const native = new DatabaseSync(":memory:");
  try {
    // Stock opencode v2.5.1 shapes of the tables these reads touch.
    native.exec(
      "CREATE TABLE session_message(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,seq INTEGER NOT NULL,time_created INTEGER,data TEXT); CREATE INDEX session_message_session_seq_idx ON session_message(session_id,seq); CREATE TABLE event_sequence(aggregate_id TEXT PRIMARY KEY NOT NULL,seq INTEGER NOT NULL); CREATE TABLE event(id TEXT PRIMARY KEY,aggregate_id TEXT NOT NULL,seq INTEGER NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL); CREATE UNIQUE INDEX event_aggregate_seq_idx ON event(aggregate_id,seq)",
    );
    const sources = await Promise.all(
      ["../native-db.ts", "../digest.ts"].map((path) =>
        Deno.readTextFile(new URL(path, import.meta.url))
      ),
    );
    const statements = sources.flatMap((source) =>
      [...source.matchAll(/\.prepare\(\s*"((?:[^"\\]|\\.)*)"/g)]
        .map((match) => JSON.parse(`"${match[1]}"`) as string)
    ).filter((sql) =>
      /FROM event_sequence WHERE aggregate_id IN|FROM event WHERE aggregate_id=\?|FROM session_message WHERE session_id=\? AND seq>\?/
        .test(sql)
    );
    assertEquals(statements.length, 3);
    for (const sql of statements) {
      const plan = native.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
        .map((row) => String(row.detail)).join("\n");
      assert(
        !/\bSCAN\b/.test(plan.replace(/SCAN json_each[^\n]*/g, "")),
        `${sql}\n${plan}`,
      );
      assert(!/TEMP B-TREE/.test(plan), `${sql}\n${plan}`);
    }
  } finally {
    native.close();
  }
});
