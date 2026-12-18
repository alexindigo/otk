// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  type AppliedSelection,
  planSelection,
  selectionFieldEdited,
} from "../selection-plan.ts";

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

Deno.test("selectionFieldEdited treats omitted tracking as edited and enforces explicit edit lists", function selectionFieldEditedUnit() {
  assertEquals(selectionFieldEdited({}, "agent"), true);
  assertEquals(selectionFieldEdited({}, "model"), true);
  assertEquals(selectionFieldEdited({}, "variant"), true);
  assertEquals(selectionFieldEdited({ selectionEdits: [] }, "agent"), false);
  assertEquals(selectionFieldEdited({ selectionEdits: [] }, "model"), false);
  assertEquals(selectionFieldEdited({ selectionEdits: [] }, "variant"), false);
  assertEquals(
    selectionFieldEdited({ selectionEdits: ["model"] }, "model"),
    true,
  );
  assertEquals(
    selectionFieldEdited({ selectionEdits: ["model"] }, "agent"),
    false,
  );
});

Deno.test("planSelection ignores unedited fields when selectionEdits is provided", function selectionEditsPlan() {
  const actual = {
    provider: "openrouter",
    model: "~google/gemini-neon-latest",
  };
  const stale = { provider: "google", model: "gemini-4-neon" };
  const applied: AppliedSelection = { agent: "build", model: actual };

  // Full composer payload with no edits must plan zero native switches.
  assertEquals(
    planSelection(applied, {
      agent: "build",
      model: stale,
      variant: "high",
      selectionEdits: [],
    }),
    { variant: { kind: "keep" } },
  );
  assertEquals(
    planSelection(applied, {
      agent: "plan",
      model: stale,
      variant: "high",
      selectionEdits: [],
    }),
    { variant: { kind: "keep" } },
  );

  // Explicit model edit plans switchModel and carries variant.
  assertEquals(
    planSelection(applied, {
      agent: "plan",
      model: stale,
      variant: "high",
      selectionEdits: ["model"],
    }),
    {
      model: stale,
      variant: { kind: "set", value: "high" },
    },
  );

  // Explicit agent-only edit plans switchAgent without touching unedited model/variant.
  assertEquals(
    planSelection(applied, {
      agent: "plan",
      model: stale,
      variant: "high",
      selectionEdits: ["agent"],
    }),
    {
      agent: "plan",
      variant: { kind: "keep" },
    },
  );

  // Legacy caller without selectionEdits preserves diff-against-applied behavior.
  assertEquals(
    planSelection(applied, {
      agent: "build",
      model: stale,
      variant: "high",
    }),
    {
      model: stale,
      variant: { kind: "set", value: "high" },
    },
  );
});
