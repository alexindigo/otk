// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContentSession,
  OperationFailure,
  promptBranchBoundary,
  type RevertInfo,
} from "@otk/protocol";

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
  | { kind: "needs-consent"; boundary: string };

export async function decidePromptBranch(
  session: ContentSession,
  consent: string | null,
  preserve: (revert: RevertInfo) => Promise<boolean>,
): Promise<PromptBranchVerdict> {
  const boundary = promptBranchBoundary(session);
  if (!session.revert || !boundary || consent === boundary) {
    return { kind: "forward" };
  }
  return await preserve(session.revert)
    ? { kind: "forward" }
    : { kind: "needs-consent", boundary };
}
