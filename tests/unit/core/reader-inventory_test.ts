// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import {
  currentInstanceInventory,
  missingReaderSessions,
} from "../../../core/digest/reader-inventory.ts";

Deno.test("a complete reader census retires only missing cached revisions", function inventory() {
  const present = "test-present" as SessionID;
  assertEquals(
    currentInstanceInventory({
      scope: { kind: "directory" },
      ids: [],
      authority: "current",
    }),
    undefined,
  );
  assertEquals(
    currentInstanceInventory({
      scope: { kind: "instance" },
      ids: [],
      authority: "stale",
    }),
    undefined,
  );
  const complete = currentInstanceInventory({
    scope: { kind: "instance" },
    ids: [present],
    authority: "current",
  })!;
  const cut = new Map([["test-old", 1], [present, 1], ["test-live", 1], [
    "test-tombstone",
    1,
  ]]);
  assertEquals(
    missingReaderSessions(complete, cut, [
      { id: "test-old", revision: 1, deleted_at: null },
      { id: present, revision: 1, deleted_at: null },
      { id: "test-live", revision: 2, deleted_at: null },
      { id: "test-tombstone", revision: 1, deleted_at: 14 },
      { id: "test-new", revision: 1, deleted_at: null },
    ]),
    ["test-old"],
  );
});

Deno.test("retirement skips sessions observed live during the scan even when revision is unchanged", function observedDuringScan() {
  const present = "test-present" as SessionID;
  const complete = currentInstanceInventory({
    scope: { kind: "instance" },
    ids: [present],
    authority: "current",
  })!;
  const cut = new Map([["test-old", 1], ["test-observed", 1], [present, 1]]);
  const observed = new Set(["test-observed"]);
  assertEquals(
    missingReaderSessions(
      complete,
      cut,
      [
        { id: "test-old", revision: 1, deleted_at: null },
        { id: "test-observed", revision: 1, deleted_at: null },
        { id: present, revision: 1, deleted_at: null },
      ],
      observed,
    ),
    ["test-old"],
  );
});
