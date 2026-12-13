// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { subagentBody } from "../tool-results.ts";

const child = "ses_child";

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
