// SPDX-License-Identifier: LGPL-3.0-only
import {
  ascendingID,
  type OutboxItem,
  type Part,
  promptTextBlocks,
  type UserMessage,
} from "@otk/protocol";
import type { Feedback } from "./failures.ts";
import type { ClientIntent } from "./requests.ts";

/** Local input belongs to its transcript entry, not a view or a receipt notice. */
export interface PendingSend {
  intent: ClientIntent;
  message: UserMessage;
  phase: "pending" | "failed" | "committed";
  /** Whether the send left the browser, as an older version's checkpoint
   * recorded it; never inferred by a view. */
  dispatched?: boolean;
  feedback?: Feedback;
  retry?(): void;
}

/** Native-compatible sortable identity, captured alongside the request identity. */
export function pendingMessageID(_intent: ClientIntent): string {
  return ascendingID("msg");
}

export function pendingMessage(
  id: string,
  sessionID: string,
  parts: readonly OutboxItem["parts"][number][],
): UserMessage {
  return {
    id,
    sessionID,
    role: "user",
    time: { created: Date.now() },
    parts: parts.map((part, index): Part => {
      const key = `local:${id}:${index}`;
      if (part.kind === "text") {
        return {
          id: key,
          kind: "text",
          synthetic: false,
          blocks: promptTextBlocks(part.text),
        };
      }
      if (part.kind === "agent") {
        return { id: key, kind: "agent", name: part.name };
      }
      return {
        id: key,
        kind: "file",
        name: part.source === "path" ? part.label ?? part.path : part.name,
        mime: part.source === "path" ? "application/octet-stream" : part.mime,
        ...(part.source === "path" ? { path: part.path } : {}),
        ...(part.source === "upload"
          ? { url: `data:${part.mime};base64,${part.dataBase64}` }
          : {}),
      };
    }),
  };
}
