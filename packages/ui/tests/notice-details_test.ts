// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { detailsAddFacts } from "../components/notice-details.ts";

const reason = "Files are shared with the original.";
const summary = { shown: ['Forked from "Source"', reason], reason };

Deno.test("toast Details omits a reason-only notice and repeated facts", () => {
  assertEquals(detailsAddFacts(summary), false);
  assertEquals(
    detailsAddFacts({
      ...summary,
      failure: {
        value: { diagnosticID: "validation" },
        recovery: " ",
        details: reason,
      },
    }),
    false,
  );
  const target = "Source session";
  assertEquals(
    detailsAddFacts({ ...summary, shown: [...summary.shown, target], target }),
    false,
  );
});

Deno.test("toast Details keeps each kind of extra fact independently", () => {
  for (
    const added of [
      { reason: `${reason} Drafts are not shared.` },
      { target: "The detached worktree" },
      { failure: { value: { diagnosticID: "failure-123" } } },
      { failure: { details: "The journal is read-only." } },
      { failure: { recovery: "Check the journal permissions." } },
      { injected: true },
    ]
  ) {
    assertEquals(detailsAddFacts({ ...summary, ...added }), true);
    assertEquals(
      detailsAddFacts({ ...summary, ...added, referenceOnly: true }),
      false,
    );
  }
});
