// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 4: the edited selection fields are parsed once for every input,
// and a direct prompt reports a no-admission blocker as its own refusal.
import { assertEquals, assertThrows } from "@std/assert";
import { HarnessError } from "@otk/harness";
import { OperationFailure } from "@otk/protocol";
import { selectionEdits } from "../../../core/features/prompt-parts.ts";
import { directReceipt } from "../../../core/features/prompt.ts";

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

Deno.test("a direct prompt's blocker is its terminal busy refusal", () => {
  const receipt = { messageID: "msg_a", state: "queued" as const };
  assertEquals(directReceipt(receipt), receipt);
  assertEquals(directReceipt(undefined), null);
  const refused = assertThrows(
    () =>
      directReceipt({
        state: "blocked",
        messageID: "msg_a",
        blocker: "selection-needs-idle",
      }),
    OperationFailure,
  );
  assertEquals([refused.outcome, refused.code], ["rejected", "session.busy"]);
});
