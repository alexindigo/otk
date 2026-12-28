// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContentClock,
  type ContentOp,
  isAssistantTerminal,
  isAttentionOp,
  type TranscriptDelta,
} from "@otk/protocol";

export type ContentDeliveryTier = "full" | "head" | "drop";

export type ResumeDeliveryDecision =
  | {
    kind: "resume";
    delta: TranscriptDelta | undefined;
    urgent: boolean;
  }
  | {
    kind: "head-miss";
    clock: ContentClock;
    messageID?: string;
    urgent: false;
  };

interface FirstResponseWindow {
  stage: "awaiting-assistant" | "streaming-assistant";
  responseMessageID?: string;
  userMessageIDs: Set<string>;
}

/** Methods that submit a prompt from a browser connection and arm first-response delivery. */
export function isPromptAdmissionMethod(method: string): boolean {
  return method === "session.prompt" ||
    method === "session.outbox.enqueue" ||
    method === "session.outbox.retry";
}

/** Extract the message identity associated with a content operation, if any. */
export function contentEventMessageID(event: ContentOp): string | undefined {
  if (event.op === "message.upsert") return event.message.id;
  if ("messageID" in event && typeof event.messageID === "string") {
    return event.messageID;
  }
  return undefined;
}

/** Return the newest message ID referenced in a transcript delta, if any. */
export function lastDeltaMessageID(
  events: readonly { event: ContentOp }[],
): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const messageID = contentEventMessageID(events[i].event);
    if (messageID !== undefined) return messageID;
  }
  return undefined;
}

/** Decide how a server answers a `subscribe` with `from`.
 * - Legacy clients (`!contentHead`), the selected session, or an armed
 *   first-response session receive an immediate `transcript.resume` with any
 *   available delta (preserving instant zero-read reload/reconnect).
 * - Unselected background sessions on `contentHead` clients never flood
 *   `outbox.immediate()` with missed delta bodies: empty deltas stay zero-read
 *   via a coalesced resume, non-empty deltas downgrade to a coalesced miss plus
 *   a `content.head` watermark, and replay misses send a coalesced miss. */
export function classifyResumeDelivery(input: {
  sessionID: string;
  selectedSessionID: string | undefined;
  contentHead: boolean;
  armed: boolean;
  delta: TranscriptDelta | undefined;
}): ResumeDeliveryDecision {
  if (
    !input.contentHead ||
    input.sessionID === input.selectedSessionID ||
    input.armed
  ) {
    return { kind: "resume", delta: input.delta, urgent: true };
  }
  if (input.delta && input.delta.events.length > 0) {
    const messageID = lastDeltaMessageID(input.delta.events);
    return {
      kind: "head-miss",
      clock: input.delta.clock,
      ...(messageID !== undefined ? { messageID } : {}),
      urgent: false,
    };
  }
  return { kind: "resume", delta: input.delta, urgent: false };
}

/** Per-connection 3-tier transcript delivery policy:
 * 1. "live": selected session + attention ops always receive full content frames.
 * 2. "first-response": after this connection sends a prompt, deliver the first
 *    full assistant response message until `isAssistantTerminal`, then disarm.
 * 3. "metadata": unselected background sessions without an armed window receive
 *    coalesced `content.head` metadata watermarks instead of full bodies. */
export class BackgroundContentPolicy {
  #windows = new Map<string, FirstResponseWindow>();
  #selected: string | undefined;

  notePromptSent(sessionID: string, promptMessageID?: string): void {
    const userMessageIDs = new Set<string>();
    if (promptMessageID) userMessageIDs.add(promptMessageID);
    this.#windows.set(sessionID, {
      stage: "awaiting-assistant",
      responseMessageID: undefined,
      userMessageIDs,
    });
  }

  noteSelection(selectedSessionID: string | undefined): void {
    if (
      selectedSessionID !== undefined && selectedSessionID !== this.#selected
    ) {
      this.#windows.delete(selectedSessionID);
    }
    this.#selected = selectedSessionID;
  }

  noteUnsubscribe(sessionID: string): void {
    this.#windows.delete(sessionID);
  }

  isArmed(sessionID: string): boolean {
    return this.#windows.has(sessionID);
  }

  clear(): void {
    this.#windows.clear();
    this.#selected = undefined;
  }

  classify(
    sessionID: string,
    selectedSessionID: string | undefined,
    event: ContentOp,
    _clock?: ContentClock,
  ): ContentDeliveryTier {
    if (isAttentionOp(event)) return "full";

    const window = this.#windows.get(sessionID);

    if (sessionID === selectedSessionID) {
      if (window) this.#advanceSelectedWindow(sessionID, window, event);
      return "full";
    }

    if (!window) return "head";

    switch (event.op) {
      case "message.upsert": {
        if (event.message.role === "user") {
          window.userMessageIDs.add(event.message.id);
          return "full";
        }
        if (event.message.role === "assistant") {
          if (window.responseMessageID === undefined) {
            window.responseMessageID = event.message.id;
            window.stage = "streaming-assistant";
            if (isAssistantTerminal(event.message)) {
              this.#windows.delete(sessionID);
            }
            return "full";
          }
          if (event.message.id === window.responseMessageID) {
            if (isAssistantTerminal(event.message)) {
              this.#windows.delete(sessionID);
            }
            return "full";
          }
          // A second assistant message started; first response is over.
          this.#windows.delete(sessionID);
          return "head";
        }
        if (window.responseMessageID !== undefined) {
          this.#windows.delete(sessionID);
        }
        return "head";
      }
      case "part.upsert":
      case "part.blocks":
      case "part.remove":
      case "message.clock":
      case "stream.recovery":
      case "task.progress": {
        if (
          window.responseMessageID !== undefined &&
          event.messageID === window.responseMessageID
        ) {
          return "full";
        }
        if (window.userMessageIDs.has(event.messageID)) {
          return "full";
        }
        this.#windows.delete(sessionID);
        return "head";
      }
      case "session.error": {
        this.#windows.delete(sessionID);
        return "full";
      }
      case "session.revert":
      case "session.revert.committed":
      case "stream.reconcile": {
        this.#windows.delete(sessionID);
        return "head";
      }
      default:
        return "head";
    }
  }

  #advanceSelectedWindow(
    sessionID: string,
    window: FirstResponseWindow,
    event: ContentOp,
  ): void {
    if (event.op === "message.upsert") {
      if (event.message.role === "user") {
        window.userMessageIDs.add(event.message.id);
      } else if (event.message.role === "assistant") {
        if (window.responseMessageID === undefined) {
          window.responseMessageID = event.message.id;
          window.stage = "streaming-assistant";
          if (isAssistantTerminal(event.message)) {
            this.#windows.delete(sessionID);
          }
        } else if (event.message.id === window.responseMessageID) {
          if (isAssistantTerminal(event.message)) {
            this.#windows.delete(sessionID);
          }
        } else {
          this.#windows.delete(sessionID);
        }
      }
    } else if (
      event.op === "session.error" ||
      event.op === "session.revert" ||
      event.op === "session.revert.committed" ||
      event.op === "stream.reconcile"
    ) {
      this.#windows.delete(sessionID);
    }
  }
}
