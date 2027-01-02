// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch, assertThrows } from "@std/assert";
import type { SQLInputValue } from "node:sqlite";
import {
  DEFAULT_PERMISSION_ACTIVITY_KEEP_LATEST,
  DEFAULT_PERMISSION_ACTIVITY_MAX_AGE_MS,
  DEFAULT_PERMISSION_ACTIVITY_MIN_COUNT_AGE_MS,
  DEFAULT_PERMISSION_ACTIVITY_PRUNE_BATCH,
  isPrunableSettledActivity,
  OtkDb,
  type PermissionActivityPruneCandidate,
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

for (const action of ["retire", "confirm"] as const) {
  test(`exact auto ${action} scopes ID/session/request/source/outcome, rolls back and notifies family`, async () => {
    const db = new OtkDb(await fixture(), [permissionMigrations], {
      busyms: 5000,
    });
    const store = new PermissionStore(db);
    try {
      const target = start(store, "ask", "auto", ["root"]);
      const sibling = start(store, "ask");
      const manual = start(store, "ask", "manual");
      const confirmed = start(store, "done");
      store.finish(confirmed, { outcome: "confirmed" });
      const failed = start(store, "failed");
      store.finish(failed, { outcome: "failed", error: "old" });
      const changes: PermissionChange[] = [];
      store.listen((change) => changes.push(change));
      const apply = function apply(
        id: number,
        session = "child",
        request = "ask",
        tx?: Parameters<PermissionStore["confirmAutoStartByID"]>[3],
      ) {
        return action === "confirm"
          ? store.confirmAutoStartByID(id, session, request, tx)
          : store.retireAutoStartByID(id, session, request, {
            error: "retry",
            failure: '{"code":"retry"}',
          }, tx);
      };
      for (
        const [id, session, request] of [
          [target, "foreign", "ask"],
          [target, "child", "other"],
          [manual, "child", "ask"],
          [confirmed, "child", "done"],
          [failed, "child", "failed"],
          [99999, "child", "ask"],
        ] as const
      ) assertEquals(apply(id, session, request), false);
      assertEquals(changes, []);
      assertThrows(() =>
        db.write((tx) => {
          assertEquals(apply(target, "child", "ask", tx), true);
          assertEquals(changes, []);
          throw new Error("rollback");
        })
      );
      assertEquals(changes, []);
      assertEquals(store.list(["root"], undefined, 10)[0].outcome, "started");
      assertEquals(apply(target), true);
      assertEquals(changes, [{
        kind: "activity",
        sessions: ["child", "root"],
        requests: [{
          session: "child",
          requestID: "ask",
          outcome: action === "confirm" ? "confirmed" : "failed",
        }],
      }]);
      const rows = new Map(
        store.list(["child"], undefined, 100).map((r) => [r.id, r]),
      );
      assertEquals([rows.get(sibling)!.outcome, rows.get(manual)!.outcome], [
        "started",
        "started",
      ]);
      assertEquals(
        rows.get(target)!.error,
        action === "confirm" ? undefined : "retry",
      );
      assertEquals(apply(target), false);
      assertEquals(changes.length, 1);
    } finally {
      await db.close();
    }
  });
}

test("settled activity policy preserves unsettled/manual failures and exact live exclusions", () => {
  assertEquals(
    DEFAULT_PERMISSION_ACTIVITY_MAX_AGE_MS,
    14 * 24 * 60 * 60 * 1000,
  );
  assertEquals(DEFAULT_PERMISSION_ACTIVITY_KEEP_LATEST, 20_000);
  assertEquals(DEFAULT_PERMISSION_ACTIVITY_MIN_COUNT_AGE_MS, 60 * 60 * 1000);
  assertEquals(DEFAULT_PERMISSION_ACTIVITY_PRUNE_BATCH, 256);
  const row: PermissionActivityPruneCandidate = {
    id: 1,
    session: "s",
    requestID: "r",
    source: "auto",
    outcome: "confirmed",
    time: 10,
  };
  const age = { beforeTimeMs: 11, countEligible: false };
  assertEquals(isPrunableSettledActivity(row, age), true);
  assertEquals(
    isPrunableSettledActivity({ ...row, outcome: "failed" }, age),
    true,
  );
  for (const source of ["manual", "auto"] as const) {
    assertEquals(
      isPrunableSettledActivity({ ...row, source, outcome: "started" }, age),
      false,
    );
  }
  assertEquals(
    isPrunableSettledActivity(
      { ...row, source: "manual", outcome: "failed" },
      age,
    ),
    false,
  );
  assertEquals(
    isPrunableSettledActivity(row, { ...age, excludeSessions: new Set(["s"]) }),
    false,
  );
  assertEquals(
    isPrunableSettledActivity(row, {
      ...age,
      excludeRequests: new Set([JSON.stringify(["s", "r"])]),
    }),
    false,
  );
  assertEquals(
    isPrunableSettledActivity(row, {
      ...age,
      excludeRequests: new Set([JSON.stringify(["other", "r"])]),
    }),
    true,
  );
  assertEquals(
    isPrunableSettledActivity(row, { beforeTimeMs: 10, countEligible: false }),
    false,
  );
  assertEquals(
    isPrunableSettledActivity(row, {
      beforeTimeMs: 0,
      countEligible: true,
      minCountAgeBeforeTimeMs: 10,
    }),
    false,
  );
  assertEquals(
    isPrunableSettledActivity(row, {
      beforeTimeMs: 0,
      countEligible: true,
      minCountAgeBeforeTimeMs: 11,
    }),
    true,
  );
  assertEquals(
    isPrunableSettledActivity(row, { beforeTimeMs: 0, countEligible: true }),
    true,
  );
});

test("activity pruning preserves every blocking journal state and live key while deleting family links", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db, () => 1);
  function record(
    session: string,
    requestID: string,
    source: "manual" | "auto",
    outcome: "started" | "confirmed" | "failed",
  ) {
    const id = store.start({
      session,
      requestID,
      request: "{}",
      reply: "once",
      source,
    }, ["root"]);
    if (outcome === "confirmed") store.finish(id, { outcome });
    if (outcome === "failed") store.finish(id, { outcome, error: "fixture" });
    return id;
  }
  try {
    const retained = [
      record("s", "started-auto", "auto", "started"),
      record("s", "started-manual", "manual", "started"),
      record("s", "failed-manual", "manual", "failed"),
      record("s", "started-auto", "auto", "confirmed"),
      record("s", "started-manual", "manual", "confirmed"),
      record("s", "failed-manual", "auto", "confirmed"),
      record("excluded", "any", "auto", "confirmed"),
      record("s", "live", "auto", "confirmed"),
    ];
    const deleted = [
      record("s", "failed-auto", "auto", "failed"),
      record("s", "failed-auto", "manual", "confirmed"),
      record("s", "settled", "manual", "confirmed"),
      record("other", "live", "auto", "confirmed"),
    ];
    const result = store.pruneSettledActivityBatch({
      beforeID: Number.MAX_SAFE_INTEGER,
      beforeTimeMs: 2,
      seenBefore: 0,
      keepLatest: 0,
      excludeSessions: new Set(["excluded"]),
      excludeRequests: new Set([JSON.stringify(["s", "live"])]),
    });
    assertEquals(result, {
      deleted: deleted.length,
      scanned: 12,
      nextBeforeID: 1,
      nextSeen: retained.length,
      done: true,
    });
    assertEquals(
      store.list(["root"], undefined, 100).map((r) => r.id).sort((a, b) =>
        a - b
      ),
      retained,
    );
    assertEquals(
      Number(
        db.connection.prepare(
          "SELECT COUNT(*) AS n FROM permission_activity_family",
        ).get()!.n,
      ),
      retained.length * 2,
    );
    for (
      const requestID of ["started-auto", "started-manual", "failed-manual"]
    ) {
      assertEquals(
        store.states([{
          session: "s",
          requestID,
        }])[JSON.stringify(["s", requestID])],
        "confirmed",
      );
    }
  } finally {
    await db.close();
  }
});

