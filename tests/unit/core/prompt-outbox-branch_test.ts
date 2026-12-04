// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals } from "@std/assert";
import {
  decidePromptBranch,
} from "../../../core/features/prompt-outbox-branch.ts";
import { type ContentSession, promptBranchBoundary } from "@otk/protocol";

function session(boundaryID = "old", updated = 100): ContentSession {
  return {
    id: "tstv1-session",
    directory: "/project",
    projectID: "project",
    title: "Branch",
    archived: false,
    time: { created: 1, updated },
    revert: { boundaryID, messageIDs: [boundaryID, "answer"], files: [] },
  };
}

Deno.test("outbox checks the exact staged branch, not the browser hint, after admission", async () => {
  const current = session();
  const checked: string[] = [];
  const verdict = await decidePromptBranch(current, null, async (revert) => {
    checked.push(revert.boundaryID);
    return true;
  });
  assertEquals(verdict, { kind: "forward" });
  assertEquals(checked, ["old"]);
});

Deno.test("outbox retains the prompt without forwarding on failure and binds consent to the exact native stage", async () => {
  const current = session();
  const old = promptBranchBoundary(current)!;
  const unavailable = async () => false;
  assertEquals(await decidePromptBranch(current, null, unavailable), {
    kind: "needs-consent",
    boundary: old,
  });
  assertEquals(await decidePromptBranch(current, old, unavailable), {
    kind: "forward",
  });
  const restaged = session("old", 200);
  assertNotEquals(promptBranchBoundary(restaged), old);
  assertEquals(await decidePromptBranch(restaged, old, unavailable), {
    kind: "needs-consent",
    boundary: promptBranchBoundary(restaged)!,
  });
  const next = session("next");
  assertEquals(await decidePromptBranch(next, old, unavailable), {
    kind: "needs-consent",
    boundary: promptBranchBoundary(next)!,
  });
  assertEquals(
    await decidePromptBranch(
      { ...current, revert: undefined },
      old,
      unavailable,
    ),
    { kind: "forward" },
  );
});
