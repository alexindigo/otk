// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { fittedActionControl } from "../components/fitted-action-control.ts";

Deno.test("an overflow action reads current availability and dispatches the current intent", async () => {
  const dispatched: string[] = [];
  let item = { disabled: true, run: () => void dispatched.push("stale") };
  const action = fittedActionControl(() => item);
  assertEquals(action.availability().available, false);

  item = { disabled: false, run: () => void dispatched.push("current") };
  assertEquals(action.availability(), { available: true });
  const result = action.run();
  assertEquals(dispatched, ["current"]);
  assertEquals(await result, { kind: "shown" });
});

Deno.test("a failed fitted intent rejects rather than claiming it was shown", async () => {
  const action = fittedActionControl(() => ({
    run() {
      throw new Error("intent failed");
    },
  }));
  await assertRejects(() => action.run(), Error, "intent failed");
});
