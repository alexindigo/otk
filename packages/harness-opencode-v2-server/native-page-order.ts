// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact } from "@otk/contract";

export const MESSAGE_PAGE_SIZE = 10;
export const MAX_MESSAGE_CURSOR_LENGTH = 4096;

type OrderedMessage = Pick<MessageFact, "id" | "sourceOrder" | "time">;

/** Native order wins when both records have it; retained records can be clock-only. */
export function compareMessages(a: OrderedMessage, b: OrderedMessage): number {
  return a.sourceOrder !== undefined && b.sourceOrder !== undefined
    ? a.sourceOrder - b.sourceOrder || a.id.localeCompare(b.id)
    : a.time.created - b.time.created || a.id.localeCompare(b.id);
}
