// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  OtkDb,
  PromptOutbox,
  promptOutboxMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "../mod.ts";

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
          row.payload,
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
