// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { OtkDb } from "../db.ts";
import { Finishes, finishesMigrations } from "../features/finishes.ts";
import {
  SessionOwners,
  sessionOwnersMigrations,
} from "../features/session-owners.ts";
import { writeStartupHistory } from "../features/startup-history.ts";

Deno.test("history claim and terminal mutation share one owner transaction", async () => {
  const root = await Deno.makeTempDir({ prefix: "history-write-" });
  const db = new OtkDb(root, [sessionOwnersMigrations, finishesMigrations], {
    busyms: 0,
  });
  try {
    const owners = new SessionOwners(db);
    const finishes = new Finishes(db);
    owners.claim("foreign", ["parent"], 1);
    assertEquals(
      db.write((tx) =>
        writeStartupHistory(owners, finishes, tx, {
          instance: "primary",
          firstSeen: 2,
          rows: [{ id: "blocked", parentID: "parent", terminal: 3 }, {
            id: "kept",
            terminal: 5,
          }, { id: "kept", terminal: 4 }],
        })
      ),
      {
        accepted: [1, 2],
        claimed: ["kept"],
        conflicts: [{ id: "parent", owner: "foreign" }],
        terminals: [{ id: "kept", terminal: 5 }],
      },
    );
    assertEquals(owners.get("blocked"), undefined);
    assertEquals(finishes.tokens(), { kept: 5 });
    assertThrows(
      () =>
        db.write((tx) => {
          writeStartupHistory(owners, finishes, tx, {
            instance: "primary",
            firstSeen: 2,
            rows: [{ id: "rolled-back", terminal: 6 }],
          });
          throw new Error("abort transaction");
        }),
      Error,
      "abort transaction",
    );
    assertEquals(owners.get("rolled-back"), undefined);
    assertEquals(finishes.tokens(), { kept: 5 });
  } finally {
    db.close();
    await Deno.remove(root, { recursive: true });
  }
});
