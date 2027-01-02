// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ComposerLinkState,
  entityKey,
  type ToolCall,
} from "@otk/protocol";
import {
  type EntityStateStore,
  sessionComposerLink,
  sessionRunning,
} from "./entity-state.ts";
import type { TranscriptReply } from "./transcript-projection.ts";

export interface SessionActivityCut {
  readonly sessionID?: string;
  readonly freshness: "fresh" | "stale";
  readonly ownExecution: {
    readonly state: "running" | "settled" | "unknown";
    readonly active: boolean;
  };
  readonly composerLink: ComposerLinkState;
}

export interface TurnActivityProjection {
  readonly live: boolean;
  readonly streaming: boolean;
  readonly progress: boolean;
  readonly counting: boolean;
}

/** Read the accepted session replica, never transcript or digest lifecycle. */
export function createSessionActivityCut(
  store: EntityStateStore | undefined,
  sessionID: string | undefined,
  fallbackBusy = false,
): SessionActivityCut {
  if (!store || !sessionID) {
    return {
      sessionID,
      freshness: "fresh",
      ownExecution: {
        state: fallbackBusy ? "running" : "settled",
        active: fallbackBusy,
      },
      composerLink: "none",
    };
  }
  const key = entityKey("session", sessionID);
  const stale = store.isStale;
  const state = stale || !store.get(key)
    ? "unknown"
    : sessionRunning(store, key)
    ? "running"
    : "settled";
  return {
    sessionID,
    freshness: stale ? "stale" : "fresh",
    ownExecution: { state, active: state === "running" },
    composerLink: sessionComposerLink(store, sessionID),
  };
}

/** The newest assistant within the current committed prompt boundary. */
export function activeTurnKey(
  cut: SessionActivityCut,
  replyIDs: readonly string[],
  repliesByID: Readonly<Record<string, TranscriptReply>>,
  queuedIDs: Iterable<string>,
): string | undefined {
  if (!cut.ownExecution.active) return;
  const queued = new Set(queuedIDs);
  for (let index = replyIDs.length - 1; index >= 0; index--) {
    const key = replyIDs[index];
    const reply = repliesByID[key];
    if (!reply) continue;
    if (reply.message.role === "user") {
      if (reply.pending || queued.has(key) || queued.has(reply.message.id)) {
        continue;
      }
      return;
    }
    if (reply.message.role === "assistant") return key;
  }
}

export function savedTurnActivity(): TurnActivityProjection {
  return { live: false, streaming: false, progress: false, counting: false };
}

/** Slice membership narrows the session verdict; content cannot reopen it. */
export function projectTurnActivity(
  cut: SessionActivityCut,
  input: {
    isActiveTurn: boolean;
    isTailSlice: boolean;
    messageTerminal: boolean;
    hasActiveRecord: boolean;
  },
): TurnActivityProjection {
  const live = cut.ownExecution.active && input.isActiveTurn &&
    input.isTailSlice;
  const streaming = live && !input.messageTerminal;
  return {
    live,
    streaming,
    progress: live && (streaming || input.hasActiveRecord),
    counting: live,
  };
}

/** A current turn may own an open call; terminal calls never become live. */
export function isToolCallLive(
  turnLive: boolean,
  call: Pick<ToolCall, "status" | "time">,
): boolean {
  if (
    !turnLive || call.status === "completed" || call.status === "error" ||
    call.status === "denied"
  ) return false;
  return call.time?.start !== undefined && call.time?.end === undefined;
}
