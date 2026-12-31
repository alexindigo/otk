// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { HistoryReader, sameHistory } from "../history.ts";
import { historyFact } from "../contract-reads.ts";

Deno.test("history preserves native IDs until host attribution exclusion and deduplication", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE session_message(id TEXT,session_id TEXT,time_created INTEGER,type TEXT,data TEXT)",
    );
    for (const [id, at] of [["plugin", 3], ["human", 2]] as const) {
      db.prepare("INSERT INTO session_message VALUES(?,?,?,?,?)").run(
        id,
        "root",
        at,
        "user",
        JSON.stringify({ text: "Why did you stop?" }),
      );
    }
    const reader = new HistoryReader(() => db, { maxrefs: 50, maxbytes: 1024 });
    const rows = await reader.list();
    assertEquals(rows.map(({ messageID }) => messageID), ["plugin", "human"]);
    assertEquals(sameHistory(rows[0], rows[1]), false);
    assertEquals(historyFact(rows[0]).messageID, "plugin");
  } finally {
    db.close();
  }
});
