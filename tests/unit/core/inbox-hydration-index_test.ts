// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { InboxHydrationIndex } from "../../../core/features/inbox-hydration-index.ts";

const EMPTY = `0:${"0".repeat(64)}`;
const BASE =
  0xe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855n;

function leaf(value: number | bigint): string {
  return value.toString(16).padStart(64, "0");
}

/** Deliberately linear oracle: no shared tree, combine function, or power cache. */
function reference(hashes: readonly string[]): string {
  let digest = 0n;
  for (const hash of hashes) {
    digest = (digest * BASE + BigInt(`0x${hash}`)) % (2n ** 256n);
  }
  return `${hashes.length}:${leaf(digest)}`;
}

Deno.test("Inbox hydration index: empty and warm fingerprints do not enumerate keys", () => {
  class ValidatorOnlyIndex extends InboxHydrationIndex {
    override keys(): never {
      throw new Error("Validator attempted to enumerate keys");
    }
  }

  const index = new ValidatorOnlyIndex();
  assertEquals(index.fingerprint(0, 100), EMPTY);
  for (let i = 0; i < 1024; i++) {
    index.set(String(i).padStart(4, "0"), leaf(0));
  }
  assertEquals(index.fingerprint(0, 0), EMPTY);
  assertEquals(index.fingerprint(index.size, 100), EMPTY);
  assertEquals(index.fingerprint(index.size + 3, 100), EMPTY);
  for (const [offset, count] of [[0, 1024], [0, 257], [777, 247], [119, 673]]) {
    assertEquals(index.fingerprint(offset, count), `${count}:${leaf(0)}`);
  }
});

Deno.test("Inbox hydration index: every slice has the same digest after a different insertion order", () => {
  const keys = ["01:b", "01:C", "01:a", "02:a", "05:z", "10:a"].sort();
  const hashes = keys.map((_, i) => leaf(i + 1));
  const ascending = new InboxHydrationIndex();
  const descending = new InboxHydrationIndex();
  keys.forEach((key, i) => ascending.set(key, hashes[i]));
  for (let i = keys.length - 1; i >= 0; i--) {
    descending.set(keys[i], hashes[i]);
  }
  for (let offset = 0; offset <= keys.length; offset++) {
    for (let count = 0; count <= keys.length; count++) {
      const expected = reference(hashes.slice(offset, offset + count));
      assertEquals(ascending.fingerprint(offset, count), expected);
      assertEquals(descending.fingerprint(offset, count), expected);
      assertEquals(
        [...descending.keys(offset, count)],
        keys.slice(offset, offset + count),
      );
    }
  }
  const reordered = new InboxHydrationIndex();
  reordered.set(keys[0], hashes[1]);
  reordered.set(keys[1], hashes[0]);
  assertNotEquals(reordered.fingerprint(0, 2), ascending.fingerprint(0, 2));
});

Deno.test("Inbox hydration index: validates a leaf before replacing or inserting it", () => {
  const index = new InboxHydrationIndex();
  index.set("task", "AF".repeat(32));
  const invalid = [
    "",
    "f".repeat(63),
    "0".repeat(65),
    "0".repeat(63) + "\n",
    "g".repeat(64),
  ];
  for (const bad of invalid) {
    assertThrows(() => index.set("task", bad), TypeError);
    assertThrows(() => index.set("other", bad), TypeError);
  }
  assertEquals(index.size, 1);
  assertEquals(index.fingerprint(0, 1), `1:${"af".repeat(32)}`);
  index.set("task", "af".repeat(32));
  assertEquals(index.fingerprint(0, 1), `1:${"af".repeat(32)}`);
});

Deno.test("Inbox hydration index: rank, point edits, and cursor page boundaries", () => {
  const index = new InboxHydrationIndex();
  assertEquals(index.rank("any"), 0);
  const initial = [["c", 3], ["a", 1], ["e", 5], ["b", 2], ["d", 4]] as const;
  for (const [key, hash] of initial) {
    index.set(key, leaf(hash));
  }
  const page = () => index.fingerprint(index.rank("bb"), 2);
  assertEquals(index.rank(""), 0);
  assertEquals(index.rank("b"), 2);
  assertEquals(index.rank("bb"), 2);
  assertEquals(index.rank("z"), 5);
  assertEquals(page(), reference([leaf(3), leaf(4)]));

  index.set("e", leaf(50)); // Outside the page.
  assertEquals(page(), reference([leaf(3), leaf(4)]));
  index.set("d", leaf(40)); // A point replacement leaves membership unchanged.
  assertEquals(index.size, 5);
  assertEquals(page(), reference([leaf(3), leaf(40)]));
  index.set("bc", leaf(20)); // Insert across the page boundary.
  assertEquals([...index.keys(index.rank("bb"), 2)], ["bc", "c"]);
  assertEquals(page(), reference([leaf(20), leaf(3)]));

  index.delete("c"); // The root has two children at this point.
  assertEquals([...index.keys(0, 10)], ["a", "b", "bc", "d", "e"]);
  assertEquals(page(), reference([leaf(20), leaf(40)]));
  index.delete("b"); // Deleting before the cursor shifts the rank, not the page.
  index.delete("missing");
  assertEquals(index.rank("bb"), 1);
  assertEquals(page(), reference([leaf(20), leaf(40)]));
  for (const key of ["a", "bc", "d", "e"]) index.delete(key);
  assertEquals(index.size, 0);
  assertEquals(page(), EMPTY);
  assertEquals([...index.keys(0, 10)], []);
});

Deno.test("Inbox hydration index: only non-negative integer slice arguments", () => {
  const index = new InboxHydrationIndex();
  index.set("a", leaf(1));
  for (const [offset, count] of [[-1, 1], [0, -1], [0.5, 1], [0, NaN]]) {
    assertThrows(() => index.fingerprint(offset, count), RangeError);
    assertThrows(() => [...index.keys(offset, count)], RangeError);
  }
});

Deno.test("Inbox hydration index: mixed edits and ordered slices match a sorted-map fixture", () => {
  const index = new InboxHydrationIndex();
  const rows = new Map<string, string>();
  let seed = 542313;
  function sample(limit: number): number {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 16) % limit;
  }
  function keyAt(i: number): string {
    return `order:${String(i).padStart(2, "0")}`;
  }
  for (let step = 0; step < 320; step++) {
    const key = keyAt(sample(47));
    if (sample(3) === 0) {
      index.delete(key);
      rows.delete(key);
    } else {
      const hash = leaf((BigInt(seed) << 224n) + BigInt(step));
      index.set(key, hash);
      rows.set(key, hash);
    }

    const sorted = [...rows.keys()].sort();
    assertEquals(index.size, sorted.length, `step ${step}`);
    for (const probe of [key, `${keyAt(sample(47))}:cursor`]) {
      assertEquals(index.rank(probe), sorted.filter((k) => k <= probe).length);
    }
    for (
      const [offset, count] of [
        [0, sorted.length + 1],
        [0, sample(sorted.length + 1)],
        [sample(sorted.length + 1), sorted.length],
        [sample(sorted.length + 2), sample(sorted.length + 2)],
      ]
    ) {
      const keys = sorted.slice(offset, offset + count);
      assertEquals([...index.keys(offset, count)], keys, `step ${step}`);
      assertEquals(
        index.fingerprint(offset, count),
        reference(keys.map((k) => rows.get(k)!)),
        `step ${step}, range ${offset}+${count}`,
      );
    }
  }
});
