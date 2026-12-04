// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { createBranchCaptureFlights } from "../../../core/features/saved-branches.ts";
import {
  decidePromptBranch,
} from "../../../core/features/prompt-outbox-branch.ts";
import { type ContentSession, promptBranchBoundary } from "@otk/protocol";

Deno.test("the outbox can join admitted captures only for its saved branch scope and boundary", async () => {
  const owner = { principal: "owner", profile: "profile" };
  const flights = createBranchCaptureFlights();
  const capture = Promise.withResolvers<string>();
  const first = flights.track(
    owner,
    "session",
    "boundary",
    () => capture.promise,
  );
  const failed = Promise.withResolvers<string>();
  const second = flights.track(
    owner,
    "session",
    "boundary",
    () => failed.promise,
  );
  const joined = flights.current(owner, "session", "boundary");
  assertEquals(joined.length, 2);
  assertEquals(
    flights.current({ ...owner, profile: "different" }, "session", "boundary"),
    [],
  );
  assertEquals(flights.current(owner, "other-session", "boundary"), []);
  assertEquals(flights.current(owner, "session", "other-boundary"), []);
  const result = Promise.allSettled(joined);
  capture.resolve("saved");
  assertEquals(await first, "saved");
  assertEquals(flights.current(owner, "session", "boundary").length, 1);
  const rejection = assertRejects(() => second, Error, "stale");
  failed.reject(new Error("stale"));
  await rejection;
  assertEquals((await result).map(({ status }) => status), [
    "fulfilled",
    "rejected",
  ]);
  assertEquals(flights.current(owner, "session", "boundary"), []);
});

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
  const verdict = await decidePromptBranch(current, null, (revert) => {
    checked.push(revert.boundaryID);
    return Promise.resolve(true);
  });
  assertEquals(verdict, { kind: "forward" });
  assertEquals(checked, ["old"]);
});

Deno.test("outbox retains the prompt without forwarding on failure and binds consent to the exact native stage", async () => {
  const current = session();
  const old = promptBranchBoundary(current)!;
  const unavailable = () => Promise.resolve(false);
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
