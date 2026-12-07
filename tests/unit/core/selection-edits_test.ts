// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 4: the edited selection fields are parsed once for every input.
import { assertEquals, assertThrows } from "@std/assert";
import { HarnessError } from "@otk/harness";
import { selectionEdits } from "../../../core/features/prompt-parts.ts";

Deno.test("selection edits are parsed, sorted and checked", () => {
  assertEquals(selectionEdits({}), {});
  assertEquals(selectionEdits({ selectionEdits: ["variant", "agent"] }), {
    selectionEdits: ["agent", "variant"],
  });
  assertEquals(selectionEdits({ selectionEdits: [] }), { selectionEdits: [] });
  for (
    const bad of [["agent", "agent"], ["mode"], "agent", [1]] as unknown[]
  ) {
    assertThrows(() => selectionEdits({ selectionEdits: bad }), HarnessError);
  }
});
