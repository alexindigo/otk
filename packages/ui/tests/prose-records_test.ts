// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { retainProseRecords } from "../components/prose-records.ts";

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
