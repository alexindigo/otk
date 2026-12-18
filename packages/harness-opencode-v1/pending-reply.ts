// SPDX-License-Identifier: LGPL-3.0-only
import type { PendingReplyIdentity, ReplyToolOutcome } from "@otk/protocol";
import type { Client } from "./client.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import type { RawPermission } from "./types.ts";
import type { NativeMessage } from "./messages.ts";

export function replyIdentity(
  requestID: string,
  sessionID: string,
  directory?: string,
  tool?: RawPermission["tool"],
): PendingReplyIdentity | undefined {
  if (!directory) return;
  return {
    requestID,
    sessionID,
    directory,
    ...(tool?.callID && tool.messageID ? { tool } : {}),
  };
}

export async function replyTerminal(
  client: Client,
  identity: PendingReplyIdentity,
  signal?: AbortSignal,
): Promise<ReplyToolOutcome | undefined> {
  const { tool, sessionID, directory } = identity;
  if (!tool) return;
  const native = ids.decode(sessionID);
  const message = await client.json<NativeMessage>(
    `/session/${encodeURIComponent(native)}/message/${
      encodeURIComponent(tool.messageID)
    }`,
    { lane: "control", query: { directory }, signal },
  );
  if (
    message.info.id !== tool.messageID || message.info.sessionID !== native ||
    message.info.role !== "assistant"
  ) return;
  const matches = message.parts.filter((part) =>
    part.type === "tool" && part.callID === tool.callID &&
    part.sessionID === native && part.messageID === tool.messageID
  );
  const part = matches.length === 1 ? matches[0] : undefined;
  const status = part?.type === "tool" ? part.state?.status : undefined;
  return status === "completed" || status === "error" ? status : undefined;
}
