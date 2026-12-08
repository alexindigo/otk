// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";
import { equalRecordContent, reconcileKeyed } from "../reconcile-keyed.ts";

Deno.test("keyed reconciliation retains the sequence and records by content", () => {
  const a = { id: "a", label: "same", payload: [0] };
  const b = { id: "b", label: "before", payload: [1] };
  const previous = [a, b];
  const key = (record: typeof a) => record.id;
  assertStrictEquals(
    reconcileKeyed(previous, structuredClone(previous), key),
    previous,
  );
  const changed = { ...b, label: "after" };
  const added = { ...a, id: "c" };
  const next = reconcileKeyed(
    previous,
    [changed, added, structuredClone(a)],
    key,
  );
  assertNotStrictEquals(next, previous);
  assertStrictEquals(next[0], changed);
  assertStrictEquals(next[1], added);
  assertStrictEquals(next[2], a);
  const reordered = reconcileKeyed(previous, structuredClone([b, a]), key);
  assertStrictEquals(reordered[0], b);
  assertStrictEquals(reordered[1], a);
  assertStrictEquals(reconcileKeyed(previous, [{ ...a }], key)[0], a);
});

Deno.test("structural equality permits key order but not unequal or opaque values", () => {
  assertEquals(
    equalRecordContent({ a: true, b: [2] }, { b: [2], a: true }),
    true,
  );
  assertEquals(equalRecordContent({ a: 2 }, { b: 2 }), false);
  assertEquals(equalRecordContent([1, 2], [2, 1]), false);
  assertEquals(equalRecordContent(new Map(), new Map()), false);
  assertEquals(equalRecordContent(() => 1, () => 1), false);
});
