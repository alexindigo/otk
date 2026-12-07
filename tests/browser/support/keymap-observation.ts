// SPDX-License-Identifier: LGPL-3.0-only
export interface ProviderRequest {
  messages?: readonly { role: string; content: unknown }[];
}

export function lastProviderUserContent(request: ProviderRequest): unknown {
  return request.messages?.filter((row) => row.role === "user").at(-1)?.content;
}

type NativeMessage = {
  info: { role: string; agent?: string };
  parts: readonly { type: string; text?: string }[];
};

export function nativeAssistantReplies(rows: readonly NativeMessage[]) {
  return rows.filter((row) => row.info.role === "assistant").map((row) => {
    const parts = row.parts.filter((part) => part.type === "text");
    return { agent: row.info.agent, text: parts.map((p) => p.text).join("") };
  });
}
