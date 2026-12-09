// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  finishesMigrations,
  OtkDb,
  permissionMigrations,
  prefsMigrations,
  requestsMigrations,
  seenMigrations,
  sessionReferenceMigrations,
  tasksMigrations,
} from "@otk/store";
import { opencodeV1SessionID } from "@otk/harness-opencode-v1";
import { opencodeV2SessionID } from "@otk/harness-opencode-v2-server";
import {
  collectOpencodeV2References,
  provenOpencodeV2ReferenceMapping,
} from "../../../core/features/opencode-v2-upgrade.ts";
import {
  type SessionReferenceGeneration,
  type SessionReferenceUpgradeInput,
  sessionReferenceUpgradeRegistry,
} from "../../../core/features/session-reference-commands.ts";
import { sessionReferenceQueries } from "../../../core/features/session-ids.ts";

const v1 = { instanceID: "host", kind: "opencode-v1", generation: 1 } as const;
const v2 = { ...v1, kind: "opencode-v2-server" } as const;
const codecs = {
  v1: opencodeV1SessionID.legacy,
  v2: {
    source: (id: string) =>
      opencodeV1SessionID.owns(id) ? opencodeV1SessionID.decode(id) : undefined,
    target: opencodeV2SessionID.encode,
  },
};
const v2Input = {
  owner: v2,
  candidateIDs: ["opcv1-ses_one"],
  mapping: [["opcv1-ses_one", "opcv2-ses_one"]],
} as const satisfies SessionReferenceUpgradeInput;

function open(root: string) {
  return new OtkDb(root, [
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    permissionMigrations,
    prefsMigrations,
    sessionReferenceMigrations,
    requestsMigrations,
  ], { busyms: 0 });
}

function fixture(run: (db: OtkDb, reopen: () => OtkDb) => void) {
  const root = Deno.makeTempDirSync({ prefix: "reference-command-" });
  let db: OtkDb | undefined = open(root);
  try {
    run(db, () => {
      db!.close();
      db = undefined;
      return db = open(root);
    });
  } finally {
    db?.close();
    Deno.removeSync(root, { recursive: true });
  }
}

function execute(
  db: OtkDb,
  expected: SessionReferenceGeneration | undefined,
  input: SessionReferenceUpgradeInput,
) {
  const command = sessionReferenceUpgradeRegistry(db, codecs, expected)
    .sessionReferenceUpgrade;
  return db.write((tx) => command(structuredClone(input), tx));
}

function receipt(db: OtkDb, json: string) {
  db.connection.prepare(
    `INSERT INTO request_receipts(principal,client_id,intent_key,window_id,method,fingerprint,execution,state,seq,accepted_at,updated_at,retention_until,dispatched_at,scope_session,scope_resource,receipt_kind,receipt_json)
     VALUES('alice','client','intent','window','method','fingerprint','native','reconciling',1,2,3,4,5,'opcv1-ses_one','opcv1-ses_one','session-boundary',?)`,
  ).run(json);
}

function snapshot(db: OtkDb) {
  return [
    "task_sessions",
    "session_seen",
    "permission_activity",
    "prefs",
    "request_receipts",
    "session_reference_upgrades",
  ].map((table) =>
    db.connection.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  );
}

Deno.test("reference command V1 joins the owner write and coalesces legacy aliases before one marker", () => {
  fixture((db) => {
    db.connection.exec(`INSERT INTO tasks VALUES ('task','/p','Task',0);
      INSERT INTO task_sessions VALUES ('task','ses_one',0),('task','opcv1-ses_one',1)`);
    const input = {
      owner: v1,
      mapping: [["ses_one", "opcv1-ses_one"]],
    } as const;
    assertEquals(execute(db, v1, input), "applied");
    assertEquals(
      db.connection.prepare("SELECT session,position FROM task_sessions").all(),
      [
        { session: "opcv1-ses_one", position: 0 },
      ],
    );
    const after = snapshot(db);
    assertEquals(
      execute(db, v1, { owner: v1, mapping: [] }),
      "already-applied",
    );
    assertEquals(snapshot(db), after);
  });
});