test("activity pruning counts retained rows only across age-pruned higher IDs and bounded pages", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  let time = 100;
  const store = new PermissionStore(db, () => time);
  try {
    for (let i = 0; i < 4; i++) {
      store.finish(start(store, `recent-${i}`), { outcome: "confirmed" });
    }
    time = 0;
    for (let i = 0; i < 3; i++) {
      store.finish(start(store, `old-${i}`), { outcome: "confirmed" });
    }
    let beforeID = Number.MAX_SAFE_INTEGER, seenBefore = 0;
    const pages = [];
    for (;;) {
      const result = store.pruneSettledActivityBatch({
        beforeID,
        seenBefore,
        beforeTimeMs: 50,
        keepLatest: 2,
        minCountAgeBeforeTimeMs: 150,
        limit: 2,
      });
      pages.push([result.deleted, result.nextSeen, result.nextBeforeID]);
      beforeID = result.nextBeforeID;
      seenBefore = result.nextSeen;
      if (result.done) break;
    }
    assertEquals(pages, [[2, 0, 6], [1, 1, 4], [1, 2, 2], [1, 2, 1]]);
    assertEquals(
      store.list(["child"], undefined, 100).map((r) => r.requestID),
      ["recent-3", "recent-2"],
    );
    assertEquals(
      store.pruneSettledActivityBatch({
        beforeID: 1,
        seenBefore: 2,
        beforeTimeMs: 50,
        keepLatest: 2,
        limit: 2,
      }),
      { deleted: 0, scanned: 0, nextBeforeID: 1, nextSeen: 2, done: true },
    );
  } finally {
    await db.close();
  }
});

