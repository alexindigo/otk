// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import { flush } from "solid-js";
import {
  createRowReorderPresentation,
  type RowDrop,
  rowDropElement,
} from "../components/row-reorder.ts";

Deno.test("drop discovery ignores only the marker, not unrelated overlays", () => {
  const marker = {
    closest: (selector: string) =>
      selector === ".otk-project-drop" ? {} as Element : null,
  };
  const unrelated = { closest: () => null };
  const row = { closest: () => null };
  assertStrictEquals(rowDropElement([marker, row]), row);
  assertStrictEquals(rowDropElement([unrelated, marker, row]), unrelated);
  assertEquals(rowDropElement([marker]), undefined);
});

Deno.test("a retained drop cannot clear a newer preview or pending drop", () => {
  const presentation = createRowReorderPresentation<"active">();
  const key = "source";
  const drop: RowDrop<"active"> = {
    section: "active",
    before: "destination",
    target: { before: "destination-id" },
  };

  presentation.showPreview(key, drop);
  const settleFirst = presentation.retainDrop(key, drop);
  flush();
  assertEquals(presentation.snapshot(), { key, drop });

  // Even re-dragging the same row to the same target starts a new preview.
  presentation.showPreview(key);
  flush();
  assertEquals(presentation.snapshot()?.key, key);
  assertEquals(presentation.snapshot()?.drop, undefined);
  presentation.showPreview(key, drop);
  settleFirst();
  flush();
  assertEquals(presentation.snapshot(), { key, drop });

  const settleSecond = presentation.retainDrop(key, drop);
  presentation.showPreview(key, drop);
  const settleLatest = presentation.retainDrop(key, drop);
  settleSecond();
  flush();
  assertEquals(presentation.snapshot(), { key, drop });

  settleLatest();
  flush();
  assertEquals(presentation.snapshot(), undefined);

  presentation.showPreview(key, drop);
  presentation.clearPreview();
  flush();
  assertEquals(presentation.snapshot(), undefined);
});