Deno.test("reference command V2 rewrites current receipts, local layout and core refs atomically", () => {
  fixture((db) => {
    db.connection.exec(
      `INSERT INTO session_seen(user,session,time) VALUES ('alice','opcv1-ses_one',7);
      INSERT INTO prefs VALUES ('shellLayout','{"projectLocations":[{"sidecarId":"local","sessionID":"opcv1-ses_one"},{"sidecarId":"foreign","sessionID":"opcv1-ses_one"}]}',9)`,
    );
    receipt(db, '{"sessionID":"opcv1-ses_one","messageID":"opcv1-ses_one"}');
    const before = snapshot(db);
    const command = sessionReferenceUpgradeRegistry(db, codecs, v2)
      .sessionReferenceUpgrade;
    assertThrows(
      () =>
        db.write((tx) => {
          assertEquals(command(structuredClone(v2Input), tx), "applied");
          assertEquals(
            db.connection.prepare(
              "SELECT count(*) AS n FROM session_reference_upgrades",
            ).get()?.n,
            1,
          );
          throw new Error("composed write failed");
        }),
      Error,
      "composed write failed",
    );
    assertEquals(snapshot(db), before);
    assertEquals(execute(db, v2, v2Input), "applied");
    assertEquals(
      db.connection.prepare("SELECT session FROM session_seen").get()?.session,
      "opcv2-ses_one",
    );
    assertEquals(
      db.connection.prepare(
        "SELECT scope_session,scope_resource,receipt_json FROM request_receipts",
      ).get(),
      {
        scope_session: "opcv2-ses_one",
        scope_resource: "opcv1-ses_one",
        receipt_json:
          '{"sessionID":"opcv2-ses_one","messageID":"opcv1-ses_one"}',
      },
    );
    assertEquals(
      db.connection.prepare("SELECT value FROM prefs").get()?.value,
      '{"projectLocations":[{"sidecarId":"local","sessionID":"opcv2-ses_one"},{"sidecarId":"foreign","sessionID":"opcv1-ses_one"}]}',
    );
  });
});

Deno.test("reference command rejects wrong owner, stale generation and forged mappings", () => {
  fixture((db) => {
    receipt(db, '{"sessionID":"opcv1-ses_one"}');
    const before = snapshot(db);
    for (const expected of [undefined, v1, { ...v2, generation: 2 }]) {
      assertThrows(() => execute(db, expected, v2Input), Error, "authority");
    }
    assertThrows(
      () => execute(db, v2, { owner: v2, mapping: v2Input.mapping }),
      Error,
      "candidate inventory",
    );
    assertThrows(
      () =>
        execute(db, v2, {
          ...v2Input,
          mapping: [["opcv1-ses_one", "opcv2-ses_other"]],
        }),
      Error,
      "mapping",
    );
    assertThrows(
      () =>
        execute(db, v2, {
          ...v2Input,
          mapping: [["opcv1-ses_unlisted", "opcv2-ses_unlisted"]],
        }),
      Error,
      "mapping",
    );
    assertEquals(snapshot(db), before);
  });
});

Deno.test("reference command V2 rejects added or replaced candidates before writing a marker", () => {
  fixture((db) => {
    receipt(db, '{"sessionID":"opcv1-ses_one"}');
    db.connection.exec(
      `INSERT INTO session_seen(user,session,time) VALUES ('alice','opcv1-ses_late',9)`,
    );
    const changed = snapshot(db);
    for (
      const candidateIDs of [v2Input.candidateIDs, [
        "opcv1-ses_one",
        "opcv1-ses_replaced",
      ], ["opcv1-ses_one", "opcv1-ses_one"]]
    ) {
      assertThrows(
        () => execute(db, v2, { ...v2Input, candidateIDs }),
        Error,
        "candidate inventory",
      );
    }
    assertEquals(snapshot(db), changed);
  });
});

