// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { HarnessError } from "@otk/harness";
import type { ViewLease } from "@otk/protocol";
import { viewLease } from "../../../core/ws/params.ts";

const view = { epoch: 1, selected: "tstv1-core", crumbs: [], rows: [] };

Deno.test("viewLease parses qualified selection and optional fields", () => {
  const declared: ViewLease = {
    ...view,
    directory: "/p",
    references: ["tstv1-ref"],
    historyNeighbors: ["tstv1-prev"],
    query: "search",
  };
  const parsed = viewLease(JSON.parse(JSON.stringify(declared)));
  assertEquals(parsed, declared);
});

Deno.test("viewLease rejects malformed epochs, selections, and neighbor counts", () => {
  for (
    const invalid of [
      { ...view, epoch: -1 },
      { ...view, selected: "not-qualified" },
      { ...view, historyNeighbors: ["tstv1-a", "tstv1-b", "tstv1-c"] },
    ]
  ) {
    assertThrows(
      () => viewLease(invalid),
      HarnessError,
      "Invalid view lease",
    );
  }
});
