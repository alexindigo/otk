// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { transcriptOpeningReady } from "../components/transcript-opening.ts";

Deno.test("addendum 6: a transcript holding only browser-held Sends opens before its history", () => {
  const held = new Set(["held"]);
  const ready = (
    loading: boolean,
    continuity: string,
    messageIDs: string[],
  ) =>
    transcriptOpeningReady({
      loading,
      continuity,
      messageIDs,
      held: (id) => held.has(id),
    });
  assertEquals(ready(false, "ready", []), true);
  assertEquals(ready(true, "loading", []), false);
  assertEquals(ready(true, "loading", ["held"]), true);
  // Any native row waits for the history it belongs to.
  assertEquals(ready(true, "loading", ["held", "native"]), false);
  assertEquals(ready(false, "loading", ["native"]), false);
  assertEquals(ready(false, "missing", ["held"]), false);
});
