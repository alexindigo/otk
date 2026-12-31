// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { mapMessage, subagentOutcomeLabel } from "../classify.ts";
import { subagentBody } from "../tool-results.ts";

const child = "ses_child";

Deno.test("2.439: delivered subagent reports label running updates honestly and retain lifecycle facts", () => {
  for (
    const [state, title, active, terminal] of [
      ["running", "update", true, false],
      ["idle", "finished", false, true],
      ["done", "finished", false, true],
      ["finished", "finished", false, true],
      ["stopped", "finished", false, true],
      ["completed", "finished", false, true],
      ["error", "failed", false, true],
      ["cancelled", "cancelled", false, true],
      ["unknown", "finished", null, null],
    ] as const
  ) {
    assertEquals(subagentOutcomeLabel(state), title, state);
    const message = mapMessage(
      {
        id: "notice",
        type: "synthetic",
        time: { created: 1 },
        text: "Report",
        description: "Review",
        metadata: {
          source: "subagent",
          childID: child,
          state,
          agent: "junior",
        },
      },
      "opcv2-parent",
      { order: 1 },
    );
    const part = message?.parts[0];
    if (part?.kind !== "external") throw new Error("Expected external report");
    assertEquals(part.activity?.title, title, state);
    assertEquals(part.activity?.entity?.label, "Junior", state);
    assertEquals(part.activity?.state, {
      key: state,
      label: state,
      facts: { active, terminal },
    }, state);
  }
});

Deno.test("the 2.5.1 background-result subagent envelope is stripped by metadata", () => {
  const text =
    `<background-result kind="subagent" sessionID="${child}" state="error" description="Undelivered failure">\nThe helper failed.\n</background-result>`;
  assertEquals(
    subagentBody(text, child, "error", "Undelivered failure"),
    "The helper failed.",
  );
});

Deno.test("a completed child with outstanding work is wrapped as running", () => {
  const text =
    `<background-result kind="subagent" sessionID="${child}" state="running" description="Review">\nPartial report.\n</background-result>`;
  assertEquals(
    subagentBody(text, child, "completed", "Review"),
    "Partial report.",
  );
  assertEquals(subagentBody(text, child, "error", "Review"), undefined);
});

Deno.test("other background kinds and foreign identities keep their source", () => {
  const codemode =
    `<background-result kind="codemode" id="job" state="completed">\nDone.\n</background-result>`;
  assertEquals(subagentBody(codemode, child, "completed"), undefined);
  const foreign =
    `<background-result kind="subagent" sessionID="ses_other" state="error">\nNo.\n</background-result>`;
  assertEquals(subagentBody(foreign, child, "error"), undefined);
});

Deno.test("the earlier subagent envelope is still stripped", () => {
  assertEquals(
    subagentBody(
      `<subagent sessionID="${child}" state="completed">\nDone.\n</subagent>`,
      child,
      "completed",
    ),
    "Done.",
  );
});
