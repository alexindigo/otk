// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStrictEquals } from "@std/assert";
import type {
  BranchHistory,
  BranchHistoryState,
  Selection,
  SessionRevert,
  SessionRevertState,
} from "@otk/client";
import { bindSessionPresentation } from "../state/session-presentation.ts";

const a = { sidecarId: "local", sessionID: "a" };
const b = { sidecarId: "local", sessionID: "b" };
const record = { boundaryID: "message", messageIDs: ["message"], files: [] };

function rollbackDouble(
  state: SessionRevertState,
  matches: SessionRevert["matches"],
): SessionRevert {
  return { state, matches } as SessionRevert;
}

Deno.test("a mounted session's presentation cannot borrow another session's rollback", () => {
  const input = {
    rollback: rollbackDouble(
      { target: a, phase: "staged", record },
      () => false,
    ),
    failures: () => ({ target: b, transcript: { messageIDs: [] } }),
    retry: () => Promise.resolve(),
  };
  assertEquals(
    bindSessionPresentation(input).rollback().recordState.record,
    record,
  );
  const bound = bindSessionPresentation({ ...input, target: () => b });
  assertEquals(bound.rollback().recordState, {});
});

Deno.test("rollback presentation uses the published identity before a test double's matches", async () => {
  const { scopedRollbackState } = await import(
    "../state/session-presentation.ts"
  );
  const state = {
    target: a,
    phase: "staged",
    record,
  } satisfies SessionRevertState;
  const rollback = rollbackDouble(state, () => true);
  assertStrictEquals(
    scopedRollbackState({ ...a, rootID: "root" }, rollback),
    state,
  );
  assertEquals(scopedRollbackState(b, rollback), {});
  assertEquals(
    scopedRollbackState({ ...a, sidecarId: "remote" }, rollback),
    {},
  );
  assertEquals(scopedRollbackState(undefined, rollback), {});
  assertEquals(scopedRollbackState(a, undefined), {});

  const legacyState = { record };
  const double = rollbackDouble(
    legacyState,
    (target: Selection) => target === a,
  );
  assertStrictEquals(scopedRollbackState(a, double), legacyState);
  assertEquals(scopedRollbackState(b, double), {});
});

Deno.test("branch history is shown only for its published session", async () => {
  const { scopedBranchHistoryState } = await import(
    "../state/session-presentation.ts"
  );
  const state: BranchHistoryState = { target: a, branches: [], pending: false };
  const history = { state } as BranchHistory;
  assertStrictEquals(scopedBranchHistoryState(a, history), state);
  assertEquals(scopedBranchHistoryState(b, history), undefined);
  assertEquals(scopedBranchHistoryState(undefined, history), undefined);
  assertEquals(scopedBranchHistoryState(a, undefined), undefined);
  state.target = undefined;
  assertEquals(scopedBranchHistoryState(a, history), undefined);
});

Deno.test("only a live, non-confirming revert row can be revealed", async () => {
  const { stagedRevertRevealKey } = await import(
    "../components/transcript-rows.ts"
  );
  const hasRow = (key: string) => key === "revert:message";
  assertEquals(
    stagedRevertRevealKey({ phase: "staged", record }, hasRow),
    "revert:message",
  );
  assertEquals(
    stagedRevertRevealKey({
      phase: "staging",
      confirmation: { kind: "revert", messageID: "message" },
    }, hasRow),
    "revert:message",
  );
  assertEquals(
    stagedRevertRevealKey({ phase: "confirming", record }, hasRow),
    undefined,
  );
  assertEquals(
    stagedRevertRevealKey({ phase: "staged", record }, () => false),
    undefined,
  );
  assertEquals(stagedRevertRevealKey({}, hasRow), undefined);
});
