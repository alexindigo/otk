// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch, assertThrows } from "@std/assert";
import type { SQLInputValue } from "node:sqlite";
import {
  OtkDb,
  type PermissionChange,
  permissionMigrations,
  PermissionStore,
} from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import { fixture } from "./support.ts";

function start(
  store: PermissionStore,
  requestID: string,
  source: "auto" | "manual" = "auto",
  ancestors: string[] = [],
): number {
  return store.start({
    session: "child",
    requestID,
    request: "{}",
    reply: "once",
    source,
  }, ancestors);
}

test("permission watermark and manual-start lookup distinguish persisted outcomes", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db);
  try {
    assertEquals(store.latestActivityID(), 0);
    const auto = start(store, "auto");
    assertEquals(store.unconfirmedManual("child", "auto"), false);
    const manual = start(store, "manual", "manual");
    assertEquals(store.latestActivityID(), manual);
    assertEquals(store.unconfirmedManual("child", "manual"), true);
    store.finish(manual, { outcome: "confirmed" });
    assertEquals(store.unconfirmedManual("child", "manual"), false);
    const failed = start(store, "failed", "manual");
    store.finish(failed, { outcome: "failed", error: "refused" });
    assertEquals(store.unconfirmedManual("child", "failed"), false);
    assertEquals(store.unconfirmedManual("child", "missing"), false);
    store.retireAutoStarts("child", "auto", { error: "interrupted" });
    assertEquals(store.latestActivityID(), failed);
    assertEquals(store.list(["child"], undefined, 100).at(-1)!.id, auto);
  } finally {
    await db.close();
  }
});

test("permission states classify only solely pre-boot auto starts as orphaned", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db);
  try {
    start(store, "old-auto");
    start(store, "old-manual", "manual");
    start(store, "mixed");
    start(store, "mixed", "manual");
    start(store, "mixed-auto");
    start(store, "confirmed");
    const confirmed = start(store, "confirmed", "manual");
    store.finish(confirmed, { outcome: "confirmed" });
    const failed = start(store, "failed");
    store.finish(failed, { outcome: "failed", error: "refused" });
    const watermark = store.latestActivityID();
    start(store, "new-auto");
    start(store, "mixed-auto");
    const requests = [
      "old-auto",
      "old-manual",
      "mixed",
      "mixed-auto",
      "confirmed",
      "failed",
      "new-auto",
      "missing",
    ].map((requestID) => ({ session: "child", requestID }));
    const states = store.states(requests, watermark);
    assertEquals(
      requests.map((r) => states[JSON.stringify([r.session, r.requestID])]),
      [
        "orphaned-auto",
        "started",
        "started",
        "started",
        "confirmed",
        undefined,
        "started",
        undefined,
      ],
    );
    assertEquals(store.states(requests), store.states(requests, 0));
    assertEquals(
      store.states(requests)[JSON.stringify(["child", "old-auto"])],
      "started",
    );
    assertEquals(store.states([], watermark), {});
  } finally {
    await db.close();
  }
});

test("retiring auto starts is bounded, atomic and notifies every historical family", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db);
  try {
    const first = start(store, "ask", "auto", ["a-root"]);
    const second = start(store, "ask", "auto", ["z-root"]);
    const manual = start(store, "ask", "manual");
    const confirmed = start(store, "ask");
    store.finish(confirmed, { outcome: "confirmed" });
    const failed = start(store, "ask");
    store.finish(failed, { outcome: "failed", error: "already failed" });
    const late = start(store, "ask");
    const other = start(store, "other");
    const changes: PermissionChange[] = [];
    store.listen((change) => changes.push(change));
    const failure = { error: "interrupted", failure: '{"code":"interrupted"}' };
    assertThrows(() =>
      db.write((tx) => {
        assertEquals(
          store.retireAutoStarts(
            "child",
            "ask",
            { ...failure, maxID: second },
            tx,
          ),
          2,
        );
        assertEquals(changes, []);
        throw new Error("rollback");
      })
    );
    assertEquals(changes, []);
    assertEquals(
      store.retireAutoStarts("child", "ask", { ...failure, maxID: second }),
      2,
    );
    assertEquals(changes, [{
      kind: "activity",
      sessions: ["a-root", "child", "z-root"],
      requests: [{ session: "child", requestID: "ask", outcome: "failed" }],
    }]);
    const rows = new Map(
      store.list(["child"], undefined, 100).map((r) => [
        r.id,
        r,
      ]),
    );
    for (const id of [first, second]) {
      assertEquals(
        [rows.get(id)!.outcome, rows.get(id)!.error, rows.get(id)!.failure],
        ["failed", failure.error, failure.failure],
      );
    }
    assertEquals(
      [manual, confirmed, failed, late, other].map((id) =>
        rows.get(id)!.outcome
      ),
      ["started", "confirmed", "failed", "started", "started"],
    );
    assertEquals(
      store.retireAutoStarts("child", "ask", failure),
      1,
    );
    assertEquals(store.unconfirmedManual("child", "ask"), true);
    assertEquals(store.retireAutoStarts("child", "ask", failure), 0);
    assertEquals(changes.length, 2, "No-op retirement emits nothing");
  } finally {
    await db.close();
  }
});

