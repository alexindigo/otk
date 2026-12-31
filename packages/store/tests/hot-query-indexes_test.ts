// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch, assertThrows } from "@std/assert";
import type { SQLInputValue } from "node:sqlite";
import {
  OtkDb,
  type PermissionChange,
  permissionMigrations,
  PermissionStore,
  Requests,
  requestsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { test } from "../../../tests/support/resources.ts";
import { record } from "./request-fixture.ts";
import { fixture } from "./support.ts";

const migrations = [
  permissionMigrations,
  sessionOwnersMigrations,
  requestsMigrations,
];
const priorVersions = [5, 2, 5];

function storedRows(db: OtkDb): unknown[] {
  return [
    "permission_activity",
    "permission_activity_family",
    "session_owners",
    "request_windows",
    "request_receipts",
  ].map((table) =>
    db.connection.prepare(`SELECT * FROM ${table} ORDER BY 1,2`).all()
  );
}

async function indexedFixture(upgrade: boolean) {
  const root = await fixture();
  let db = new OtkDb(
    root,
    upgrade
      ? migrations.map((feature, i) => ({
        ...feature,
        migrations: feature.migrations.filter((m) =>
          m.version <= priorVersions[i]
        ),
      }))
      : migrations,
    { busyms: 5000 },
  );
  try {
    const permissions = new PermissionStore(db);
    const activity = permissions.start({
      session: "child",
      requestID: "target",
      request: "{}",
      reply: "once",
      source: "manual",
    }, ["z-parent", "a-parent", "z-parent"]);
    permissions.start({
      session: "unrelated",
      requestID: "other",
      request: "{}",
      reply: "once",
      source: "manual",
    });
    const owners = new SessionOwners(db);
    owners.claim("target", ["later"], 20);
    owners.claim("target", ["b-first", "a-first"], 10);
    owners.claim("other", ["foreign"], 1);
    const requests = new Requests(db);
    const window = requests.window(0, 100);
    requests.window(0, 100); // Expired but unreferenced: cleanup must remove it.
    for (
      const state of ["queued", "running", "waiting", "reconciling"] as const
    ) {
      for (const execution of ["read", "local", "native", "lease"] as const) {
        const input = {
          ...record(window.id, `${state}-${execution}`),
          scope_session: state,
          execution,
        };
        requests.admit(input);
        if (state !== "queued") {
          requests.transition(input, 1, { state, updated_at: 11 });
        }
      }
    }
    const settled = {
      ...record(window.id, "settled"),
      scope_session: "settled",
    };
    requests.admit(settled);
    requests.transition(settled, 1, { state: "succeeded", updated_at: 11 });
    for (const state of ["failed", "released"] as const) {
      const input = { ...record(window.id, state), scope_session: "settled" };
      requests.admit(input);
      requests.transition(input, 1, { state, updated_at: 11 });
    }
    requests.admit({ ...record(window.id, "foreign"), principal: "other" });
    if (upgrade) {
      const before = storedRows(db);
      await db.close();
      db = new OtkDb(root, migrations, { busyms: 5000 });
      assertEquals(storedRows(db), before, "Index upgrades preserve all rows");
      assertEquals(
        migrations.map(({ feature }) =>
          db.connection.prepare(
            "SELECT MAX(version) AS version FROM otk_migrations WHERE feature=?",
          ).get(feature)!.version
        ),
        [6, 3, 6],
      );
    }
    return { db, activity, window };
  } catch (error) {
    await db.close();
    throw error;
  }
}

/** Explain the actual store SQL, not a test-only approximation of its lookup. */
function assertIndexedQuery(
  db: OtkDb,
  prefix: string,
  table: string,
  index: string,
  params: SQLInputValue[],
  run: () => void,
  expected?: RegExp,
): string {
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
  assertEquals(queries.length, 1, prefix);
  const details = db.connection.prepare(`EXPLAIN QUERY PLAN ${queries[0]}`)
    .all(...params).map((row) => String(row.detail));
  const accesses = details.filter((line) =>
    new RegExp(`\\b(?:SEARCH|SCAN) ${table}\\b`).test(line)
  );
  assertEquals(accesses.length, 1, details.join("\n"));
  assertMatch(
    accesses[0],
    new RegExp(`^SEARCH ${table} USING (?:COVERING )?INDEX ${index}\\b`),
  );
  assert(!accesses.some((line) => /\bSCAN\b/.test(line)), details.join("\n"));
  if (expected) assertMatch(accesses[0], expected);
  return queries[0];
}

/** Partial indexes may omit the COVERING label despite never reading the table. */
function assertNoTableReads(
  db: OtkDb,
  sql: string,
  table: string,
  params: SQLInputValue[],
): void {
  const root = db.connection.prepare(
    "SELECT rootpage FROM sqlite_schema WHERE type='table' AND name=?",
  ).get(table);
  assert(root, `Missing table ${table}`);
  const bytecode = db.connection.prepare(`EXPLAIN ${sql}`).all(...params);
  const cursors = new Set(
    bytecode.filter((op) =>
      op.opcode === "OpenRead" && op.p2 === root.rootpage && op.p3 === 0
    ).map((op) => op.p1),
  );
  // OpenRead and DeferredSeek only open/defer the table cursor. These opcodes
  // would actually seek, traverse or read it (including forcing a deferred seek).
  const reads = bytecode.filter((op) =>
    cursors.has(op.p1) &&
    /^(?:Column|RowData|Rowid|Count|Rewind|Last|Next|Prev|Seek.*|NotExists|FinishSeek|Offset)$/
      .test(String(op.opcode))
  );
  assertEquals(
    reads,
    [],
    `${table} must not be read: ${JSON.stringify(reads)}`,
  );
}

for (const upgrade of [false, true]) {
  const mode = upgrade ? "upgraded" : "fresh";
  test(`${mode} permission list bounds distinct multi-session pages in the family index`, async () => {
    const { db, activity } = await indexedFixture(upgrade);
    try {
      const permissions = new PermissionStore(db);
      const ids = [activity];
      for (let i = 0; i < 9; i++) {
        const session = i % 2 === 0 ? "child" : "a-parent";
        ids.push(permissions.start({
          session,
          requestID: `page-${i}`,
          request: JSON.stringify({ i }),
          reply: "once",
          source: "manual",
        }, ["a-parent", "child"]));
        permissions.start({
          session: "unrelated",
          requestID: `unrelated-${i}`,
          request: "{}",
          reply: "once",
          source: "manual",
        });
      }
      const sessions = ["child", "a-parent", "child"];
      const expected = ids.toReversed();
      // Each activity is shared by both selected sessions; LIMIT must count it once.
      const first = permissions.list(sessions, undefined, 3);
      assertEquals(first.map(({ id }) => id), expected.slice(0, 3));
      const before = first.at(-1)!.id;
      const second = expected.slice(3, 6).map((id) =>
        permissions.list(["child"], id + 1, 1)[0]
      );
      assertIndexedQuery(
        db,
        "SELECT a.* FROM permission_activity a",
        "permission_activity_family",
        "sqlite_autoindex_permission_activity_family_1",
        [JSON.stringify(sessions), before, 3],
        () =>
          assertEquals(
            permissions.list(sessions, before, 3),
            second,
          ),
        /^SEARCH permission_activity_family USING COVERING INDEX \S+ \(session=\? AND activity<\?\)$/,
      );
      const paged = first.map(({ id }) => id);
      while (true) {
        const page = permissions.list(sessions, paged.at(-1), 3);
        if (!page.length) break;
        paged.push(...page.map(({ id }) => id));
      }
      assertEquals(paged, expected);
      assertEquals(permissions.list([], undefined, 3), []);
      assertEquals(permissions.list(sessions, activity, 3), []);
      assertEquals(
        permissions.list(sessions, undefined, 100).map(({ id }) => id),
        expected,
      );
    } finally {
      await db.close();
    }
  });

  test(`${mode} active request counts use the partial covering principal index`, async () => {
    const { db } = await indexedFixture(upgrade);
    try {
      const requests = new Requests(db);
      for (const principal of ["u", "other", "missing"]) {
        for (const durableOnly of [false, true]) {
          const sql = assertIndexedQuery(
            db,
            "SELECT COUNT(*) AS count FROM request_receipts WHERE principal=",
            "request_receipts",
            "request_receipts_active_principal",
            [principal],
            () =>
              assertEquals(
                requests.activeCount(principal, durableOnly),
                principal === "u"
                  ? (durableOnly ? 8 : 16)
                  : principal === "other"
                  ? 1
                  : 0,
              ),
            /^SEARCH request_receipts USING (?:COVERING )?INDEX request_receipts_active_principal\b/,
          );
          assertNoTableReads(db, sql, "request_receipts", [principal]);
          assertThrows(
            () =>
              assertNoTableReads(
                db,
                sql.replace("COUNT(*)", "COUNT(receipt_json)"),
                "request_receipts",
                [principal],
              ),
            Error,
            "request_receipts must not be read",
          );
        }
      }
    } finally {
      await db.close();
    }
  });

  test(`${mode} superseded requests seek the scope conflict index`, async () => {
    const { db, window } = await indexedFixture(upgrade);
    try {
      const requests = new Requests(db);
      for (const scope of [null, "target"]) {
        const older = {
          ...record(window.id, `older-${scope}`),
          scope_session: scope,
          scope_resource: scope,
          scope_instance: scope,
        };
        requests.admit(older);
        requests.admit({
          ...older,
          intent_key: `foreign-${scope}`,
          principal: "foreign",
        });
        assertEquals(requests.superseded(older), false);
        const newer = { ...older, intent_key: `newer-${scope}` };
        requests.admit(newer);
        assertIndexedQuery(
          db,
          "SELECT 1 FROM request_receipts r WHERE principal=",
          "r",
          "request_receipts_scope_conflict",
          [
            older.principal,
            scope,
            scope,
            scope,
            scope,
            older.principal,
            older.client_id,
            older.intent_key,
          ],
          () => assertEquals(requests.superseded(older), true),
          /^SEARCH r USING INDEX request_receipts_scope_conflict \(principal=\? AND scope_session=\? AND scope_resource=\?/,
        );
        assertEquals(requests.superseded(newer), false);
        requests.transition(newer, 1, { state: "succeeded", updated_at: 11 });
        assertEquals(requests.superseded(older), true);
      }
    } finally {
      await db.close();
    }
  });

  test(`${mode} permission finish seeks activity family and emits sorted sessions`, async () => {
    const { db, activity } = await indexedFixture(upgrade);
    try {
      const permissions = new PermissionStore(db);
      const changes: PermissionChange[] = [];
      const stop = permissions.listen((change) => changes.push(change));
      try {
        assertIndexedQuery(
          db,
          "SELECT session FROM permission_activity_family WHERE activity=",
          "permission_activity_family",
          "permission_activity_family_activity",
          [activity],
          () => permissions.finish(activity, { outcome: "confirmed" }),
        );
        assertEquals(changes, [{
          kind: "activity",
          sessions: ["a-parent", "child", "z-parent"],
          requests: [{
            session: "child",
            requestID: "target",
            outcome: "confirmed",
          }],
        }]);
      } finally {
        stop();
      }
    } finally {
      await db.close();
    }
  });

  test(`${mode} session owners seek instance in stable claim order`, async () => {
    const { db } = await indexedFixture(upgrade);
    try {
      assertIndexedQuery(
        db,
        "SELECT session_id FROM session_owners WHERE instance_id=",
        "session_owners",
        "session_owners_instance_seen",
        ["target"],
        () =>
          assertEquals(new SessionOwners(db).listByInstance("target"), [
            "a-first",
            "b-first",
            "later",
          ]),
      );
    } finally {
      await db.close();
    }
  });

  test(`${mode} requests seek active sessions for every unsettled state`, async () => {
    const { db } = await indexedFixture(upgrade);
    try {
      const requests = new Requests(db);
      for (
        const session of [
          "queued",
          "running",
          "waiting",
          "reconciling",
          "settled",
          "missing",
        ]
      ) {
        assertIndexedQuery(
          db,
          "SELECT 1 FROM request_receipts WHERE scope_session=",
          "request_receipts",
          "request_receipts_active_session",
          [session],
          () =>
            assertEquals(
              requests.hasUnsettledForSession(session),
              !["settled", "missing"].includes(session),
            ),
        );
      }
    } finally {
      await db.close();
    }
  });

  test(`${mode} request window cleanup seeks referencing receipts`, async () => {
    const { db, window } = await indexedFixture(upgrade);
    try {
      const requests = new Requests(db);
      // The outer expired-window enumeration is separate from the indexed,
      // correlated receipt lookup. Only receipt access must never scan.
      assertIndexedQuery(
        db,
        "DELETE FROM request_windows WHERE",
        "r",
        "request_receipts_window",
        [101, 10],
        () => assertEquals(requests.sweep(101, 10), 0),
      );
      assertEquals(requests.windowInfo(window.id), window);
      assertEquals(
        db.connection.prepare("SELECT COUNT(*) AS n FROM request_windows")
          .get()!.n,
        1,
      );
    } finally {
      await db.close();
    }
  });
}
