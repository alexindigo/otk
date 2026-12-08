// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { HarnessError } from "@otk/harness";
import type { ViewLease } from "@otk/protocol";
import { viewLease } from "../../../core/ws/params.ts";

const view = { epoch: 1, selected: "tstv1-core", crumbs: [], rows: [] };

Deno.test("view lease carries a new peer's attention watermark alongside selection", () => {
  const declared: ViewLease = {
    ...view,
    attentionWatermark: 1_796_723_000_000,
  };
  const parsed = viewLease(JSON.parse(JSON.stringify(declared)));
  assertEquals(parsed.attentionWatermark, declared.attentionWatermark);
  assertEquals(parsed.selected, declared.selected);
});

Deno.test("legacy view leases omit the watermark and malformed watermarks are rejected", () => {
  assertEquals(viewLease(view).attentionWatermark, undefined);
  for (const attentionWatermark of [null, "123", -1, 0.5, 2 ** 53]) {
    assertThrows(
      () => viewLease({ ...view, attentionWatermark }),
      HarnessError,
      "Invalid view lease",
    );
  }
});
