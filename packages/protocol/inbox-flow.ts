// SPDX-License-Identifier: LGPL-3.0-only
import type { ServerFrame } from "./messages.ts";

export type InboxBulk = Extract<ServerFrame, {
  t: "inbox.snapshot" | "inbox.patch" | "inbox.summaries";
}>;

export const INBOX_PACKET_BYTES = 64 * 1024;
// A UTF-16 code unit can expand to six bytes when JSON-escaped.
export const INBOX_FRAGMENT_UNITS: number = Math.floor(
  (INBOX_PACKET_BYTES - 128) / 6,
);

export function isInboxBulk(frame: ServerFrame): frame is InboxBulk {
  return frame.t === "inbox.snapshot" || frame.t === "inbox.patch" ||
    frame.t === "inbox.summaries";
}