test("permission states keep failed manual rows as manual fallback while failed auto stays retryable", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db);
  try {
    const failedManual = start(store, "failed-manual", "manual");
    store.finish(failedManual, { outcome: "failed", error: "still pending" });
    const failedAuto = start(store, "failed-auto", "auto");
    store.finish(failedAuto, { outcome: "failed", error: "refused" });
    const confirmedManual = start(store, "confirmed-over-failed", "manual");
    store.finish(confirmedManual, {
      outcome: "failed",
      error: "still pending",
    });
    const confirmedAfter = start(store, "confirmed-over-failed", "manual");
    store.finish(confirmedAfter, { outcome: "confirmed" });
    const watermark = store.latestActivityID();
    const requests = [
      { session: "child", requestID: "failed-manual" },
      { session: "child", requestID: "failed-auto" },
      { session: "child", requestID: "confirmed-over-failed" },
    ];
    const states = store.states(requests, watermark);
    assertEquals(
      requests.map((r) => states[JSON.stringify([r.session, r.requestID])]),
      ["started", undefined, "confirmed"],
    );
    assertEquals(store.unconfirmedManual("child", "failed-manual"), false);
  } finally {
    await db.close();
  }
});

test("retireManualStart retires only the exact owner, preserves others, rolls back atomically, and merges families", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db);
  try {
    const ownerA = JSON.stringify(["permission-reply", "c1", "k1", "w1", null]);
    const ownerB = JSON.stringify(["permission-reply", "c2", "k2", "w2", null]);
    const target1 = store.start({
      session: "child",
      requestID: "ask",
      request: "{}",
      reply: "once",
      source: "manual",
      owner: ownerA,
    }, ["z-root"]);
    const target2 = store.start({
      session: "child",
      requestID: "ask",
      request: "{}",
      reply: "once",
      source: "manual",
      owner: ownerA,
    }, ["a-root"]);
    const otherOwner = store.start({
      session: "child",
      requestID: "ask",
      request: "{}",
      reply: "once",
      source: "manual",
      owner: ownerB,
    });
    const autoRow = store.start({
      session: "child",
      requestID: "ask",
      request: "{}",
      reply: "once",
      source: "auto",
      owner: ownerA,
    });
    const confirmedRow = store.start({
      session: "child",
      requestID: "ask",
      request: "{}",
      reply: "once",
      source: "manual",
      owner: ownerA,
    });
    store.finish(confirmedRow, { outcome: "confirmed" });
    const alreadyFailed = store.start({
      session: "child",
      requestID: "ask",
      request: "{}",
      reply: "once",
      source: "manual",
      owner: ownerA,
    });
    store.finish(alreadyFailed, { outcome: "failed", error: "old error" });
    const otherRequest = store.start({
      session: "child",
      requestID: "other",
      request: "{}",
      reply: "once",
      source: "manual",
      owner: ownerA,
    });

    const changes: PermissionChange[] = [];
    store.listen((change) => changes.push(change));
    const failure = {
      error: "The permission is still pending.",
      failure: '{"code":"permission.still-pending"}',
    };

    assertThrows(() =>
      db.write((tx) => {
        assertEquals(
          store.retireManualStart("child", "ask", ownerA, failure, tx),
          2,
        );
        assertEquals(changes, []);
        throw new Error("rollback");
      })
    );
    assertEquals(changes, []);

    assertEquals(store.retireManualStart("child", "ask", ownerA, failure), 2);
    assertEquals(changes, [{
      kind: "activity",
      sessions: ["a-root", "child", "z-root"],
      requests: [{ session: "child", requestID: "ask", outcome: "failed" }],
    }]);

    const rows = new Map(
      store.list(["child"], undefined, 100).map((r) => [r.id, r]),
    );
    for (const id of [target1, target2]) {
      assertEquals(
        [rows.get(id)!.outcome, rows.get(id)!.error, rows.get(id)!.failure],
        ["failed", failure.error, failure.failure],
      );
    }
    assertEquals(
      [otherOwner, autoRow, confirmedRow, alreadyFailed, otherRequest].map((
        id,
      ) => rows.get(id)!.outcome),
      ["started", "started", "confirmed", "failed", "started"],
    );
    assertEquals(rows.get(alreadyFailed)!.error, "old error");

    assertEquals(store.retireManualStart("child", "ask", ownerA, failure), 0);
    assertEquals(changes.length, 1, "No-op manual retirement emits nothing");
  } finally {
    await db.close();
  }
});

