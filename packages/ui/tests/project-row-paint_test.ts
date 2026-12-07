// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { projectRowPaint } from "../components/project-row-paint.ts";
import { choicePaint, unsettled } from "../components/Unsettled.tsx";

Deno.test("project row stays busy until both pending changes settle", () => {
  assertEquals(projectRowPaint(undefined, false), undefined);
  assertEquals(unsettled(projectRowPaint(undefined, true)), {
    class: "is-unsettled",
    "aria-busy": "true",
    style: {
      "--unsettled-from": "var(--otk-fg-2)",
      "--unsettled-to": "var(--otk-fg)",
    },
  });
  for (const requestedInactive of [true, false]) {
    assertEquals(projectRowPaint(requestedInactive, true), choicePaint(true));
    assertEquals(projectRowPaint(requestedInactive, false), choicePaint(true));
  }
  assertEquals(projectRowPaint(undefined, false), undefined);
});
