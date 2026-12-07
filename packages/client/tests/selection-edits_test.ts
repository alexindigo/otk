// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 4, rule 2: a Send carries which selection fields the person
// changed; the captured rest keeps the session's applied selection.
import { assertEquals } from "@std/assert";
import { emptyDraft } from "../drafts.ts";
import {
  effectiveSelection,
  selectionEdits,
  submittedChoices,
} from "../prompt-selection.ts";

const offered = (variant: string) => variant === "high";

Deno.test("only fields the person changed are edits", () => {
  assertEquals(selectionEdits(emptyDraft(), true, offered), []);
  assertEquals(
    selectionEdits(
      { ...emptyDraft(), agent: "plan", model: { provider: "p", model: "m" } },
      true,
      offered,
    ),
    ["agent", "model"],
  );
  // Explicit Default and an offered variant are edits.
  assertEquals(
    selectionEdits({ ...emptyDraft(), variant: undefined }, true, offered),
    ["variant"],
  );
  assertEquals(
    selectionEdits({ ...emptyDraft(), variant: "high" }, true, offered),
    ["variant"],
  );
  // A variant the catalog no longer offers is never a reset.
  assertEquals(
    selectionEdits({ ...emptyDraft(), variant: "gone" }, true, offered),
    [],
  );
  // Shell mode has no variant.
  assertEquals(
    selectionEdits({ ...emptyDraft(), variant: "high" }, false, offered),
    [],
  );
});

Deno.test("a restored selection is captured context, not an edit", () => {
  const selection = effectiveSelection(emptyDraft(), {
    agents: [],
    context: {
      agent: "build",
      model: { provider: "p", model: "m" },
      variant: "high",
    },
  });
  assertEquals(selection.input.agent, "build");
  assertEquals(selection.selectionEdits, []);
  assertEquals(submittedChoices(selection), {
    agent: "build",
    model: { provider: "p", model: "m" },
    variant: "high",
    selectionEdits: [],
  });
});
