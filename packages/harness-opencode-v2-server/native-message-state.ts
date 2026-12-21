// SPDX-License-Identifier: LGPL-3.0-only
import type { MessageFact } from "@otk/contract";

/** A terminal record need not carry an exact completion clock. */
export function isAssistantTerminal(
  message: Pick<MessageFact, "role" | "terminal" | "time">,
): boolean {
  return message.role === "assistant" &&
    (message.terminal === true || message.time.completed !== undefined);
}

/** Native context rows and control notices are never prompt anchors. */
export function isRealPrompt<T extends Pick<MessageFact, "role" | "origin">>(
  message: T,
): message is T & { role: "user"; origin?: undefined } {
  return message.role === "user" && message.origin === undefined;
}
