// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact, SessionID, ToolResultItemFact } from "@otk/contract";
import type { Message, ToolCall } from "@otk/protocol";
import {
  messageFactToMessage,
  toolResultFor,
} from "../../core/reports/bridge.ts";
import { createTranscriptProjection, messagePresentation } from "@otk/client";
import {
  type ContentOp,
  type MessagePage,
  usageHeader,
  UsageLedger,
} from "@otk/protocol";
export type {
  ContentClock,
  ContentOp,
  Message,
  MessagePage,
  Part,
  ToolCall,
} from "@otk/protocol";
export { partFactToPart } from "../../core/reports/bridge.ts";

/** Record the host's exact publication order while observing its client projection. */
export function observeTranscript() {
  const projection = createTranscriptProjection();
  const updates: ContentOp[] = [];
  function content(_id: string, op: ContentOp): void {
    updates.push(op);
    projection.apply(op);
  }
  return { projection, updates, content };
}

/** Observe the consumer after the initial page and its catchup have both arrived. */
export function projectTranscriptPage(
  page: Pick<MessagePage, "items" | "catchup">,
) {
  const projection = createTranscriptProjection();
  projection.reset(page.items);
  for (const { event } of page.catchup) projection.apply(event);
  return projection;
}

/** Replay retained publications in their original order. */
export function replayTranscript(updates: readonly ContentOp[]) {
  const projection = createTranscriptProjection();
  for (const op of updates) projection.apply(op);
  return projection;
}

/** Observe the outcome time presented to the reader for a native message. */
export function observedOutcomeTime(
  message: Parameters<typeof messagePresentation>[0],
  source?: Parameters<typeof messagePresentation>[2],
):
  | NonNullable<ReturnType<typeof messagePresentation>["time"]>["outcome"]
  | undefined {
  return messagePresentation(message, undefined, source).time?.outcome;
}

/** Observe the client projection and the usage ledger fed by the same publications. */
export function observeTranscriptUsage(id: string) {
  const projection = createTranscriptProjection();
  const ledger = new UsageLedger(id);
  function content(_id: string, op: ContentOp): void {
    projection.apply(op);
    if (op.op === "message.upsert" && op.message.role === "assistant") {
      ledger.upsert(usageHeader(op.message), op.restart);
    }
  }
  return { projection, ledger, content };
}

/** Inspect a native tool result using the same renderer as the report host. */
export function observedToolResult(
  result: Parameters<typeof toolResultFor>[0],
): ReturnType<typeof toolResultFor> {
  return toolResultFor(result);
}

/** Only the old direct fixtures need to observe presentation without hosting. */
export function fixtureToolCall<T extends ToolCall>(value: T): T {
  const { outputItems, ...fields } = value as T & {
    outputItems?: ToolResultItemFact[];
  };
  const children = value.children?.map(fixtureToolCall);
  if (outputItems === undefined && children === undefined) return value;
  return {
    ...fields,
    ...(children && { children }),
    ...(outputItems && {
      outputContent: toolResultFor({ kind: "blocks", items: outputItems }),
    }),
  } as T;
}

export function observedMessageFact(
  sessionID: string,
  message: MessageFact,
): Message {
  return messageFactToMessage(sessionID as SessionID, message);
}
