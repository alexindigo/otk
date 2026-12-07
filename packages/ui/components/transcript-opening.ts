// SPDX-License-Identifier: LGPL-3.0-only

/** Whether the transcript may paint its opening position. Normally it waits
 * for its history. A transcript that so far holds only Sends this browser
 * still has in custody may open at once: their place is the end, and the
 * history lands above them (addendum 6). Without this a reload with slow
 * history shows no trace of the prompt the person just sent. */
export function transcriptOpeningReady(input: {
  loading?: boolean;
  continuity?: string;
  messageIDs: readonly string[];
  held(messageID: string): boolean;
}): boolean {
  if (input.continuity === "missing") return false;
  if (!input.loading && input.continuity !== "loading") return true;
  return input.messageIDs.length > 0 && input.messageIDs.every(input.held);
}
