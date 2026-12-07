// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { createBranchCaptureFlights } from "../../../core/features/saved-branches.ts";
import {
  assertPromptBranchCurrent,
  decidePromptBranch,
  promptBranchChanged,
  sameBranchAdmission,
} from "../../../core/features/prompt-ledger/branch.ts";
import {
  type ContentSession,
  OperationFailure,
  promptBranchBoundary,
} from "@otk/protocol";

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

const fresh = { blockedBoundary: null, consentBoundary: null };

function unavailable(): Promise<boolean> {
  return Promise.resolve(false);
}

function forbiddenPreservation(): never {
  throw new Error("A held prompt must wait for explicit consent");
}

Deno.test("outbox checks the exact staged branch, not the browser hint, after admission", async () => {
  const current = session();
  const checked: string[] = [];
  const verdict = await decidePromptBranch(current, fresh, (revert) => {
    checked.push(revert.boundaryID);
    return Promise.resolve(true);
  });
  assertEquals(verdict, { kind: "forward" });
  assertEquals(checked, ["old"]);
});

Deno.test("a failed copy stays held until explicit consent to the exact stage", async () => {
  const current = session();
  const old = promptBranchBoundary(current)!;
  const hold = { kind: "needs-consent", boundary: old } as const;
  assertEquals(await decidePromptBranch(current, fresh, unavailable), hold);
  assertEquals(
    await decidePromptBranch(
      current,
      { ...fresh, blockedBoundary: old },
      forbiddenPreservation,
    ),
    hold,
  );
  assertEquals(
    await decidePromptBranch(
      current,
      { ...fresh, consentBoundary: old },
      forbiddenPreservation,
    ),
    { kind: "forward" },
  );
});

Deno.test("Restore does not release a held or consented prompt onto the live branch", async () => {
  const current = session();
  const old = promptBranchBoundary(current)!;
  const restored = { ...current, revert: undefined };
  for (
    const authority of [
      { ...fresh, blockedBoundary: old },
      { ...fresh, consentBoundary: old },
    ]
  ) {
    assertEquals(
      await decidePromptBranch(restored, authority, forbiddenPreservation),
      { kind: "retired" },
    );
  }
  assertEquals(
    await decidePromptBranch(restored, fresh, forbiddenPreservation),
    { kind: "forward" },
  );
});

Deno.test("restaging requires its own explicit consent, even for the same tail", async () => {
  const old = promptBranchBoundary(session())!;
  const restaged = session("old", 200);
  const boundary = promptBranchBoundary(restaged)!;
  assertNotEquals(boundary, old);
  for (
    const authority of [
      { ...fresh, blockedBoundary: old },
      { ...fresh, consentBoundary: old },
    ]
  ) {
    assertEquals(
      await decidePromptBranch(restaged, authority, forbiddenPreservation),
      { kind: "needs-consent", boundary },
    );
  }
  assertEquals(
    await decidePromptBranch(
      restaged,
      { ...fresh, consentBoundary: boundary },
      forbiddenPreservation,
    ),
    { kind: "forward" },
  );
});

Deno.test("the pre-POST fence cannot turn outstanding consent into a fresh Send", async () => {
  const current = session();
  const old = promptBranchBoundary(current)!;
  const authority = { ...fresh, consentBoundary: old };
  const signal = new AbortController().signal;
  const restored = { ...current, revert: undefined };
  const restaged = session("next");
  await assertPromptBranchCurrent(old, () => Promise.resolve(current), signal);
  for (const changed of [restored, restaged]) {
    const failure = await assertRejects(
      () =>
        assertPromptBranchCurrent(old, () => Promise.resolve(changed), signal),
      OperationFailure,
    );
    assertEquals(failure.code, promptBranchChanged);
  }
  assertEquals(
    await decidePromptBranch(restored, authority, forbiddenPreservation),
    { kind: "retired" },
  );
  assertEquals(
    await decidePromptBranch(restaged, authority, forbiddenPreservation),
    { kind: "needs-consent", boundary: promptBranchBoundary(restaged)! },
  );
});

Deno.test("a branch check cannot apply after recall or a concurrent consent transition", () => {
  const row = {
    fingerprint: "original",
    state: { phase: "waiting", reason: "consent" },
    blockedBoundary: promptBranchBoundary(session()),
    consentBoundary: null,
  };
  assertEquals(sameBranchAdmission(row, { ...row }), true);
  // A stored state is compared by value, not by object identity.
  assertEquals(
    sameBranchAdmission(row, { ...row, state: { ...row.state } }),
    true,
  );
  assertEquals(sameBranchAdmission(row, undefined), false);
  assertEquals(
    sameBranchAdmission(row, { ...row, fingerprint: "after recall" }),
    false,
  );
  assertEquals(
    sameBranchAdmission(row, {
      ...row,
      state: { phase: "admitted" },
      blockedBoundary: null,
      consentBoundary: row.blockedBoundary,
    }),
    false,
  );
  assertEquals(
    sameBranchAdmission(row, {
      ...row,
      blockedBoundary: promptBranchBoundary(session("old", 200)),
    }),
    false,
  );
});
