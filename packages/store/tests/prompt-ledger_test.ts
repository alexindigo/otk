// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  OtkDb,
  promptLedgerMigrations,
  PromptLedgerStore,
  SessionOwners,
  sessionOwnersMigrations,
} from "../mod.ts";

/** The store keeps states as given; the protocol's state model owns them. */
type LedgerState = { phase: string; [key: string]: unknown };
const keep = { release: false }, release = { release: true };

const admitted: LedgerState = { phase: "admitted" };
const handing: LedgerState = { phase: "handed", evidence: "in-flight" };

Deno.test("migration 006 preserves all columns and indexes and generalizes only non-human custody", async () => {
  const path = Deno.makeTempDirSync();
  const schema = promptLedgerMigrations;
  let db = new OtkDb(path, [{
    ...schema,
    migrations: schema.migrations.slice(0, 5),
  }], { busyms: 1000 });
  const origin = {
    kind: "peer" as const,
    senderSessionID: "sender",
    label: "From Sender",
    messageKind: "message" as const,
    idempotencyKey: "once",
  };
  const automation = {
    expires: "if-not-deliverable" as const,
    source: "builtin" as const,
    pluginId: "p",
    controlId: "c",
    occurrenceKey: "o",
    settledTerminal: 1,
    policyRevision: 1,
    controlRevision: 1,
  };
  try {
    const store = new PromptLedgerStore<LedgerState>(db);
    store.admit({
      sessionID: "s",
      messageID: "m",
      intent: "steer",
      kind: "shell",
      createdAt: 42,
      payload: "exact",
      fingerprint: "fp",
      origin,
      automation,
      branchScope: { principal: "local", profile: "profile" },
      consentBoundary: "consent",
      linkedTo: "first",
    });
    store.apply(store.get("s", "m")!, { phase: "waiting", reason: "consent" }, {
      release: false,
      bind: "boundary",
    });
    const before = db.connection.prepare("SELECT * FROM prompt_ledger").all();
    assertEquals(Object.keys(before[0]).length, 16);
    await db.close();
    db = new OtkDb(path, [schema], { busyms: 1000 });
    assertEquals(
      db.connection.prepare("SELECT * FROM prompt_ledger").all(),
      before,
    );
    assertEquals(
      db.connection.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'prompt_ledger_%' ORDER BY name",
      ).all().map((row) => row.name),
      ["prompt_ledger_link", "prompt_ledger_live", "prompt_ledger_message"],
    );
    const upgraded = new PromptLedgerStore<LedgerState>(db);
    assertEquals(upgraded.get("s", "m")?.origin, origin);
    assertEquals(upgraded.originsByMessageIDs(["m"]).get("m"), origin);
    assertEquals(upgraded.originsByMessageIDs([]).size, 0);
    assertEquals(
      upgraded.findPeerByIdempotency("s", "sender", "once")?.messageID,
      "m",
    );
    assertEquals(
      upgraded.findPeerByIdempotency("s", "other", "once"),
      undefined,
    );
    assertEquals(
      upgraded.findPeerByIdempotency("other", "sender", "once"),
      undefined,
    );
    assertEquals(
      upgraded.findPeerByIdempotency("s", "sender", "other"),
      undefined,
    );
    for (const human of [true, false]) {
      const messageID = human ? "human" : "peer";
      upgraded.admit({
        sessionID: "s",
        messageID,
        intent: "queue",
        createdAt: 1,
        payload: "private",
        fingerprint: messageID,
        ...(human ? {} : { origin }),
      });
      const row = upgraded.get("s", messageID)!;
      if (human) {
        assertThrows(() =>
          upgraded.apply(
            row,
            { phase: "unknown", evidence: "no-receipt" },
            release,
          )
        );
      } else {
        assertEquals(upgraded.apply(row, handing, keep), true);
      }
    }
    upgraded.recoverInterrupted();
    assertEquals(upgraded.get("s", "peer")?.payloadRef, null);
    assertEquals(upgraded.get("s", "peer")?.state.phase, "unknown");
    upgraded.apply(upgraded.get("s", "peer")!, {
      phase: "accepted",
      evidence: "native-inbox",
    }, release);
    assertEquals(
      upgraded.live("s").some((row) => row.messageID === "peer"),
      true,
    );
    upgraded.apply(upgraded.get("s", "peer")!, {
      phase: "settled",
      result: "failed",
    }, release);
    assertEquals(upgraded.get("s", "peer")?.origin, origin);
    assertEquals(
      upgraded.live("s").some((row) => row.messageID === "peer"),
      false,
    );
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("ledger keeps complete input outside SQLite and removes only unowned files", async () => {
  const path = Deno.makeTempDirSync();
  const files = join(path, "prompt-outbox");
  const db = new OtkDb(path, [promptLedgerMigrations], { busyms: 1000 });
  const ledger = new PromptLedgerStore<LedgerState>(db);
  const input = {
    sessionID: "s",
    messageID: "m",
    intent: "queue" as const,
    createdAt: 1,
    payload: JSON.stringify({
      text: "Full private prompt",
      bytes: btoa("exact image bytes"),
    }),
    fingerprint: "same",
  };
  function names(): string[] {
    return Array.from(Deno.readDirSync(files), (entry) => entry.name).sort();
  }
  try {
    assertThrows(
      () =>
        db.write((tx) => {
          ledger.admit({ ...input, messageID: "rolled-back" }, tx);
          throw new Error("rollback");
        }),
      Error,
      "rollback",
    );
    assertEquals(ledger.admit(input), admitted);
    const row = ledger.live("s")[0];
    assertEquals(ledger.admit(input), admitted);
    assertEquals(names().length, 2);
    ledger.recoverInterrupted();
    assertEquals(names(), [row.payloadRef]);
    assertEquals(
      Deno.readTextFileSync(join(files, row.payloadRef!)),
      input.payload,
    );
    assertThrows(
      () =>
        db.write((tx) => {
          assertEquals(
            ledger.apply(
              row,
              { phase: "withdrawn", by: "recall" },
              release,
              tx,
            ),
            true,
          );
          throw new Error("rollback");
        }),
      Error,
      "rollback",
    );
    assertEquals(ledger.readPayload(row), input.payload);
    // Native admission is not the end of custody: Copy, Recall and Recover
    // draft still need the input until the prompt starts.
    assertEquals(ledger.apply(row, handing, keep), true);
    const accepted: LedgerState = {
      phase: "accepted",
      evidence: "native-inbox",
    };
    assertEquals(
      ledger.apply({ ...row, state: handing }, accepted, keep),
      true,
    );
    assertEquals(names(), [row.payloadRef]);
    assertEquals(
      ledger.apply({ ...row, state: accepted }, {
        phase: "started",
        evidence: "native-promotion",
      }, release),
      true,
    );
    assertEquals(names(), []);
    assertEquals(ledger.live("s"), []);
    assertEquals(ledger.get("s", "m")?.state.phase, "started");
    const wal = new TextDecoder().decode(
      Deno.readFileSync(join(path, "otk.db-wal")),
    );
    assertStringIncludes(wal, row.payloadRef!);
    for (const file of ["otk.db", "otk.db-wal"]) {
      const raw = new TextDecoder().decode(Deno.readFileSync(join(path, file)));
      assertEquals(raw.includes("Full private prompt"), false);
      assertEquals(raw.includes(btoa("exact image bytes")), false);
    }
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("by-ID records prove removal and only the recalled tombstone can re-admit that message", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [promptLedgerMigrations], { busyms: 1000 });
  const ledger = new PromptLedgerStore<LedgerState>(db);
  const input = {
    sessionID: "s",
    messageID: "a",
    intent: "queue" as const,
    createdAt: 1,
    payload: "Before Edit",
    fingerprint: "first",
  };
  const recalled: LedgerState = { phase: "withdrawn", by: "recall" };
  try {
    assertEquals(ledger.get("s", "a"), undefined);
    assertEquals(ledger.admit(input), admitted);
    assertEquals(ledger.get("other", "a"), undefined);
    assertEquals(ledger.get("s", "a")?.state, admitted);
    assertEquals(ledger.apply(ledger.get("s", "a")!, recalled, release), true);
    assertEquals(ledger.get("s", "a")?.fingerprint, "first");
    assertEquals(ledger.admit(input), recalled);
    const edited = {
      ...input,
      payload: "After Edit",
      fingerprint: "second",
      afterRecall: "first",
    };
    assertEquals(ledger.admit(edited), admitted);
    assertEquals(ledger.live("s").map((row) => ledger.readPayload(row)), [
      "After Edit",
    ]);
    assertEquals(ledger.admit(input), undefined);
    assertEquals(ledger.apply(ledger.get("s", "a")!, recalled, release), true);
    assertEquals(ledger.admit(edited), recalled);
    assertEquals(ledger.get("s", "a")?.fingerprint, "second");
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("a Send again intent is linked to the intent it repeats", async () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [promptLedgerMigrations], { busyms: 1000 });
  const ledger = new PromptLedgerStore<LedgerState>(db);
  const input = {
    sessionID: "s",
    messageID: "first",
    intent: "queue" as const,
    createdAt: 1,
    payload: "Same words",
    fingerprint: "one",
  };
  try {
    ledger.admit(input);
    assertEquals(ledger.successor("s", "first"), undefined);
    ledger.admit({
      ...input,
      messageID: "again",
      fingerprint: "two",
      linkedTo: "first",
    });
    assertEquals(ledger.successor("s", "first"), "again");
    assertEquals(ledger.get("s", "again")?.linkedTo, "first");
    assertEquals(ledger.successor("other", "first"), undefined);
  } finally {
    await db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("ledger upgrade preserves existing claims and pending input across process replacement", async () => {
  const path = Deno.makeTempDirSync();
  const open = (upgrade: boolean) => {
    const db = new OtkDb(path, [
      sessionOwnersMigrations,
      ...(upgrade ? [promptLedgerMigrations] : []),
    ], { busyms: 1000 });
    return { db, [Symbol.asyncDispose]: () => db.close() };
  };
  const input = (messageID: string) => ({
    sessionID: "s",
    messageID,
    intent: "queue" as const,
    createdAt: 100,
    payload: JSON.stringify({ text: messageID, attachment: "YQ==" }),
    fingerprint: `captured:${messageID}`,
  });
  const interrupted: LedgerState = {
    phase: "unknown",
    evidence: "handoff-interrupted",
  };
  try {
    {
      await using old = open(false);
      new SessionOwners(old.db).claim("host", ["s"], 77);
    }
    {
      await using owner = open(true);
      const ledger = new PromptLedgerStore<LedgerState>(owner.db);
      assertEquals(new SessionOwners(owner.db).get("s"), "host");
      assertEquals(ledger.live("s"), []);
      assertThrows(
        () =>
          owner.db.write((tx) => {
            ledger.admit(input("rolled back"), tx);
            throw new Error("rollback");
          }),
        Error,
        "rollback",
      );
      assertEquals(ledger.live("s"), []);
      for (const id of ["z", "a", "third"]) ledger.admit(input(id));
      assertEquals(ledger.live("s").map((row) => row.messageID), [
        "z",
        "a",
        "third",
      ]);
      assertEquals(ledger.apply(ledger.get("s", "z")!, handing, keep), true);
      // Compare-and-set: a stale observation cannot overwrite a newer state.
      assertEquals(
        ledger.apply({ ...ledger.get("s", "z")!, state: admitted }, {
          phase: "withdrawn",
          by: "recall",
        }, release),
        false,
      );
      assertEquals(
        ledger.apply(ledger.get("s", "third")!, {
          phase: "withdrawn",
          by: "recall",
        }, release),
        true,
      );
    }
    {
      await using owner = open(true);
      const ledger = new PromptLedgerStore<LedgerState>(owner.db);
      ledger.recoverInterrupted();
      assertEquals(
        ledger.live("s").map((row) => [
          row.messageID,
          row.state,
          ledger.readPayload(row),
        ]),
        [
          ["z", interrupted, input("z").payload],
          ["a", admitted, input("a").payload],
        ],
      );
      assertEquals(
        ledger.apply(ledger.get("s", "z")!, {
          phase: "started",
          evidence: "native-reply",
        }, release),
        true,
      );
      assertEquals(ledger.admit(input("z"))?.phase, "started");
      assertEquals(ledger.live("s").map((row) => row.messageID), ["a"]);
      assertEquals(new SessionOwners(owner.db).get("s"), "host");
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("ledger upgrade maps every outbox state to its recorded evidence and keeps consent bound to its boundary", async () => {
  const path = Deno.makeTempDirSync();
  const schema = promptLedgerMigrations;
  const scope = { principal: "local", profile: "digest", boundaryID: "old" };
  function open(versions?: number) {
    const db = new OtkDb(path, [
      versions
        ? { ...schema, migrations: schema.migrations.slice(0, versions) }
        : schema,
    ], { busyms: 1000 });
    return { db, [Symbol.asyncDispose]: () => db.close() };
  }
  const old = [
    ["queued", "q", null],
    ["forwarding", "f", null],
    ["uncertain", "u", null],
    ["rejected", "r", "Invalid model"],
    ["needs-consent", "c", "Not saved"],
    ["forwarded", "done", null],
    ["recalled", "back", null],
  ] as const;
  try {
    {
      await using v1 = open(1);
      v1.db.connection.prepare(`INSERT INTO prompt_outbox
        (session_id,message_id,intent,created_at,payload,fingerprint,state)
        VALUES('s','v1','queue',1,?,'one','queued')`).run(
        JSON.stringify({ parts: [{ kind: "text", text: "v1" }] }),
      );
    }
    {
      await using v2 = open(2);
      for (const [state, id, reason] of old) {
        const terminal = state === "forwarded" || state === "recalled";
        v2.db.connection.prepare(`INSERT INTO prompt_outbox
          (session_id,message_id,intent,created_at,payload,fingerprint,state,reason,blocked_boundary,branch_scope)
          VALUES('s',?,'queue',2,?,?,?,?,?,?)`).run(
          id,
          terminal ? null : `payload ${id}`,
          `fp-${id}`,
          state,
          reason,
          state === "needs-consent" ? "boundary-1" : null,
          state === "needs-consent" ? JSON.stringify(scope) : null,
        );
      }
    }
    {
      await using current = open();
      const ledger = new PromptLedgerStore<LedgerState>(current.db);
      assertEquals(
        ledger.live("s").map((row) => [row.messageID, row.state]),
        [
          ["v1", admitted],
          ["q", admitted],
          ["f", { phase: "unknown", evidence: "handoff-interrupted" }],
          ["u", { phase: "unknown", evidence: "no-receipt" }],
          ["r", {
            phase: "settled",
            result: "failed",
            reason: "Invalid model",
          }],
          ["c", { phase: "waiting", reason: "consent" }],
        ],
      );
      assertEquals(ledger.get("s", "done")?.state, {
        phase: "started",
        evidence: "before-upgrade",
      });
      assertEquals(ledger.get("s", "back")?.state, {
        phase: "withdrawn",
        by: "recall",
      });
      const consent = ledger.get("s", "c")!;
      assertEquals(consent.blockedBoundary, "boundary-1");
      assertEquals(JSON.parse(consent.branchScope!), scope);
      assertEquals(
        ledger.apply(consent, admitted, {
          release: false,
          expect: "boundary-2",
        }),
        false,
      );
      assertEquals(
        ledger.apply(consent, admitted, {
          release: false,
          expect: "boundary-1",
        }),
        true,
      );
      const released = ledger.get("s", "c")!;
      assertEquals([released.blockedBoundary, released.consentBoundary], [
        null,
        "boundary-1",
      ]);
      assertThrows(
        () =>
          ledger.apply(released, { phase: "waiting", reason: "consent" }, keep),
      );
      assertEquals(
        ledger.apply(released, { phase: "waiting", reason: "consent" }, {
          release: false,
          bind: "boundary-2",
        }),
        true,
      );
      assertEquals(ledger.get("s", "c")?.blockedBoundary, "boundary-2");
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("a record keeps its kind; records written before migration 004 are prompts", async () => {
  const path = Deno.makeTempDirSync();
  const schema = promptLedgerMigrations;
  const open = (versions?: number) =>
    new OtkDb(path, [
      versions
        ? { ...schema, migrations: schema.migrations.slice(0, versions) }
        : schema,
    ], { busyms: 1000 });
  const input = (messageID: string) => ({
    sessionID: "s",
    messageID,
    intent: "queue" as const,
    createdAt: 1,
    payload: messageID,
    fingerprint: messageID,
  });
  try {
    // A row written by the version before migration 004, in its own columns.
    const before = open(3);
    before.connection.prepare(
      `INSERT INTO prompt_ledger(session_id,message_id,intent,created_at,fingerprint,payload,phase,state)
       VALUES('s','old','queue',1,'old','old','admitted','{"phase":"admitted"}')`,
    ).run();
    await before.close();
    const db = open();
    const ledger = new PromptLedgerStore<LedgerState>(db);
    ledger.admit({ ...input("cmd"), kind: "command" });
    ledger.admit({ ...input("sh"), kind: "shell" });
    assertEquals(ledger.live("s").map((row) => [row.messageID, row.kind]), [
      ["old", "prompt"],
      ["cmd", "command"],
      ["sh", "shell"],
    ]);
    await db.close();
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});
