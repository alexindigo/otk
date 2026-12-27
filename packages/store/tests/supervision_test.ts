// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  Finishes,
  finishesMigrations,
  OtkDb,
  Seen,
  type SeenChange,
  seenMigrations,
} from "@otk/store";
import { tempDir, test } from "../../../tests/support/resources.ts";

test("terminal acknowledgements are per-user, monotone, transactional and independent of old observation clocks", async () => {
  const path = await tempDir("supervision-store-");
  let db = new OtkDb(path, [seenMigrations, finishesMigrations], {
    busyms: 5000,
  });
  try {
    const seen = new Seen(db, () => 999999),
      finishes = new Finishes(db, () => 999999);
    seen.mark("alice", "s");
    finishes.record("s");
    assertEquals(seen.tokens().map((row) => row.time), [0]);
    assertEquals(finishes.tokens(), {});
    finishes.observe("s", 100);
    seen.setOpened("alice", "s", true);
    seen.acknowledge("alice", "s", 100);
    finishes.observe("s", 200);
    // Delayed viewing of the old terminal cannot acknowledge the new one.
    assertEquals(seen.acknowledge("alice", "s", 100), 100);
    // Opening can await its visit while a finish acknowledgement overtakes it.
    assertEquals(seen.acknowledge("alice", "s", 0), 100);
    finishes.observe("s", 50);
    assertEquals(finishes.tokens(), { s: 200 });
    assertEquals(seen.tokens().map((row) => [row.user, row.time]), [[
      "alice",
      100,
    ]]);
    assertThrows(() =>
      db.write((tx) => {
        seen.acknowledge("bob", "s", 200, tx);
        throw new Error("rollback");
      })
    );
    assertEquals(seen.tokens().length, 1);
    seen.acknowledge("alice", "s", 200, undefined, "run-a");
    assertEquals(seen.runTerminal("alice", "s", "run-a"), 200);
    assertEquals(seen.runTerminal("alice", "s", "run-b"), 0);
    assertEquals(seen.runTerminal("bob", "s", "run-a"), 0);
    assertThrows(() => seen.acknowledge("alice", "s", -1));
    await db.close();
    db = new OtkDb(path, [seenMigrations, finishesMigrations], {
      busyms: 5000,
    });
    assertEquals(new Finishes(db).tokens(), { s: 200 });
    const restored = new Seen(db);
    assertEquals(restored.runTerminal("alice", "s", "run-a"), 200);
    assertEquals(restored.runTerminal("alice", "s", "run-b"), 0);
    assertEquals(restored.tokens(), [{
      user: "alice",
      session: "s",
      time: 100,
      opened: true,
      openedAt: 999999,
    }]);
    restored.setOpened("alice", "s", false);
    assertEquals(restored.tokens(), [{
      user: "alice",
      session: "s",
      time: 100,
    }]);
  } finally {
    await db.close();
  }
});

test("run acknowledgements persist and publish a monotone terminal", async () => {
  const path = await tempDir("supervision-run-seen-");
  const db = new OtkDb(path, [seenMigrations], { busyms: 5000 });
  try {
    const seen = new Seen(db);
    const changes: SeenChange[] = [];
    seen.listen((change) => changes.push(change));
    const acknowledge = (terminal: number) =>
      seen.acknowledge("alice", "s", terminal, undefined, "run-a");

    assertEquals(acknowledge(200), 200);
    assertEquals(seen.runTerminal("alice", "s", "run-a"), 200);
    assertEquals(acknowledge(207), 207);
    assertEquals(seen.runTerminal("alice", "s", "run-a"), 207);
    assertEquals(acknowledge(199), 207);
    assertEquals(seen.runTerminal("alice", "s", "run-a"), 207);
    assertEquals(seen.runTerminal("alice", "s", "run-b"), 0);
    assertEquals(seen.runTerminal("bob", "s", "run-a"), 0);
    assertEquals(
      changes.map(({ user, session, time, terminal, runID }) => [
        user,
        session,
        time,
        terminal,
        runID,
      ]),
      [
        ["alice", "s", 200, 200, "run-a"],
        ["alice", "s", 207, 207, "run-a"],
        ["alice", "s", 207, 207, "run-a"],
      ],
    );
  } finally {
    await db.close();
  }
});

