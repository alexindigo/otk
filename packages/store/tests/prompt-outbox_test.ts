// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { join } from "@std/path";
import {
  OtkDb,
  PromptOutbox,
  promptOutboxMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "../mod.ts";

Deno.test("outbox keeps complete input outside SQLite and removes only unowned files", () => {
  const path = Deno.makeTempDirSync();
  const files = join(path, "prompt-outbox");
  const db = new OtkDb(path, [promptOutboxMigrations], { busyms: 1000 });
  const outbox = new PromptOutbox(db);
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
          outbox.enqueue({ ...input, messageID: "rolled-back" }, tx);
          throw new Error("rollback");
        }),
      Error,
      "rollback",
    );
    assertEquals(outbox.enqueue(input), "queued");
    const row = outbox.active("s")[0];
    assertEquals(outbox.enqueue(input), "queued");
    assertEquals(names().length, 2);
    outbox.recoverInterrupted();
    assertEquals(names(), [row.payloadRef]);
    assertEquals(
      Deno.readTextFileSync(join(files, row.payloadRef)),
      input.payload,
    );
    assertThrows(
      () =>
        db.write((tx) => {
          assertEquals(outbox.recall("s", "m", tx), true);
          throw new Error("rollback");
        }),
      Error,
      "rollback",
    );
    assertEquals(outbox.readPayload(row), input.payload);
    assertEquals(outbox.change("s", "m", "queued", "forwarding"), true);
    assertEquals(outbox.change("s", "m", "forwarding", "forwarded"), true);
    assertEquals(names(), []);
    const wal = new TextDecoder().decode(
      Deno.readFileSync(join(path, "otk.db-wal")),
    );
    assertStringIncludes(wal, row.payloadRef);
    for (const file of ["otk.db", "otk.db-wal"]) {
      const raw = new TextDecoder().decode(Deno.readFileSync(join(path, file)));
      assertEquals(raw.includes("Full private prompt"), false);
      assertEquals(raw.includes(btoa("exact image bytes")), false);
    }
  } finally {
    db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("by-ID status proves removal and only its tombstone can requeue that same message", () => {
  const path = Deno.makeTempDirSync();
  const db = new OtkDb(path, [promptOutboxMigrations], { busyms: 1000 });
  const outbox = new PromptOutbox(db);
  const input = {
    sessionID: "s",
    messageID: "a",
    intent: "queue" as const,
    createdAt: 1,
    payload: "Before Edit",
    fingerprint: "first",
  };
  try {
    assertEquals(outbox.status("s", "a"), null);
    assertEquals(outbox.enqueue(input), "queued");
    assertEquals(outbox.status("other", "a"), null);
    assertEquals(outbox.status("s", "a"), { state: "queued" });
    assertEquals(outbox.recall("s", "a"), true);
    assertEquals(outbox.status("s", "a"), {
      state: "recalled",
      afterRecall: "first",
    });
    assertEquals(outbox.enqueue(input), "recalled");
    const edited = {
      ...input,
      payload: "After Edit",
      fingerprint: "second",
      afterRecall: "first",
    };
    assertEquals(outbox.enqueue(edited), "queued");
    assertEquals(outbox.active("s").map((row) => outbox.readPayload(row)), [
      "After Edit",
    ]);
    assertEquals(outbox.enqueue(input), undefined);
    assertEquals(outbox.recall("s", "a"), true);
    assertEquals(outbox.enqueue(edited), "recalled");
    assertEquals(outbox.status("s", "a"), {
      state: "recalled",
      afterRecall: "second",
    });
  } finally {
    db.close();
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("outbox upgrade preserves existing claims and pending input across process replacement", () => {
  const path = Deno.makeTempDirSync();
  const open = (upgrade: boolean) => {
    const db = new OtkDb(path, [
      sessionOwnersMigrations,
      ...(upgrade ? [promptOutboxMigrations] : []),
    ], { busyms: 1000 });
    return { db, [Symbol.dispose]: () => db.close() };
  };
  const input = (messageID: string) => ({
    sessionID: "s",
    messageID,
    intent: "queue" as const,
    createdAt: 100,
    payload: JSON.stringify({ text: messageID, attachment: "YQ==" }),
    fingerprint: `captured:${messageID}`,
  });
  try {
    {
      using old = open(false);
      new SessionOwners(old.db).claim("host", ["s"], 77);
    }
    {
      using owner = open(true);
      const outbox = new PromptOutbox(owner.db);
      assertEquals(new SessionOwners(owner.db).get("s"), "host");
      assertEquals(outbox.active("s"), []);
      assertThrows(
        () =>
          owner.db.write((tx) => {
            outbox.enqueue(input("rolled back"), tx);
            throw new Error("rollback");
          }),
        Error,
        "rollback",
      );
      assertEquals(outbox.active("s"), []);
      for (const id of ["z", "a", "third"]) outbox.enqueue(input(id));
      assertEquals(outbox.active("s").map((row) => row.messageID), [
        "z",
        "a",
        "third",
      ]);
      assertEquals(outbox.change("s", "z", "queued", "forwarding"), true);
      assertEquals(outbox.recall("s", "z"), false);
      assertEquals(outbox.recall("s", "third"), true);
      assertEquals(outbox.enqueue(input("third")), "recalled");
    }
    {
      using owner = open(true);
      const outbox = new PromptOutbox(owner.db);
      outbox.recoverInterrupted();
      assertEquals(
        outbox.active("s").map((row) => [
          row.messageID,
          row.state,
          outbox.readPayload(row),
        ]),
        [
          ["z", "uncertain", input("z").payload],
          ["a", "queued", input("a").payload],
        ],
      );
      assertEquals(outbox.change("s", "z", "queued", "forwarded"), false);
      assertEquals(outbox.change("s", "z", "uncertain", "forwarded"), true);
      assertEquals(outbox.enqueue(input("z")), "forwarded");
      assertEquals(outbox.active("s").map((row) => row.messageID), ["a"]);
      assertEquals(new SessionOwners(owner.db).get("s"), "host");
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});

Deno.test("outbox v2 upgrade retains v1 rows and persists consent only for the blocked prompt and boundary", () => {
  const path = Deno.makeTempDirSync();
  const schema = promptOutboxMigrations;
  const input = {
    sessionID: "s",
    messageID: "first",
    intent: "queue" as const,
    createdAt: 100,
    payload: JSON.stringify({ parts: [{ kind: "text", text: "first" }] }),
    fingerprint: "one",
  };
  const scope = { principal: "local", profile: "digest", boundaryID: "old" };
  function open(legacy = false) {
    const db = new OtkDb(path, [
      legacy
        ? {
          ...schema,
          migrations: schema.migrations.slice(0, 1),
        }
        : schema,
    ], { busyms: 1000 });
    return { db, [Symbol.dispose]: () => db.close() };
  }
  try {
    {
      using legacy = open(true);
      legacy.db.connection.prepare(`INSERT INTO prompt_outbox
        (session_id,message_id,intent,created_at,payload,fingerprint,state)
        VALUES(?,?,?,?,?,?,'queued')`).run(
        input.sessionID,
        input.messageID,
        input.intent,
        input.createdAt,
        input.payload,
        input.fingerprint,
      );
    }
    {
      using current = open();
      const store = new PromptOutbox(current.db);
      assertEquals(
        store.active("s").map((
          row,
        ) => [row.messageID, store.readPayload(row), row.branchScope]),
        [
          ["first", input.payload, null],
        ],
      );
      store.enqueue({ ...input, messageID: "second", branchScope: scope });
      assertEquals(
        store.requireConsent("s", "second", "boundary-1", "Not saved"),
        true,
      );
      assertEquals(store.consent("s", "first", "boundary-1"), false);
      assertEquals(store.consent("s", "second", "boundary-2"), false);
      assertEquals(store.consent("s", "second", "boundary-1"), true);
    }
    {
      using current = open();
      const store = new PromptOutbox(current.db);
      assertEquals(
        store.active("s").map((
          row,
        ) => [row.messageID, row.state, row.consentBoundary]),
        [
          ["first", "queued", null],
          ["second", "queued", "boundary-1"],
        ],
      );
      assertEquals(JSON.parse(store.active("s")[1].branchScope!), scope);
      assertEquals(
        store.requireConsent("s", "second", "boundary-2", "Not saved"),
        true,
      );
      assertEquals(store.consent("s", "second", "boundary-1"), false);
      assertEquals(store.recall("s", "second"), true);
      assertEquals(store.active("s").map((row) => row.messageID), ["first"]);
    }
  } finally {
    Deno.removeSync(path, { recursive: true });
  }
});
