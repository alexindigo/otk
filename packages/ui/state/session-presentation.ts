// SPDX-License-Identifier: LGPL-3.0-only
import {
  type BranchHistory,
  equalRecordContent,
  type FeedbackOwner,
  revertPresentation,
  type SessionFailurePlacement,
  sessionFailurePlacement,
  type SessionRevert,
} from "@otk/client";
import { createMemo } from "solid-js";
import { bindFeedback } from "./feedback.ts";

export interface SessionPresentation {
  rollback(): ReturnType<typeof revertPresentation>;
  confirmationMessageID(): string | undefined;
  failures(): SessionFailurePlacement;
  retry(): Promise<void>;
}

/** Bind the existing owners for a mounted session. No placement policy here. */
export function bindSessionPresentation(input: {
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
      const next = revertPresentation(
        input.rollback?.state ?? {},
        requestFeedback(),
        input.history?.state,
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
