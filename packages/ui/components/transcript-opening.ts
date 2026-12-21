// SPDX-License-Identifier: LGPL-3.0-only
import type { TranscriptSyncState } from "@otk/client";

/** Whether the transcript may paint its opening position. Any painted rows
 * (cached preview, held preview, live bodies, or browser-held Sends) open
 * immediately, as does a live empty session. */
export function transcriptOpeningReady(input: {
  loading?: boolean;
  continuity?: string;
  retainedPreview?: boolean;
  syncState?: TranscriptSyncState;
  messageIDs: readonly string[];
  held?: (messageID: string) => boolean;
}): boolean {
  if (input.messageIDs.length > 0) return true;
  if (input.syncState === "live") return true;
  if (input.syncState !== undefined) return false;
  if (input.continuity === "missing") return input.retainedPreview === true;
  return !input.loading && input.continuity !== "loading";
}