test("v1 seen/finish upgrades preserve observation clocks without inventing acknowledgements", async () => {
  const path = await tempDir("supervision-upgrade-");
  const old = new OtkDb(
    path,
    [seenMigrations, finishesMigrations].map((feature) => ({
      ...feature,
      migrations: feature.migrations.slice(0, 1),
    })),
    { busyms: 5000 },
  );
  old.connection.exec(
    "INSERT INTO session_seen VALUES('alice','s',999); INSERT INTO session_finishes VALUES('s',1000)",
  );
  await old.close();
  const db = new OtkDb(path, [seenMigrations, finishesMigrations], {
    busyms: 5000,
  });
  try {
    assertEquals(new Seen(db).list("alice"), { s: 999 });
    assertEquals(new Finishes(db).list(), { s: 1000 });
    assertEquals(new Seen(db).tokens().map((row) => row.time), [0]);
    assertEquals(new Finishes(db).tokens(), {});
  } finally {
    await db.close();
  }
});

test("finishes v3 upgrades and retains the newest delivery receipt across reopen", async () => {
  const path = await tempDir("delivery-upgrade-");
  const old = new OtkDb(path, [{
    ...finishesMigrations,
    migrations: finishesMigrations.migrations.slice(0, 2),
  }], { busyms: 5000 });
  try {
    new Finishes(old).observe("helper", 100);
  } finally {
    await old.close();
  }

  const openDb = () => new OtkDb(path, [finishesMigrations], { busyms: 5000 });
  const first = { parentID: "parent", terminal: 100, receipt: "result-a" };
  const latest = {
    parentID: "parent",
    terminal: 200,
    runID: "run-b",
    receipt: "result-b",
  };
  let db = openDb();
  try {
    const finishes = new Finishes(db);
    assertEquals(finishes.tokens(), { helper: 100 });
    assertEquals(finishes.delivery("helper"), undefined);
    assertEquals(finishes.deliveries(), new Map());
    finishes.observeDelivery("helper", first);
    assertEquals(finishes.delivery("helper"), first);

    assertThrows(
      () =>
        db.write((tx) => {
          finishes.observeDelivery("helper", latest, tx);
          throw new Error("rollback delivery");
        }),
      Error,
      "rollback delivery",
    );
    assertEquals(finishes.delivery("helper"), first);

    db.write((tx) => {
      finishes.observeDelivery("helper", { ...latest, receipt: "initial" }, tx);
      finishes.observeDelivery("helper", latest, tx);
    });
    finishes.observeDelivery("helper", first);
    await db.close();

    db = openDb();
    const restored = new Finishes(db);
    assertEquals(restored.tokens(), { helper: 100 });
    assertEquals(restored.delivery("helper"), latest);
    assertEquals(restored.deliveries(), new Map([["helper", latest]]));
    restored.withdrawDelivery("other");
    assertEquals(restored.delivery("helper"), latest);
    restored.withdrawDelivery("helper");
    assertEquals(restored.deliveries(), new Map());
    assertEquals(restored.tokens(), { helper: 100 });
    restored.observeDelivery("helper", first);
    assertEquals(restored.delivery("helper"), first);
  } finally {
    await db.close();
  }
});

test("seen v5 upgrade retains untimed Open marks and persists distinct Open clocks", async () => {
  const path = await tempDir("seen-open-upgrade-");
  const old = new OtkDb(path, [{
    ...seenMigrations,
    migrations: seenMigrations.migrations.slice(0, 5),
  }], { busyms: 5000 });
  old.connection.exec(
    "INSERT INTO session_seen(user,session,time,opened,open_generation) VALUES('alice','legacy',37,1,1)",
  );
  await old.close();

  const openDb = () => new OtkDb(path, [seenMigrations], { busyms: 5000 });
  let now = 100;
  let db = openDb();
  try {
    let seen = new Seen(db, () => now);
    assertEquals(seen.tokens(), [{
      user: "alice",
      session: "legacy",
      time: 0,
      opened: true,
    }]);
    seen.setOpened("alice", "new", true);
    seen.acknowledge("alice", "new", 900);
    await db.close();

    db = openDb();
    seen = new Seen(db, () => now);
    const current = () => seen.tokens().find((row) => row.session === "new");
    const firstOpen = {
      user: "alice",
      session: "new",
      time: 900,
      opened: true,
      openedAt: 100,
    };
    assertEquals(current(), firstOpen);
    now = 150;
    seen.setOpened("alice", "new", true);
    assertEquals(current(), firstOpen);
    now = 200;
    seen.setOpened("alice", "new", false);
    assertEquals(current(), { user: "alice", session: "new", time: 900 });
    seen.setOpened("alice", "new", true);
    const reopened = { ...firstOpen, openedAt: 200 };
    assertEquals(current(), reopened);
  } finally {
    await db.close();
  }
});
