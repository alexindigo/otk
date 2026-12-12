// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { retainMountedRows } from "../components/virtual-list-lifetime.ts";

const box = (top: number, bottom: number, left = 0, right = 100) => ({
  top,
  bottom,
  left,
  right,
});

Deno.test(
  "only live mounted rows omitted by measured demand can be retained",
  () => {
    const reads: string[] = [];
    const retained = retainMountedRows(
      ["admitted", "gone", "detached", "grown"],
      ["admitted", "new"],
      new Set(["admitted", "detached", "grown", "new", "unseen"]),
      (key) => {
        reads.push(key);
        return key === "detached" ? undefined : box(90, 125);
      },
      () => box(0, 100),
    );
    assertEquals(retained, ["grown"]);
    assertEquals(reads, ["detached", "grown"]);
  },
);

Deno.test(
  "a zero footprint survives at a closed edge but not past the clip",
  () => {
    const rows = new Map([
      ["top", box(0, 0)],
      ["bottom", box(100, 100)],
      ["touching", box(100, 110)],
      ["clipped", box(10, 20, 100, 120)],
    ]);
    const live = new Set(rows.keys());
    const retained = (top: number, bottom: number) =>
      retainMountedRows(
        [...live],
        [],
        live,
        (key) => rows.get(key),
        () => box(top, bottom),
      );
    assertEquals(retained(0, 100), ["top", "bottom"]);
    assertEquals(retained(10, 90), []);
    assertEquals(retained(0, 0), []);
  },
);
