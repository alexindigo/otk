// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { TurnOrder } from "../order.ts";

/** Serves IDs newest first, `size` at a time, and counts the pages read. */
function pages(oldestFirst: string[], size = 2) {
  const ids = oldestFirst.toReversed();
  let reads = 0;
  return {
    reads: () => reads,
    read(cursor = "0") {
      reads++;
      const start = Number(cursor), end = start + size;
      return Promise.resolve({
        ids: ids.slice(start, end),
        next: end < ids.length ? String(end) : undefined,
      });
    },
  };
}

const positions = (order: TurnOrder, ids: string[]) =>
  ids.map((id) => order.position(id));

Deno.test("turns are counted from the oldest, and later reads stop early", async () => {
  const order = new TurnOrder();
  await order.refresh(pages(["z", "a", "m", "b", "c"]).read);
  assertEquals(positions(order, ["z", "a", "m", "b", "c"]), [0, 1, 2, 3, 4]);
  const later = pages(["z", "a", "m", "b", "c", "d"]);
  await order.refresh(later.read);
  assertEquals([order.position("d"), later.reads()], [5, 1]);
  assertEquals(order.append("e"), 6);
  assertEquals(order.append("e"), 6);
});

Deno.test("turns removed by a revert give up their positions", async () => {
  const order = new TurnOrder();
  await order.refresh(pages(["a", "b", "c"]).read);
  await order.refresh(pages(["a", "d"]).read);
  assertEquals(positions(order, ["a", "d", "b"]), [0, 1, undefined]);
});

Deno.test("a turn that starts during a read stays the newest", async () => {
  const order = new TurnOrder();
  const source = pages(["a", "b", "c"]);
  await order.refresh((cursor) => {
    order.append("live");
    return source.read(cursor);
  });
  assertEquals(positions(order, ["a", "b", "c", "live"]), [0, 1, 2, 3]);
});

Deno.test("simultaneous reads agree, and a failed one does not block the next", async () => {
  const order = new TurnOrder();
  const failed = order.refresh(() => Promise.reject(new Error("offline")));
  const both = [
    order.refresh(pages(["a", "b"]).read),
    order.refresh(pages(["a", "b", "c"]).read),
  ];
  await assertRejects(() => failed, Error, "offline");
  await Promise.all(both);
  assertEquals(positions(order, ["a", "b", "c"]), [0, 1, 2]);
  await assertRejects(
    () =>
      new TurnOrder().refresh(() => Promise.resolve({ ids: [], next: "x" })),
    Error,
    "did not advance",
  );
});
