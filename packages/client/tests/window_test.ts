// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import { createWindow, windowLayout } from "@otk/client";

Deno.test("window layout publishes only the changed geometry leaf", () => {
  const model = createWindow();
  model.update(["a", "b", "c", "d"], () => 20);
  const observe = () => model.range(0, 15, 0, ["c"]);
  const first = windowLayout(model, observe());
  assertEquals(first.items, [{ key: "a", before: 0 }, {
    key: "c",
    before: 20,
  }]);
  assertEquals(first.after, 20);
  assertStrictEquals(windowLayout(model, observe(), first), first);
  model.measure("b", 25, 100);
  const next = windowLayout(model, observe(), first);
  assertEquals(next.items[1], { key: "c", before: 25 });
  assertStrictEquals(next.items[0], first.items[0]);
  assertStrictEquals(next.range.visibleKeys, first.range.visibleKeys);
  assertEquals(next.after, first.after);
  assertEquals(next.inlineSize, 100);
});

Deno.test("window inline footprint survives range retirement and shared-cache remounts", () => {
  const heights = new Map<string, number>(), widths = new Map<string, number>();
  let revision = "lane-100";
  const make = () =>
    createWindow(heights, (key) => `${revision}:${key}`, widths);
  const window = make();
  window.update(["prose", "image"], () => 30);
  window.measure("prose", 200, 600);
  window.measure("image", 198, 230);
  assertEquals(window.range(201, 50).visibleKeys, ["image"]);
  assertEquals(window.inlineSize(), 600);
  const remounted = make();
  remounted.update(["prose", "image"], () => 30);
  assertEquals(remounted.inlineSize(), 600);
  remounted.update(["image"], () => 30);
  assertEquals(remounted.inlineSize(), 230);
  revision = "lane-125";
  remounted.update(["image"], () => 30);
  assertEquals(remounted.inlineSize(), 230);
  assertEquals(remounted.measured("image"), false);
  remounted.measure("image", 247.5, 287.5);
  assertEquals(remounted.inlineSize(), 287.5);
  remounted.clearInline();
  assertEquals(remounted.inlineSize(), 0);
  assertEquals(remounted.size("image"), 247.5);
});

Deno.test("a measured row keeps committed block and inline geometry until replacement", () => {
  let footprint = "settled";
  const window = createWindow(new Map(), (key) => `${key}:${footprint}`);
  window.update(["source", "following"], () => 30);
  window.measure("source", 820, 664);
  window.measure("following", 40, 240);
  const anchor = window.anchor(558);
  assertEquals(anchor, { key: "source", offset: 558 });

  footprint = "new-content";
  window.update(["source", "following"], () => 20);
  assertEquals(window.measured("source"), false);
  assertEquals(window.range(558, 100).visibleKeys, ["source"]);
  assertEquals(window.restore(anchor), 558);
  assertEquals(window.offset("following"), 820);
  assertEquals(window.inlineSize(), 664);

  window.measure("source", 780, 650);
  assertEquals(window.measured("source"), true);
  assertEquals(window.offset("following"), 780);
  assertEquals(window.inlineSize(), 650);
});

Deno.test("a new source measurement revokes its previous inline contribution", () => {
  let source = "old";
  const window = createWindow(new Map(), (key) => `${source}:${key}`);
  window.update(["text"], () => 30);
  window.measure("text", 100, 600);
  source = "replacement";
  window.measure("text", 30, 120);
  assertEquals(window.inlineSize(), 120);
});

Deno.test("zero extent retains a materialization frontier without rendering the whole collection", () => {
  const window = createWindow();
  const keys = Array.from({ length: 10000 }, (_, i) => `empty-${i}`);
  window.update(keys, () => 30);
  for (const key of keys) window.measure(key, 0);
  assertEquals(window.range(0, 300).visibleKeys, ["empty-9999"]);
  assertEquals(window.range(0, 0).visibleKeys, []);
});

Deno.test("an estimate equal to the measured size is still only an estimate until recorded", () => {
  const window = createWindow();
  window.update(["source"], () => 30);
  assertEquals(window.measured("source"), false);
  assertEquals(window.measure("source", 30), true);
  assertEquals(window.measured("source"), true);
  window.update(["older", "source"], () => 30);
  assertEquals(window.measured("source"), true);
  assertEquals(window.measured("older"), false);
  assertEquals(window.measure("older", 0), true);
  assertEquals(window.measured("older"), true);
  assertEquals(window.offset("source"), 0);
  assertEquals(window.invalidate("older"), true);
  assertEquals(window.measured("older"), false);
  assertEquals(window.offset("source"), 30);
});

Deno.test("explicit interaction pins materialize nested rows outside viewport geometry", () => {
  const window = createWindow();
  window.update(["first", "middle", "last"], () => 30);
  assertEquals(window.range(900, 0, 0, ["first", "last"]).visibleKeys, [
    "first",
    "last",
  ]);
  assertEquals(window.range(900, 0).visibleKeys, []);
});

Deno.test("measured windows bound rows, retain disjoint pins and preserve identity anchors", () => {
  const keys = Array.from({ length: 10000 }, (_, i) => `row-${i}`);
  const window = createWindow();
  window.update(keys, () => 30);
  const first = window.range(3000, 300, 5, ["row-2"]);
  assertEquals(first.start, 95);
  assertEquals(first.end, 115);
  assertEquals(first.visibleKeys.length, 21);
  assertEquals(first.visibleKeys[0], "row-2");
  assertEquals(first.before, 2850);
  assertEquals(first.after, 300000 - 3450);
  const anchor = window.anchor(3007)!;
  assertEquals(anchor, { key: "row-100", offset: 7 });
  window.measure("row-3", 65);
  assertEquals(window.restore(anchor), 3042);
  const reordered = [...keys.slice(5), ...keys.slice(0, 5)];
  window.update(reordered, () => 30);
  assertEquals(window.restore(anchor), 2857);
  assertEquals(window.offset("row-3"), 299940);
  assert(window.range(0, 0).visibleKeys.length === 0);
  window.update([], () => 30);
  assertEquals(window.range(999, 300).visibleKeys, []);
});

Deno.test("list interaction state is scoped by server directory and optional task without DOM", async () => {
  const { createListScopes } = await import("@otk/client");
  const scopes = createListScopes();
  const a = scopes.get({ sidecarId: "one", directory: "/p" });
  a.search("needle");
  a.position({ anchor: { key: "row", offset: 8 }, scrollTop: 21 });
  assertEquals(a.query, "needle");
  assertEquals(a.anchor, { key: "row", offset: 8 });
  assertEquals(a.scrollTop, 21);
  assertEquals(scopes.get({ sidecarId: "two", directory: "/p" }).query, "");
  assertEquals(
    scopes.get({ sidecarId: "one", directory: "/p" }, "task").query,
    "",
  );
  assertEquals(scopes.get({ sidecarId: "one", directory: "/p" }), a);
  scopes.remove("one");
  assertEquals(scopes.get({ sidecarId: "one", directory: "/p" }).query, "");
});
