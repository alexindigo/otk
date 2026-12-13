// SPDX-License-Identifier: LGPL-3.0-only
import type { TranscriptOwner } from "@otk/client";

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
