// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertStrictEquals } from "@std/assert";
import {
  proseContentKeys,
  retainProseRecords,
} from "../components/prose-records.ts";

Deno.test("equal settled content reuses its slot key even when unequal content hashes collide", () => {
  const key = proseContentKeys<{ text: string }>(() => "collision");
  const first = key({ index: 0, value: { text: "Heading" } });
  const second = key({ index: 0, value: { text: "Replacement" } });
  assertNotEquals(first, second);
  assertEquals(key({ index: 0, value: { text: "Heading" } }), first);
  assertEquals(key({ index: 0, value: { text: "Replacement" } }), second);
  assertNotEquals(key({ index: 1, value: { text: "Heading" } }), first);
});

Deno.test("a replacement of the open prose suffix preserves settled slot records", () => {
  const previous = retainProseRecords([{ b: "heading" }, { b: "paragraph" }]);
  const next = retainProseRecords([
    { b: "heading" },
    { b: "table" },
    { b: "code" },
  ], previous);
  assertStrictEquals(next[0], previous[0]);
  assertEquals(next.map(({ index }) => index), [0, 1, 2]);
  assertEquals(next[1].value.b, "table");
  assertStrictEquals(
    retainProseRecords(next.map(({ value }) => value), next),
    next,
  );
});
