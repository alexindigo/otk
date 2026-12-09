// SPDX-License-Identifier: LGPL-3.0-only
import type { LedgerState } from "@otk/protocol";
import { metadataReceipt } from "../../requests/policies.ts";
import { object, text } from "../../ws/params.ts";

const phases = new Set<unknown>([
  "admitted",
  "waiting",
  "handed",
  "accepted",
  "started",
  "settled",
  "withdrawn",
  "unknown",
]);
export const enqueued = metadataReceipt("prompt-outbox-enqueued", (value) => {
  const row = object(value), state = object(row.state);
  if (!phases.has(state.phase)) throw new TypeError("Invalid ledger receipt");
  return {
    messageID: text(row, "messageID")!,
    state: state as unknown as LedgerState,
  };
});
export const recalled = metadataReceipt("prompt-outbox-recalled", (value) => {
  const row = object(value);
  if (typeof row.recalled !== "boolean") {
    throw new TypeError("Invalid recall receipt");
  }
  return { recalled: row.recalled };
});
export const retried = metadataReceipt("prompt-outbox-retried", (value) => {
  const row = object(value);
  if (typeof row.queued !== "boolean") {
    throw new TypeError("Invalid resend receipt");
  }
  const messageID = text(row, "messageID", true);
  return messageID === undefined
    ? { queued: row.queued }
    : { queued: row.queued, messageID };
});
