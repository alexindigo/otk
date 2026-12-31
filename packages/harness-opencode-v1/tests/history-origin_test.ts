// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { HistoryReader, sameHistory } from "../history.ts";
import { historyEntry, historyEntryFact } from "../history-mapping.ts";

Deno.test("history preserves native IDs until host attribution exclusion and deduplication", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,data TEXT); CREATE TABLE part(id TEXT,message_id TEXT,data TEXT)",
    );
    for (const [id, at] of [["plugin", 3], ["human", 2]] as const) {
      db.prepare("INSERT INTO message VALUES(?,?,?,?)").run(
        id,
        "root",
        at,
        '{"role":"user"}',
      );
      db.prepare("INSERT INTO part VALUES(?,?,?)").run(
        `part-${id}`,
        id,
        JSON.stringify({ type: "text", text: "Why did you stop?" }),
      );
    }
    const reader = new HistoryReader(() => db, { maxrefs: 50, maxbytes: 1024 });
    const rows = await reader.list();
    assertEquals(rows.map(({ messageID }) => messageID), ["plugin", "human"]);
    assertEquals(sameHistory(rows[0], rows[1]), false);
    assertEquals(historyEntryFact(rows[0]).messageID, "plugin");
    assertEquals(
      historyEntry("human", 2, [{ id: "text", type: "text", text: "same" }])
        ?.messageID,
      "human",
    );
  } finally {
    db.close();
  }
});
