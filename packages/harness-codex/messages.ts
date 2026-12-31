// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact, SelectionFact, TokenFact } from "@otk/contract";
import { type ItemEntry, itemEntry, itemParts, userParts } from "./items.ts";
import { finite, list, object, text } from "./values.ts";

export type TurnStatus = "inProgress" | "completed" | "interrupted" | "failed";

/** One native turn, whether read from history or followed live. */
export type TurnView = {
  id: string;
  status: TurnStatus;
  /** Known order in the thread; see `TurnOrder`. */
  position: number;
  startedAt?: number;
  completedAt?: number;
  error?: string;
  items: ItemEntry[];
  selection?: SelectionFact;
  tokens?: TokenFact;
};

/** Room for the messages of one turn between two turn positions. */
export const turnStride = 10_000;

function seconds(value: unknown): number | undefined {
  const at = finite(value);
  return at === undefined ? undefined : at * 1000;
}

export function turnStatus(value: unknown): TurnStatus {
  switch (value) {
    case "completed":
    case "interrupted":
    case "failed":
      return value;
    default:
      return "inProgress";
  }
}

export function turnView(
  value: unknown,
  position: number,
): TurnView | undefined {
  const turn = object(value), id = text(turn?.id);
  if (!turn || !id) return;
  return {
    id,
    status: turnStatus(turn.status),
    position,
    startedAt: seconds(turn.startedAt),
    completedAt: seconds(turn.completedAt),
    error: text(object(turn.error)?.message),
    items: list(turn.items).flatMap((item) => itemEntry(item) ?? []),
  };
}

export function userMessageID(turn: string, entry: ItemEntry): string {
  return text(entry.value.clientId) || `codex:${turn}:${entry.id}`;
}

function endedAt(turn: TurnView, last: number): number | undefined {
  if (turn.status === "inProgress") return;
  // Turn clocks are whole seconds, so an item can end after its turn.
  return Math.max(turn.completedAt ?? 0, last);
}

/** The one mapping from a native turn to OTK messages.
 *
 * Each user message opens a segment; what Codex does next is its reply. A
 * steer is a second user message inside the same turn and closes the first
 * reply. A failed or interrupted turn always has a reply that says so. */
export function turnMessages(thread: string, turn: TurnView): MessageFact[] {
  const messages: MessageFact[] = [];
  const over = turn.status !== "inProgress";
  // A command can go on in the background after its turn completed.
  const cut = turn.status === "failed" || turn.status === "interrupted";
  let user: MessageFact | undefined, reply: MessageFact | undefined;
  let segment = 0, working = false;
  let clock = turn.startedAt ?? 0;

  function add(message: MessageFact): MessageFact {
    message.sourceOrder = turn.position * turnStride + messages.length;
    messages.push(message);
    return message;
  }
  function openReply(at: number): MessageFact {
    return reply ??= add({
      id: `codex:${turn.id}:reply:${segment}`,
      role: "assistant",
      ...(user && { replyTo: user.id }),
      time: { created: at },
      ...turn.selection,
      parts: [],
    });
  }
  function closeReply(at?: number) {
    // A command can outlive the steer that ended its reply.
    if (reply && (over || !working)) {
      reply.terminal = true;
      if (at !== undefined) reply.time.completed = at;
    }
    reply = undefined;
    working = false;
  }

  for (const entry of turn.items) {
    const at = entry.startedAt ?? entry.completedAt ?? clock;
    if (entry.type === "userMessage") {
      closeReply(clock);
      segment++;
      const correlation = text(entry.value.clientId);
      user = add({
        id: userMessageID(turn.id, entry),
        role: "user",
        time: { created: at },
        ...turn.selection,
        ...(correlation && { correlation }),
        parts: userParts(thread, turn.id, entry),
      });
    } else if (entry.type === "contextCompaction" && !user) {
      closeReply(clock);
      add({
        id: `codex:${turn.id}:${entry.id}`,
        role: "context",
        origin: "compaction",
        time: { created: at, completed: entry.completedAt },
        parts: itemParts(turn.id, entry, cut),
      });
    } else {
      openReply(at).parts.push(...itemParts(turn.id, entry, cut));
      working ||= entry.type !== "agentMessage" &&
        entry.type !== "reasoning" && entry.completedAt === undefined;
    }
    clock = Math.max(clock, entry.completedAt ?? at);
  }
  const compaction = !user && messages.at(-1)?.role === "context";
  if (cut && !compaction) openReply(clock);
  if (reply) {
    if (turn.tokens) reply.tokens = turn.tokens;
    if (turn.status === "interrupted") reply.interrupted = true;
    if (turn.status === "failed") {
      reply.error = {
        kind: "native",
        message: turn.error ?? "Codex could not finish this turn.",
      };
    }
    if (over) closeReply(endedAt(turn, clock));
  }
  return messages;
}
