// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ClockedContent,
  ContentOp,
  ContentSession,
  HistoryEntry,
  MessagePage,
} from "@otk/protocol";

export const historyOwnerPrefix = "otk-owner:";

/** Publish recall refs with their admitted origin, not the current view's.
 * The same prompt can cross this boundary more than once via page catchup. */
export function qualifyHistory(
  instanceID: string | undefined,
  entry: HistoryEntry,
): HistoryEntry {
  if (!instanceID) return entry;
  let changed = false;
  const parts = entry.parts.map((part) => {
    if (
      part.kind !== "file" || part.source !== "history" ||
      part.partID.startsWith(historyOwnerPrefix)
    ) return part;
    changed = true;
    return {
      ...part,
      partID: historyOwnerPrefix + JSON.stringify([instanceID, part.partID]),
    };
  });
  return changed ? { ...entry, parts } : entry;
}

export function qualifySession<T extends Pick<ContentSession, "revert">>(
  instanceID: string | undefined,
  session: T,
): T {
  const { revert } = session;
  if (!instanceID || !revert?.prompt) return session;
  const prompt = qualifyHistory(instanceID, revert.prompt);
  return prompt === revert.prompt
    ? session
    : { ...session, revert: { ...revert, prompt } };
}

export function qualifyContent(
  instanceID: string | undefined,
  event: ContentOp,
): ContentOp {
  if (!instanceID || event.op !== "session.revert" || !event.prompt) {
    return event;
  }
  const prompt = qualifyHistory(instanceID, event.prompt);
  return prompt === event.prompt ? event : { ...event, prompt };
}

export function qualifyEvents(
  instanceID: string | undefined,
  events: ClockedContent[],
): ClockedContent[] {
  if (!instanceID) return events;
  let projected: ClockedContent[] | undefined;
  for (const [i, value] of events.entries()) {
    const event = qualifyContent(instanceID, value.event);
    if (event !== value.event) {
      (projected ??= events.slice())[i] = { ...value, event };
    }
  }
  return projected ?? events;
}

export function qualifyPage(
  instanceID: string | undefined,
  page: MessagePage,
): MessagePage {
  if (!instanceID) return page;
  const session = qualifySession(instanceID, page.session);
  const catchup = qualifyEvents(instanceID, page.catchup);
  return session === page.session && catchup === page.catchup
    ? page
    : { ...page, session, catchup };
}
