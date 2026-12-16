// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sameHistory } from "../history.ts";
import type { HistoryEntry } from "../history-types.ts";

Deno.test("history equality ignores timestamp and display label but preserves recall ranges", function testHistoryIdentity() {
  const base: HistoryEntry = {
    input: "Read the file",
    mode: "normal",
    time: 1,
    parts: [{
      kind: "file",
      source: "path",
      path: "/project/note.txt",
      range: { start: 10 },
      label: "@note",
    }],
  };
  const duplicate = structuredClone(base);
  duplicate.time = 20;
  const part = duplicate.parts[0];
  if (part.kind !== "file" || part.source !== "path") {
    throw new Error("Fixture did not contain a path");
  }
  part.label = "note.txt";
  assertEquals(sameHistory(base, duplicate), true);
  part.range = { start: 10, end: 20 };
  assertEquals(sameHistory(base, duplicate), false);
  assertEquals(sameHistory(undefined, duplicate), false);
});
