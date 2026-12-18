// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { SessionID } from "@otk/contract";
import {
  pendingHelperSummary,
  ReportedHelperProgress,
} from "../../../../core/reports/helper-progress.ts";

function owner(): ReportedHelperProgress {
  return new ReportedHelperProgress({
    retain: function retain() {},
    publish: function publish() {},
  });
}

Deno.test("a linked helper with no observed facts shows pending progress", function testPendingHelper() {
  const child = "child" as SessionID;
  assertEquals(owner().display(child), pendingHelperSummary());
  assertEquals(pendingHelperSummary(), {
    state: "digesting",
    revision: 0,
    progress: { state: "pending" },
  });
});

Deno.test("observed and unavailable helpers keep their own summary", function testObservedHelper() {
  const progress = owner(), child = "child" as SessionID;
  progress.activity({ session: child, state: "ended", at: 4 });
  assertEquals(progress.display(child), progress.summary(child));
  assertEquals(progress.display(child)?.state, "ready");
  const unseen = owner(), absent = "absent" as SessionID;
  unseen.unavailable(absent);
  assertEquals(unseen.display(absent), undefined);
});
