// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { OtkDb } from "../db.ts";
import {
  Finishes,
  finishesMigrations,
  readFinishTime,
  readFinishTimes,
  readFinishTokens,
} from "../features/finishes.ts";
import {
  readSessionOwner,
  readSessionPlacement,
  SessionOwners,
  sessionOwnersMigrations,
} from "../features/session-owners.ts";
import { WalReader } from "../wal-reader.ts";

test("projections keep first ownership and highest terminal", async function projectionRanking() {
  const path = await tempDir("projection-ranking-");
  const db = new OtkDb(path, [sessionOwnersMigrations, finishesMigrations], {
    busyms: 0,
  });
  try {
    const owners = new SessionOwners(db);
    const finishes = new Finishes(db);
    const placement = { kind: "container-custom", source: "one" } as const;
    owners.claim("first", ["s"], 100);
    assertEquals(owners.claim("second", ["child", "s"], 200), {
      id: "s",
      owner: "first",
    });
    owners.recordPlacement("s", "second", {
      kind: "host-default",
      source: "x",
    });
    assertEquals(owners.placement("s"), undefined);
    owners.recordPlacement("s", "first", placement);
    owners.recordPlacement("s", "first", { kind: "host-default", source: "x" });
    for (const token of [100, 200, 50, 200]) finishes.observe("s", token);
    const reader = new WalReader(path, 0);
    try {
      assertEquals(readSessionOwner(reader.queries, "s"), "first");
      assertEquals(readSessionOwner(reader.queries, "child"), undefined);
      assertEquals(readSessionPlacement(reader.queries, "s"), placement);
      assertEquals(readFinishTokens(reader.queries), { s: 200 });
    } finally {
      reader.close();
    }
  } finally {
    db.close();
  }
});

test("legacy finish times are not tokens", async function legacyFinishTokens() {
  const path = await tempDir("projection-legacy-");
  const old = new OtkDb(path, [{
    ...finishesMigrations,
    migrations: finishesMigrations.migrations.slice(0, 1),
  }], { busyms: 0 });
  try {
    old.connection.prepare("INSERT INTO session_finishes VALUES(?,?)").run(
      "legacy",
      1000,
    );
  } finally {
    old.close();
  }
  const upgraded = new OtkDb(path, [finishesMigrations], { busyms: 0 });
  try {
    const reader = new WalReader(path, 0);
    try {
      assertEquals(readFinishTime(reader.queries, "legacy"), 1000);
      assertEquals(readFinishTimes(reader.queries), { legacy: 1000 });
      assertEquals(readFinishTokens(reader.queries), {});
      new Finishes(upgraded).observe("legacy", 42);
      assertEquals(readFinishTime(reader.queries, "legacy"), 1000);
      assertEquals(readFinishTokens(reader.queries), { legacy: 42 });
    } finally {
      reader.close();
    }
  } finally {
    upgraded.close();
  }
});

test("synchronous and WAL projections agree after commit", async function walReadParity() {
  const path = await tempDir("projection-wal-");
  const db = new OtkDb(path, [sessionOwnersMigrations, finishesMigrations], {
    busyms: 0,
  });
  try {
    const owners = new SessionOwners(db);
    const finishes = new Finishes(db, () => 99);
    const reader = new WalReader(path, 0);
    try {
      const q = reader.queries;
      const placement = { kind: "host-custom", source: "/checkout" } as const;
      owners.claim("host", ["placed"], 1);
      owners.recordPlacement("placed", "host", placement);
      db.write((tx) => {
        owners.claim("host", ["unplaced"], 2, tx);
        finishes.record("placed", tx);
        finishes.observe("unplaced", 7, tx);
        assertEquals(owners.get("unplaced"), "host");
        assertEquals(finishes.time("placed"), 99);
        assertEquals(readSessionOwner(q, "unplaced"), undefined);
        assertEquals(readFinishTime(q, "placed"), 0);
        assertEquals(readFinishTokens(q), {});
      });

      for (const id of ["placed", "unplaced", "absent'quote"]) {
        assertEquals(readSessionOwner(q, id), owners.get(id));
        assertEquals(readSessionPlacement(q, id), owners.placement(id));
        assertEquals(readFinishTime(q, id), finishes.time(id));
      }
      assertEquals(readFinishTimes(q), finishes.list());
      assertEquals(readFinishTokens(q), finishes.tokens());
      assertThrows(() => readFinishTime(q, ""), Error, "Invalid metadata key");
    } finally {
      reader.close();
    }
  } finally {
    db.close();
  }
});
