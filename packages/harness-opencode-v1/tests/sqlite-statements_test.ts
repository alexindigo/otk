// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { cachedStatements } from "../sqlite-statements.ts";

Deno.test("V1 reuses native statements and evicts the least recently used shape", function testCachedStatements() {
  const db = cachedStatements(new DatabaseSync(":memory:"), 2);
  try {
    const first = db.prepare("SELECT 1 AS value");
    const second = db.prepare("SELECT 2 AS value");
    assertStrictEquals(db.prepare("SELECT 1 AS value"), first);
    db.prepare("SELECT 3 AS value");
    assertStrictEquals(db.prepare("SELECT 1 AS value"), first);
    const replacement = db.prepare("SELECT 2 AS value");
    assertNotStrictEquals(replacement, second);
    assertEquals(replacement.get()?.value, 2);
  } finally {
    db.close();
  }
});
