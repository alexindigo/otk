// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  fitOverflow,
  groupOverflowItems,
  itemExceedsOverflowRow,
  overflowPreference,
} from "../overflow.ts";

Deno.test("itemExceedsOverflowRow compacts only a single item wider than the available row", () => {
  assertEquals(itemExceedsOverflowRow(400, 320), true);
  assertEquals(itemExceedsOverflowRow(320, 320), false);
  assertEquals(itemExceedsOverflowRow(180, 320), false);
  assertEquals(itemExceedsOverflowRow(400, 0), false);
  assertEquals(itemExceedsOverflowRow(undefined, 320), false);
});

Deno.test("groupOverflowItems groups consecutive items with the same key and keeps keys unique", () => {
  const items = [
    { key: "r1", family: "r1" },
    { key: "h1", family: "r1" },
    { key: "h2", family: "r1" },
    { key: "r2", family: "r2" },
    { key: "wait", family: undefined },
    { key: "h3", family: "r1" },
    { key: "h4", family: "r1" },
  ];
  assertEquals(
    groupOverflowItems(items, (item) => item.family).map((g) => [
      g.key,
      g.items.map((item) => item.key),
    ]),
    [
      ["r1", ["r1", "h1", "h2"]],
      ["r2", ["r2"]],
      ["wait", ["wait"]],
      ["r1#1", ["h3", "h4"]],
    ],
  );
  assertEquals(groupOverflowItems([], () => undefined), []);
});

Deno.test("overflow partitions by measured width, preserving required identity and preference order", () => {
  const keys = ["root", "a", "b", "selected", "tail"],
    widths = new Map(keys.map((key) => [key, 80]));
  assertEquals(
    fitOverflow({
      keys,
      widths,
      available: 260,
      required: ["selected"],
      preferred: ["root", "b"],
      moreWidth: 28,
      gap: 4,
    }),
    { visible: ["root", "selected"], overflow: ["a", "b", "tail"] },
  );
  assertEquals(
    fitOverflow({
      keys,
      widths,
      available: 500,
      required: ["selected"],
      moreWidth: 28,
      gap: 4,
    }),
    { visible: keys, overflow: [] },
  );
  assertEquals(
    fitOverflow({
      keys,
      widths,
      available: 30,
      required: ["selected"],
      moreWidth: 28,
      gap: 4,
    }),
    { visible: ["selected"], overflow: ["root", "a", "b", "tail"] },
  );
});

Deno.test("overflow preference follows ancestry rather than adjacent unrelated chips", () => {
  const parents: Record<string, string> = {
    selected: "parent",
    parent: "grandparent",
    grandparent: "root",
  };
  assertEquals(
    overflowPreference(
      ["root", "unrelated", "grandparent", "parent", "selected"],
      "selected",
      (key) => parents[key],
    ),
    ["root", "parent", "grandparent", "unrelated", "selected"],
  );
  assertEquals(
    overflowPreference(
      ["root", "a", "b"],
      "b",
      (key) => key === "b" ? "a" : "b",
    ),
    ["root", "a", "b"],
  );
});

Deno.test("required items remain visible to wrap when their widths exceed the lane", () => {
  const input = {
    keys: ["other", "root", "parent", "selected", "editing", "tail"],
    widths: new Map(
      ["other", "root", "parent", "selected", "editing", "tail"].map(
        (key) => [key, 120],
      ),
    ),
    available: 300,
    required: ["root", "parent", "selected", "editing"],
    moreWidth: 28,
    gap: 4,
  };
  assertEquals(fitOverflow(input), {
    visible: ["root", "parent", "selected", "editing"],
    overflow: ["other", "tail"],
  });
});
