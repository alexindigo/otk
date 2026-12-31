// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertMatch } from "@std/assert";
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
const priorVersions = [5, 2, 4];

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
      const input = { ...record(window.id, state), scope_session: state };
      requests.admit(input);
      if (state !== "queued") {
        requests.transition(input, 1, { state, updated_at: 11 });
      }
    }
    const settled = {
      ...record(window.id, "settled"),
      scope_session: "settled",
    };
    requests.admit(settled);
    requests.transition(settled, 1, { state: "succeeded", updated_at: 11 });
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
        [6, 3, 5],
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
): void {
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
}

for (const upgrade of [false, true]) {
  const mode = upgrade ? "upgraded" : "fresh";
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
