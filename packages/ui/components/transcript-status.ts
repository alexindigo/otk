// SPDX-License-Identifier: LGPL-3.0-only
import type { NewerMessagesState, TranscriptOwner } from "@otk/client";

export interface TranscriptActivity {
  loading?: boolean;
  paging?: boolean;
  continuity?: string;
  messageIDs?: readonly string[];
  transcript?: {
    state: Partial<
      Pick<TranscriptOwner["state"], "load" | "messageIDs" | "syncState">
    >;
    progress?(): { text: string };
  };
}

export type TailNewerPresentation = "none" | "loading" | "failed";

export interface TailNewerPresentationInput {
  newerMessages: NewerMessagesState | undefined;
  messageCount: number;
  liveStreaming: boolean;
  /** An existing page error already owns the failure notice; never show both. */
  hasPageError?: boolean;
}

/** Project the transcript's single newer-message state owner into the tail
 * slot, without deriving anything from `behind`.
 * - "loading" or waiting on retry / lane / resume -> "loading"
 * - waiting on connection / policy -> "none" (disconnected state is already
 *   shown by ConnectionBadge in ProjectInbox/Sidebar and outage toasts)
 * - "failed" -> "failed" unless an existing page error is already displayed
 * - "idle", empty transcript, or active live streaming -> "none" */
export function tailNewerPresentation(
  input: TailNewerPresentationInput,
): TailNewerPresentation {
  if (input.messageCount <= 0 || input.liveStreaming || !input.newerMessages) {
    return "none";
  }
  switch (input.newerMessages.kind) {
    case "idle":
      return "none";
    case "loading":
      return "loading";
    case "waiting":
      return input.newerMessages.reason === "retry" ||
          input.newerMessages.reason === "lane" ||
          input.newerMessages.reason === "resume"
        ? "loading"
        : "none";
    case "failed":
      return input.hasPageError ? "none" : "failed";
  }
}

/** Opt in to intrinsic action width on TranscriptGap so a single Retry stays
 * visible on narrow screens without changing earlier-messages gap layout. */
export function transcriptGapIntrinsic(
  props: { intrinsic?: boolean },
): boolean | undefined {
  return props.intrinsic ? true : undefined;
}

/** ARIA busy reflects only foreground initial or earlier-page reads, never
 * background load coverage or terminal missing-continuity failures. */
export function transcriptAriaBusy(input: TranscriptActivity): boolean {
  return !!(input.loading || input.paging);
}

/** Acquisition readout, never placed in the message flow. Shows initial
 * loading only when no rows are painted and a read is active; once rows exist,
 * shows only explicit paging or post-paint history completion progress. */
export function transcriptStatus(input: TranscriptActivity): string {
  if (input.paging) {
    return input.transcript?.progress?.().text ||
      "Loading earlier messages...";
  }
  const load = input.transcript?.state.load;
  const activeRead = !!(input.loading || load?.state === "loading");
  if (!activeRead) return "";
  const rowCount = input.messageIDs?.length ??
    input.transcript?.state.messageIDs?.length ?? 0;
  if (rowCount === 0) {
    return input.transcript?.progress?.().text || "Loading messages...";
  }
  // Rows are already painted: never flash "Loading messages...".
  // Surface only post-paint history progress after live body paint.
  if (
    load?.state === "loading" && !input.loading &&
    input.continuity === "ready" && load.generation !== "pending"
  ) {
    return input.transcript?.progress?.().text || "";
  }
  return "";
}
