// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContentSession,
  OperationFailure,
  promptBranchBoundary,
  type RevertInfo,
} from "@otk/protocol";
import type { LedgerRow } from "@otk/store";

export const promptBranchChanged = "revert.boundary-changed";

/** This fence runs at the prompt POST, after all adapter preparation. */
export async function assertPromptBranchCurrent(
  expected: string | null,
  current: () => Promise<ContentSession>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const actual = promptBranchBoundary(await current());
  signal.throwIfAborted();
  if (actual !== expected) {
    throw new OperationFailure(
      "rejected",
      promptBranchChanged,
      new Error("The staged conversation changed before the prompt POST."),
    );
  }
}

export type PromptBranchVerdict =
  | { kind: "forward" }
  | { kind: "retired" }
  | { kind: "needs-consent"; boundary: string };

type BranchAuthority = Pick<
  LedgerRow,
  "blockedBoundary" | "consentBoundary"
>;
type BranchAdmission =
  & BranchAuthority
  & Pick<LedgerRow, "fingerprint" | "state">;

/** A yielded branch read may outlive an Edit, Send again, or Send anyway. */
export function sameBranchAdmission(
  expected: BranchAdmission,
  current: BranchAdmission | undefined,
): boolean {
  return current !== undefined &&
    current.fingerprint === expected.fingerprint &&
    JSON.stringify(current.state) === JSON.stringify(expected.state) &&
    current.blockedBoundary === expected.blockedBoundary &&
    current.consentBoundary === expected.consentBoundary;
}

export async function decidePromptBranch(
  session: ContentSession,
  authority: BranchAuthority,
  preserve: (revert: RevertInfo) => Promise<boolean>,
): Promise<PromptBranchVerdict> {
  const boundary = promptBranchBoundary(session);
  const { blockedBoundary, consentBoundary } = authority;
  // Once a Send needs a choice, it is not a fresh Send on a different branch.
  const held = blockedBoundary !== null || consentBoundary !== null;
  if (!session.revert || !boundary) {
    return { kind: held ? "retired" : "forward" };
  }
  if (consentBoundary === boundary) return { kind: "forward" };
  if (held) return { kind: "needs-consent", boundary };
  return await preserve(session.revert)
    ? { kind: "forward" }
    : { kind: "needs-consent", boundary };
}