test("activity pruning fast path takes no write transaction for recent, excluded or count-protected rows", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db, () => 100);
  try {
    store.finish(start(store, "recent"), { outcome: "confirmed" });
    start(store, "started");
    const write = db.write;
    db.write = () => {
      throw new Error("Unexpected write lock");
    };
    try {
      for (
        const policy of [
          { beforeTimeMs: 0, keepLatest: 100 },
          { beforeTimeMs: 0, keepLatest: 0, allowCountPrune: false },
          { beforeTimeMs: 0, keepLatest: 0, minCountAgeBeforeTimeMs: 100 },
          {
            beforeTimeMs: 200,
            keepLatest: 0,
            excludeSessions: new Set(["child"]),
          },
          {
            beforeTimeMs: 200,
            keepLatest: 0,
            excludeRequests: new Set([JSON.stringify(["child", "recent"])]),
          },
        ]
      ) {
        assertEquals(
          store.pruneSettledActivityBatch({
            beforeID: Number.MAX_SAFE_INTEGER,
            seenBefore: 0,
            ...policy,
          }).nextSeen,
          2,
        );
      }
    } finally {
      db.write = write;
    }
    assertThrows(() =>
      store.pruneSettledActivityBatch({
        beforeID: 3,
        seenBefore: 0,
        beforeTimeMs: 0,
        keepLatest: -1,
      }), TypeError);
    for (const limit of [0, -1, 1.5, Infinity]) {
      assertThrows(() =>
        store.pruneSettledActivityBatch({
          beforeID: 3,
          seenBefore: 0,
          beforeTimeMs: 0,
          keepLatest: 1,
          limit,
        }), TypeError);
    }
  } finally {
    await db.close();
  }
});

test("activity and family pruning roll back atomically on a failed delete", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  const store = new PermissionStore(db, () => 1);
  try {
    store.finish(start(store, "settled", "auto", ["root"]), {
      outcome: "confirmed",
    });
    db.connection.exec(
      "CREATE TEMP TRIGGER reject_prune BEFORE DELETE ON permission_activity BEGIN SELECT RAISE(ABORT, 'blocked prune'); END",
    );
    assertThrows(
      () =>
        store.pruneSettledActivityBatch({
          beforeID: 2,
          seenBefore: 0,
          beforeTimeMs: 2,
          keepLatest: 0,
        }),
      Error,
      "blocked prune",
    );
    assertEquals(store.list(["root"], undefined, 10).length, 1);
    assertEquals(
      Number(
        db.connection.prepare(
          "SELECT COUNT(*) AS n FROM permission_activity_family",
        ).get()!.n,
      ),
      2,
    );
  } finally {
    await db.close();
  }
});

test("activity pruning uses indexed PK, three-column request and family seeks without table scans", async () => {
  const db = new OtkDb(await fixture(), [permissionMigrations], {
    busyms: 5000,
  });
  try {
    const plans = [
      [
        "SELECT id, session, request_id, source, outcome, time FROM permission_activity WHERE id < ? ORDER BY id DESC LIMIT ?",
        [100, 256],
        /SEARCH permission_activity USING INTEGER PRIMARY KEY \(rowid<\?\)/,
      ],
      [
        "SELECT 1 FROM permission_activity WHERE session=? AND request_id=? AND outcome IN ('started','failed') AND (outcome='started' OR source='manual') LIMIT 1",
        ["s", "r"],
        /SEARCH permission_activity USING INDEX permission_activity_request \(session=\? AND request_id=\? AND outcome=\?\)/,
      ],
      [
        "DELETE FROM permission_activity_family WHERE activity IN (SELECT value FROM json_each(?))",
        ["[1,2]"],
        /SEARCH permission_activity_family USING .*INDEX permission_activity_family_activity \(activity=\?\)/,
      ],
      [
        "DELETE FROM permission_activity WHERE id IN (SELECT value FROM json_each(?))",
        ["[1,2]"],
        /SEARCH permission_activity USING INTEGER PRIMARY KEY \(rowid=\?\)/,
      ],
    ] as const;
    for (const [sql, args, expected] of plans) {
      const detail = db.connection.prepare("EXPLAIN QUERY PLAN " + sql).all(
        ...args,
      ).map((r) => r.detail).join("\n");
      assertMatch(detail, expected);
      assert(
        !/SCAN permission_activity(?:_family)?(?:\s|$)/.test(detail),
        detail,
      );
    }
  } finally {
    await db.close();
  }
});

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