/** Capture and explain the actual prepared SQL used by the public method. */
function queryPlan(
  db: OtkDb,
  prefix: string,
  params: SQLInputValue[],
  run: () => unknown,
): string[] {
  const prepare = db.connection.prepare;
  const queries: string[] = [];
  db.connection.prepare = function (sql) {
    if (sql.startsWith(prefix)) queries.push(sql);
    return prepare.call(this, sql);
  };
  try {
    run();
  } finally {
    db.connection.prepare = prepare;
  }
  assertEquals(queries.length, 1);
  return db.connection.prepare(`EXPLAIN QUERY PLAN ${queries[0]}`)
    .all(...params).map((row) => String(row.detail));
}

test("permission recovery queries seek the existing request index and primary key", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db);
  try {
    start(store, "ask");
    const watermark = store.latestActivityID();
    const wanted = [{ session: "child", requestID: "ask" }];
    const plans = [
      queryPlan(
        db,
        "SELECT a.session,a.request_id",
        [watermark, watermark, JSON.stringify(wanted)],
        () => store.states(wanted, watermark),
      ),
      queryPlan(
        db,
        "SELECT 1 FROM permission_activity",
        ["child", "ask"],
        () => store.unconfirmedManual("child", "ask"),
      ),
      queryPlan(
        db,
        "SELECT id FROM permission_activity",
        ["child", "ask", watermark],
        () =>
          store.retireAutoStarts("child", "ask", {
            error: "interrupted",
            maxID: watermark,
          }),
      ),
      queryPlan(
        db,
        "SELECT id FROM permission_activity",
        ["child", "ask"],
        () => store.retireAutoStarts("child", "ask", { error: "superseded" }),
      ),
      queryPlan(
        db,
        "SELECT id FROM permission_activity",
        ["child", "ask", "owner-key"],
        () =>
          store.retireManualStart("child", "ask", "owner-key", {
            error: "still pending",
          }),
      ),
    ];
    for (const plan of plans) {
      assert(
        plan.some((line) =>
          /\bSEARCH (?:a|permission_activity) USING (?:COVERING )?INDEX permission_activity_request\b/
            .test(line)
        ),
        plan.join("\n"),
      );
      assert(
        !plan.some((line) => /\bSCAN (?:a|permission_activity)\b/.test(line)),
        plan.join("\n"),
      );
    }
    const maxPlan = queryPlan(
      db,
      "SELECT COALESCE(MAX(id)",
      [],
      () => store.latestActivityID(),
    );
    assertMatch(maxPlan.join("\n"), /\bSEARCH permission_activity\b/);
    assert(!maxPlan.some((line) => /\bSCAN permission_activity\b/.test(line)));
  } finally {
    await db.close();
  }
});
