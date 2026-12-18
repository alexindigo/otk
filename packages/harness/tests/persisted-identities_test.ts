// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { persistedProjectIdentities } from "../persisted-identities.ts";

Deno.test("startup placement prefers persisted identities and asks native once for bounded misses", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE digest_sessions (
    id TEXT PRIMARY KEY, directory TEXT, project_id TEXT, deleted_at INTEGER
  ); INSERT INTO digest_sessions VALUES
    ('saved', '/saved', 'project', NULL), ('deleted', '/deleted', 'project', 3);`);
  const calls: string[][] = [];
  const rows = await persistedProjectIdentities(
    db,
    ["saved", "saved", "deleted", "missing", "later"],
    1,
    (missing) => {
      calls.push([...missing]);
      return Promise.resolve([
        { id: "missing", directory: "/native" },
        { id: "unsolicited", directory: "/other" },
      ]);
    },
  );
  assertEquals(calls, [["missing"]]);
  assertEquals(rows, [
    { id: "saved", directory: "/saved", projectID: "project" },
    { id: "missing", directory: "/native" },
  ]);
  assertEquals(
    await persistedProjectIdentities(db, ["saved"], 1, () => {
      throw new Error("A saved placement needs no native read");
    }),
    rows.slice(0, 1),
  );
});
