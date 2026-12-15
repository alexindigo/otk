// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { type AppliedSelection, planSelection } from "../selection-plan.ts";

Deno.test("native selection distinguishes keeping an effort from explicitly selecting Default", function nativeSelectionPlan() {
  const model = { provider: "fixture", model: "scripted" };
  const applied: AppliedSelection = { agent: "build", model, variant: "high" };
  assertEquals(planSelection(applied, { model }), {
    variant: { kind: "keep" },
  });
  assertEquals(planSelection(applied, { model, selectionEdits: ["variant"] }), {
    variant: { kind: "default" },
    defaultsFrom: "build",
  });
  assertEquals(planSelection(applied, { agent: "review", model }), {
    agent: "review",
    variant: { kind: "default" },
    defaultsFrom: "review",
  });
  assertEquals(planSelection(applied, { agent: "review" }), {
    agent: "review",
    variant: { kind: "keep" },
  });
});