Deno.test("reference command rolls back a receipt JSON collision and refuses unsupported markers", () => {
  fixture((db) => {
    receipt(db, '{"sessionID":"opcv2-ses_one"}');
    db.connection.exec(
      `INSERT INTO session_seen(user,session,time) VALUES ('alice','opcv1-ses_one',7)`,
    );
    const before = snapshot(db);
    assertThrows(() => execute(db, v2, v2Input), Error, "collision");
    assertEquals(snapshot(db), before);
    db.connection.exec(
      `INSERT INTO session_reference_upgrades VALUES ('opencode-v2-source-ids',2,2)`,
    );
    const stale = snapshot(db);
    assertThrows(() => execute(db, v2, v2Input), Error, "marker");
    assertEquals(snapshot(db), stale);
  });
});

Deno.test("reference command V2 accepts a positive subset, but zero positives leave rows and marker untouched", () => {
  fixture((db) => {
    const layout =
      '{ "projectLocations": [{ "sidecarId": "local", "sessionID": "opcv1-ses_unproven" }] }';
    db.connection.prepare("INSERT INTO prefs VALUES ('shellLayout',?,9)").run(
      layout,
    );
    receipt(db, '{"sessionID":"opcv1-ses_one"}');
    const candidates = collectOpencodeV2References(
      sessionReferenceQueries(db.connection),
      codecs.v2.source,
    );
    assertEquals([...candidates.keys()].sort(), [
      "opcv1-ses_one",
      "opcv1-ses_unproven",
    ]);
    const candidateIDs = [...candidates.keys()].reverse();
    const mapping = provenOpencodeV2ReferenceMapping(candidates, [
      "ses_one",
      "ses_not_a_candidate",
    ], codecs.v2.target);
    assertEquals(mapping, v2Input.mapping);
    const before = snapshot(db);
    assertEquals(
      execute(db, v2, { owner: v2, candidateIDs, mapping: [] }),
      "not-needed",
    );
    assertEquals(snapshot(db), before);
    assertEquals(
      execute(db, v2, { owner: v2, candidateIDs, mapping }),
      "applied",
    );
    assertEquals(
      db.connection.prepare("SELECT scope_session FROM request_receipts").get()
        ?.scope_session,
      "opcv2-ses_one",
    );
    assertEquals(
      db.connection.prepare("SELECT value FROM prefs").get()?.value,
      layout,
    );
  });
});

Deno.test("reference command V2 excludes permission-request-only IDs from proof candidates", () => {
  fixture((db) => {
    const request = '{ "sessionID" : "opcv1-ses_permission_only" }';
    db.connection.prepare(
      `INSERT INTO permission_activity(id,session,request_id,request,reply,source,time,outcome) VALUES (1,'opcv1-ses_one','p',?,'once','auto',1,'confirmed')`,
    ).run(request);
    const candidates = collectOpencodeV2References(
      sessionReferenceQueries(db.connection),
      codecs.v2.source,
    );
    assertEquals([...candidates.keys()], [...v2Input.candidateIDs]);
    assertEquals(execute(db, v2, v2Input), "applied");
    assertEquals(
      db.connection.prepare("SELECT session,request FROM permission_activity")
        .get(),
      { session: "opcv2-ses_one", request },
    );
  });
});

Deno.test("reference command V2 honors a supported legacy marker after reopening with unproven references", () => {
  fixture((db, reopen) => {
    db.connection.exec(
      `INSERT INTO session_reference_upgrades VALUES ('opencode-v2-source-ids',1,2);
      INSERT INTO session_seen(user,session,time) VALUES ('alice','opcv1-ses_one',9)`,
    );
    receipt(db, '{ "sessionID" : "opcv1-ses_one" }');
    const applied = snapshot(db);
    db = reopen();
    assertEquals(execute(db, v2, v2Input), "already-applied");
    assertEquals(snapshot(db), applied);
  });
});
