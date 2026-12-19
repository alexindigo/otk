// SPDX-License-Identifier: LGPL-3.0-only
import {
  type BranchHistory,
  type BranchHistoryState,
  equalRecordContent,
  type FeedbackOwner,
  revertPresentation,
  sameSessionIdentity,
  type Selection,
  type SessionFailurePlacement,
  sessionFailurePlacement,
  type SessionRevert,
  type SessionRevertState,
} from "@otk/client";
import { createMemo } from "solid-js";
import { bindFeedback } from "./feedback.ts";

export interface SessionPresentation {
  rollback(): ReturnType<typeof revertPresentation>;
  confirmationMessageID(): string | undefined;
  failures(): SessionFailurePlacement;
  retry(): Promise<void>;
}

export function scopedRollbackState(
  target: Selection | undefined,
  rollback: SessionRevert | undefined,
): SessionRevertState {
  if (!target || !rollback) return {};
  const state = rollback.state;
  const matches = state.target
    ? sameSessionIdentity(state.target, target)
    : rollback.matches(target);
  return matches ? state : {};
}

export function scopedBranchHistoryState(
  target: Selection | undefined,
  history: BranchHistory | undefined,
): BranchHistoryState | undefined {
  const state = history?.state;
  return target && sameSessionIdentity(state?.target, target)
    ? state
    : undefined;
}

/** Bind the existing owners for a mounted session. No placement policy here. */
export function bindSessionPresentation(input: {
  target?: () => Selection | undefined;
  rollback?: SessionRevert;
  history?: BranchHistory;
  feedback?: FeedbackOwner;
  failures(): Omit<
    Parameters<typeof sessionFailurePlacement>[0],
    "local" | "retry"
  >;
  retry(): Promise<void>;
}): SessionPresentation {
  const requestFeedback = bindFeedback(() => input.feedback);
  const rollback = createMemo(
    (previous?: ReturnType<typeof revertPresentation>) => {
      const target = input.target?.();
      const next = revertPresentation(
        input.target
          ? scopedRollbackState(target, input.rollback)
          : input.rollback?.state ?? {},
        requestFeedback(),
        input.target
          ? scopedBranchHistoryState(target, input.history)
          : input.history?.state,
      );
      return previous && equalRecordContent(previous, next) ? previous : next;
    },
  );
  return {
    rollback,
    confirmationMessageID: createMemo(() => rollback().confirmationMessageID),
    failures: createMemo(() =>
      sessionFailurePlacement({
        ...input.failures(),
        local: rollback().feedback,
        retry: () => void input.retry(),
      })
    ),
    retry: input.retry,
  };
}
