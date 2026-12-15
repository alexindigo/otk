// SPDX-License-Identifier: LGPL-3.0-only

/** Whether the transcript may paint its opening position. A retained preview
 * can paint while native continuity is missing. On initial load, Sends still
 * in this browser's custody may open at once if they are the only rows: their
 * place is the end, and history lands above them (addendum 6). */
export function transcriptOpeningReady(input: {
  loading?: boolean;
  continuity?: string;
  retainedPreview?: boolean;
  messageIDs: readonly string[];
  held(messageID: string): boolean;
}): boolean {
  if (input.continuity === "missing") return input.retainedPreview === true;
  if (!input.loading && input.continuity !== "loading") return true;
  return input.messageIDs.length > 0 && input.messageIDs.every(input.held);
}
